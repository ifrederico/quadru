import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { importSquareItemToShopify } from "../app/.server/shopify/import-from-square";

const db = prisma as unknown as PrismaMock;

const CACHED_ITEM = {
  squareItemId: "sq-item-1",
  name: "Ceramic Mug",
  description: null,
  imageUrl: null,
  variations: [
    {
      squareVariationId: "sq-var-1",
      name: "Regular",
      sku: "MUG-1",
      priceCents: 1000,
      currency: null,
      ordinal: 0,
    },
  ],
};

/** Minimal Admin API stand-in: empty variant sweep, echoing productSet,
 *  and a custom-ID definition that already exists ("TAKEN"). */
function makeAdmin(captured: Array<Record<string, unknown>>) {
  return {
    graphql: vi.fn(async (query: string, options?: { variables?: Record<string, unknown> }) => {
      const respond = (data: unknown) =>
        new Response(JSON.stringify({ data }), {
          headers: { "Content-Type": "application/json" },
        });
      if (query.includes("QuadruEnsureCustomIdDefinition")) {
        return respond({
          metafieldDefinitionCreate: {
            createdDefinition: null,
            userErrors: [{ code: "TAKEN", message: "Key is in use" }],
          },
        });
      }
      if (query.includes("QuadruImportProductSet")) {
        captured.push(options?.variables ?? {});
        return respond({
          productSet: {
            product: {
              id: "gid://shopify/Product/9",
              legacyResourceId: "9",
              title: "Ceramic Mug",
              variants: {
                nodes: [
                  {
                    id: "gid://shopify/ProductVariant/91",
                    selectedOptions: [{ value: "Regular" }],
                  },
                ],
              },
            },
            userErrors: [],
          },
        });
      }
      // The whole-store variant sweep behind the import preview.
      return respond({
        shop: { currencyCode: "USD" },
        productVariants: {
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      });
    }),
  };
}

describe("importSquareItemToShopify retry safety", () => {
  it("upserts by the Square item's custom ID so a retry can't duplicate", async () => {
    db.squareItem.findUnique.mockResolvedValue(CACHED_ITEM);
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    await importSquareItemToShopify(
      admin,
      "import-retry-test.myshopify.com",
      "sq-item-1",
      {},
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].identifier).toEqual({
      customId: {
        namespace: "quadru",
        key: "square_item_id",
        value: "sq-item-1",
      },
    });

    // The custom-ID metafield definition is ensured first; an existing
    // definition ("TAKEN") is the expected steady state, not an error.
    const calls = admin.graphql.mock.calls.map(([query]) => query as string);
    const definitionCall = calls.findIndex((query) =>
      query.includes("QuadruEnsureCustomIdDefinition"),
    );
    const productSetCall = calls.findIndex((query) =>
      query.includes("QuadruImportProductSet"),
    );
    expect(definitionCall).toBeGreaterThanOrEqual(0);
    expect(definitionCall).toBeLessThan(productSetCall);

    // The link still lands on whatever product the upsert returned.
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          shopifyProductId: "gid://shopify/Product/9",
          squareItemId: "sq-item-1",
        }),
      }),
    );
  });
});
