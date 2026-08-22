import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ data }), {
    headers: { "Content-Type": "application/json" },
  });
}

function throttledResponse(): Response {
  return new Response(
    JSON.stringify({
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

function definitionTakenResponse(): Response {
  return jsonResponse({
    metafieldDefinitionCreate: {
      createdDefinition: null,
      userErrors: [{ code: "TAKEN", message: "Key is in use" }],
    },
  });
}

function productSetSuccessResponse(): Response {
  return jsonResponse({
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

function sweepResponse(): Response {
  return jsonResponse({
    shop: { currencyCode: "USD" },
    productVariants: {
      nodes: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  });
}

function productSetCallCount(graphql: ReturnType<typeof vi.fn>): number {
  return graphql.mock.calls.filter(([query]) =>
    (query as string).includes("QuadruImportProductSet"),
  ).length;
}

beforeEach(() => {
  db.squareItem.findUnique.mockResolvedValue(CACHED_ITEM);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("importSquareItemToShopify / callProductSet THROTTLED retry", () => {
  it("retries once after a THROTTLED error, then succeeds", async () => {
    vi.useFakeTimers();
    let productSetCalls = 0;
    const graphql = vi.fn(async (query: string) => {
      if (query.includes("QuadruEnsureCustomIdDefinition")) {
        return definitionTakenResponse();
      }
      if (query.includes("QuadruImportProductSet")) {
        productSetCalls += 1;
        return productSetCalls === 1
          ? throttledResponse()
          : productSetSuccessResponse();
      }
      return sweepResponse();
    });
    const admin = { graphql };

    const promise = importSquareItemToShopify(
      admin,
      "product-set-retry-success.myshopify.com",
      "sq-item-1",
      {},
    );
    // The single retry waits a sub-second equal-jitter backoff (INTERACTIVE
    // budget); advancing past it lets the second attempt succeed.
    await vi.advanceTimersByTimeAsync(1300);
    const result = await promise;

    expect(result.title).toBe("Ceramic Mug");
    expect(productSetCallCount(graphql)).toBe(2);
  });

  it("retries the custom-id metafield definition after a THROTTLED, then proceeds", async () => {
    // metafieldDefinitionCreate is a MUTATION, but an IDEMPOTENT one: the
    // definition is keyed by a fixed namespace/key, so a resend can only come
    // back "TAKEN" (which this flow already treats as the normal case) and can
    // never mint a second definition. That is what lets the shared policy
    // reschedule a THROTTLED and resend it instead of failing the import.
    vi.useFakeTimers();
    let definitionCalls = 0;
    const graphql = vi.fn(async (query: string) => {
      if (query.includes("QuadruEnsureCustomIdDefinition")) {
        definitionCalls += 1;
        return definitionCalls === 1
          ? throttledResponse()
          : definitionTakenResponse();
      }
      if (query.includes("QuadruImportProductSet")) {
        return productSetSuccessResponse();
      }
      return sweepResponse();
    });
    const admin = { graphql };

    const promise = importSquareItemToShopify(
      admin,
      "definition-throttle-retry.myshopify.com",
      "sq-item-1",
      {},
    );
    await vi.advanceTimersByTimeAsync(1300);
    const result = await promise;

    expect(result.title).toBe("Ceramic Mug");
    expect(definitionCalls).toBe(2);
    expect(productSetCallCount(graphql)).toBe(1);
  });

  it("surfaces the error after exhausting all retries", async () => {
    vi.useFakeTimers();
    const graphql = vi.fn(async (query: string) => {
      if (query.includes("QuadruEnsureCustomIdDefinition")) {
        return definitionTakenResponse();
      }
      if (query.includes("QuadruImportProductSet")) {
        return throttledResponse();
      }
      return sweepResponse();
    });
    const admin = { graphql };

    // A distinct shop from the success case above: a successful import grafts
    // its SKU into that shop's cached variant sweep (module-level state, not
    // reset between tests), which would otherwise make this item read as
    // already-in-Shopify and block before callProductSet is ever reached.
    const promise = importSquareItemToShopify(
      admin,
      "product-set-retry-exhausted.myshopify.com",
      "sq-item-1",
      {},
    );
    let caught: unknown;
    const settled = promise.catch((error) => {
      caught = error;
    });
    // The shared throttle policy runs the INTERACTIVE budget, each retry
    // waiting a sub-second equal-jitter backoff. Advancing well past the
    // worst-case total wait drains them all.
    await vi.advanceTimersByTimeAsync(9000);
    await settled;

    expect(caught).toBeInstanceOf(Response);
    expect(await (caught as Response).text()).toContain(
      "Shopify could not create the product",
    );
    // INTERACTIVE budget = 1 initial attempt + 2 retries.
    expect(productSetCallCount(graphql)).toBe(3);
  });
});
