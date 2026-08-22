import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// alreadyImportedBlocker is the one read in the app whose "no product in the
// body" branch DELETES a merchant's ProductLink, so it has to be provably
// fail-closed against every way Shopify can answer without answering. The
// interesting case is the one a `!response.ok` guard cannot see: an HTTP 200
// whose body carries top-level GraphQL errors and no `product`.
const { findProductLinkBySquareItemMock, deleteProductLinkMock, contextMock } =
  vi.hoisted(() => ({
    findProductLinkBySquareItemMock: vi.fn(),
    deleteProductLinkMock: vi.fn(async () => {}),
    contextMock: vi.fn(),
  }));

vi.mock("../app/.server/catalog-links", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-links")>();
  return {
    ...actual,
    findProductLinkBySquareItem: findProductLinkBySquareItemMock,
    deleteProductLink: deleteProductLinkMock,
  };
});
vi.mock("../app/.server/catalog-compare", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-compare")>();
  return { ...actual, getComparisonContext: contextMock };
});

import prisma from "../app/db.server";
import { buildImportPreview } from "../app/.server/shopify/import-from-square";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const SQUARE_ITEM_ID = "SQ-ITEM-1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function adminReturning(body: unknown, status = 200) {
  return { graphql: vi.fn(async () => jsonResponse(body, status)) };
}

beforeEach(() => {
  vi.resetAllMocks();
  findProductLinkBySquareItemMock.mockResolvedValue({
    id: "link-1",
    shopifyProductId: "gid://shopify/Product/1",
  });
  deleteProductLinkMock.mockResolvedValue(undefined);
  contextMock.mockResolvedValue({
    summaries: new Map(),
    squareItems: [],
    comparisons: new Map(),
    onlySquare: [],
    stats: {},
    shopCurrency: "USD",
    squareRuleViolations: new Set(),
  });
  db.squareItem.findUnique.mockResolvedValue({
    squareItemId: SQUARE_ITEM_ID,
    name: "Sencha",
    description: null,
    imageUrl: null,
    variations: [
      {
        squareVariationId: "VAR1",
        name: "100g",
        sku: "TEA-001",
        priceCents: 1800,
        currency: "USD",
        inventory: null,
        measurementPrecision: null,
        ordinal: 0,
      },
    ],
  });
});

describe("alreadyImportedBlocker fails closed (P2-9.3)", () => {
  it("throws instead of deleting the link when a 200 carries top-level GraphQL errors", async () => {
    // Scopes revoked mid-session. runShopifyGraphqlRead deliberately leaves
    // top-level errors in the body for the caller to classify, so without an
    // explicit guard this body is indistinguishable from "the product is gone"
    // and the merchant loses a link to a product that still exists.
    const admin = adminReturning({
      data: null,
      errors: [
        {
          message: "Access denied for product field.",
          extensions: { code: "ACCESS_DENIED" },
        },
      ],
    });

    await expect(
      buildImportPreview(admin, SHOP, SQUARE_ITEM_ID),
    ).rejects.toThrow(/Access denied for product field/);
    expect(deleteProductLinkMock).not.toHaveBeenCalled();
  });

  it("throws instead of deleting the link on an INTERNAL_SERVER_ERROR body", async () => {
    const admin = adminReturning({
      data: { product: null },
      errors: [
        {
          message: "Internal error. Looks like something went wrong on our end.",
          extensions: { code: "INTERNAL_SERVER_ERROR" },
        },
      ],
    });

    await expect(
      buildImportPreview(admin, SHOP, SQUARE_ITEM_ID),
    ).rejects.toThrow(/Internal error/);
    expect(deleteProductLinkMock).not.toHaveBeenCalled();
  });

  it("still deletes the link when Shopify affirmatively says the product is gone", async () => {
    // The one body that may reach the delete: a clean 200, no errors, an
    // explicit null product. Dropping the mapping here is the point of the
    // function. It lets the merchant re-import an item whose Shopify product
    // they deleted.
    const admin = adminReturning({ data: { product: null } });

    const preview = await buildImportPreview(admin, SHOP, SQUARE_ITEM_ID);

    expect(deleteProductLinkMock).toHaveBeenCalledWith("link-1");
    expect(preview.blockers).not.toContain(
      expect.stringContaining("Already imported"),
    );
  });

  it("blocks the import when the product is still there", async () => {
    const admin = adminReturning({
      data: { product: { id: "gid://shopify/Product/1", title: "Sencha" } },
    });

    const preview = await buildImportPreview(admin, SHOP, SQUARE_ITEM_ID);

    expect(deleteProductLinkMock).not.toHaveBeenCalled();
    expect(preview.blockers[0]).toBe(
      'Already imported to Shopify as "Sencha"',
    );
  });
});
