import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const squareFetch = vi.fn();
vi.mock("../app/.server/square/client", () => ({
  getSquareConnection: vi.fn(async () => ({
    scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ",
  })),
  hasSquareScopes: vi.fn(() => true),
  squareFetch: (...args: unknown[]) => squareFetch(...args),
  squareFetchForm: vi.fn(),
}));

import prisma from "../app/db.server";
import { publishProductToSquare } from "../app/.server/square/publish";

const db = prisma as unknown as PrismaMock;

const PRODUCT = {
  id: "gid://shopify/Product/1",
  title: "Ceramic Mug",
  description: null,
  productType: "",
  status: "ACTIVE",
  currencyCode: "USD",
  featuredImageUrl: null,
  variants: [
    {
      id: "gid://shopify/ProductVariant/11",
      title: "Default Title",
      sku: "MUG-1",
      price: "10.00",
    },
  ],
};

/** Square answers by mapping every temp id in the request it received, the
 *  way batch-upsert's id_mappings do. */
function answerFromRequestBody() {
  squareFetch.mockImplementationOnce(async (_shop, _path, init) => {
    const body = JSON.parse((init as { body: string }).body) as {
      batches: Array<{
        objects: Array<{
          id: string;
          item_data: { variations: Array<{ id: string }> };
        }>;
      }>;
    };
    const item = body.batches[0].objects[0];
    return {
      id_mappings: [
        { client_object_id: item.id, object_id: "sq-item-real" },
        ...item.item_data.variations.map((variation, index) => ({
          client_object_id: variation.id,
          object_id: `sq-variation-real-${index}`,
        })),
      ],
    };
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  squareFetch.mockReset();
  db.pendingSquareExport.findUnique.mockClear();
  db.pendingSquareExport.create.mockClear();
  db.pendingSquareExport.deleteMany.mockClear();
  db.productLink.create.mockClear();
});

describe("publishProductToSquare retry safety", () => {
  it("persists the request before the Square write and clears it after the link", async () => {
    answerFromRequestBody();

    await publishProductToSquare("shop-a", PRODUCT, {});

    // The pending row is durable before the external call goes out.
    expect(db.pendingSquareExport.create).toHaveBeenCalledTimes(1);
    const createOrder =
      db.pendingSquareExport.create.mock.invocationCallOrder[0];
    const fetchOrder = squareFetch.mock.invocationCallOrder[0];
    expect(createOrder).toBeLessThan(fetchOrder);

    const stored = db.pendingSquareExport.create.mock.calls[0][0].data;
    expect(stored.shop).toBe("shop-a");
    expect(stored.shopifyProductId).toBe(PRODUCT.id);
    // The body is stored pre-serialized and sent verbatim.
    expect(squareFetch.mock.calls[0][2].body).toBe(stored.payload.bodyJson);
    expect(stored.payload.variantIds).toEqual([
      "gid://shopify/ProductVariant/11",
    ]);

    // Link recorded against the mapped ids, then the pending row dies.
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          shopifyProductId: PRODUCT.id,
          squareItemId: "sq-item-real",
        }),
      }),
    );
    expect(db.pendingSquareExport.deleteMany).toHaveBeenCalledWith({
      where: { shop: "shop-a", shopifyProductId: PRODUCT.id },
    });
  });

  it("replays the stored request verbatim instead of creating a duplicate", async () => {
    const storedBody = JSON.stringify({
      idempotency_key: "stored-key",
      batches: [
        {
          objects: [
            {
              type: "ITEM",
              id: "#stored-item",
              item_data: {
                name: "Ceramic Mug",
                variations: [
                  { type: "ITEM_VARIATION", id: "#stored-variation-0" },
                ],
              },
            },
          ],
        },
      ],
    });
    db.pendingSquareExport.findUnique.mockResolvedValueOnce({
      shop: "shop-a",
      shopifyProductId: PRODUCT.id,
      payload: {
        bodyJson: storedBody,
        variantIds: ["gid://shopify/ProductVariant/11"],
      },
    });
    answerFromRequestBody();

    const result = await publishProductToSquare("shop-a", PRODUCT, {});

    // No new request is minted — the first attempt's body goes out again,
    // byte for byte, so Square recognizes the idempotency key.
    expect(db.pendingSquareExport.create).not.toHaveBeenCalled();
    expect(squareFetch.mock.calls[0][2].body).toBe(storedBody);

    // The link lands on the objects Square created the first time.
    expect(result.itemId).toBe("sq-item-real");
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ squareItemId: "sq-item-real" }),
      }),
    );
    expect(db.pendingSquareExport.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("bounds the featured-image download and downgrades a timeout to a warning", async () => {
    // The image download is a direct fetch to Shopify's CDN, and before
    // P2-9.2 it had no deadline at all: a stalled CDN connection hung the
    // whole publish action. It now runs under the shared policy, and the
    // failure is still only a warning on an item that already exists.
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return;
            signal.addEventListener(
              "abort",
              () => {
                const error = new Error("The operation was aborted");
                error.name = "AbortError";
                reject(error);
              },
              { once: true },
            );
          }),
      ),
    );
    answerFromRequestBody();

    const published = publishProductToSquare(
      "shop-a",
      { ...PRODUCT, featuredImageUrl: "https://cdn.shopify.com/mug.jpg" },
      {},
    );
    await vi.advanceTimersByTimeAsync(600_000);
    const result = await published;

    expect(result.itemId).toBe("sq-item-real");
    expect(result.image.uploaded).toBe(false);
    expect(result.image.warning).toMatch(/did not respond in time/);
  });

  it("keeps the pending row when Square reports an error", async () => {
    squareFetch.mockResolvedValueOnce({
      errors: [{ code: "INTERNAL_SERVER_ERROR" }],
    });

    await expect(
      publishProductToSquare("shop-a", PRODUCT, {}),
    ).rejects.toThrow(/Square publish failed/);

    expect(db.pendingSquareExport.create).toHaveBeenCalledTimes(1);
    expect(db.pendingSquareExport.deleteMany).not.toHaveBeenCalled();
  });
});
