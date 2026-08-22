import { describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import {
  verifyLinkedProduct,
  type InventoryScope,
  type ProductLinkInput,
  type ShopifyProductSummary,
  type SquareItemSummary,
} from "../app/.server/catalog-compare";

// The location-scoped drift check: when a sync pair is linked in Settings,
// "inventory drift" means the LINKED locations disagree — a mismatch at some
// other warehouse is not drift, and agreement elsewhere doesn't excuse a
// mismatch at the pair.

const LINKED_SQUARE_LOCATION = "SQ-LOC-1";

function product(inventoryQuantity: number | null = 5): ShopifyProductSummary {
  return {
    id: "product-1",
    title: "Tea",
    status: "ACTIVE",
    totalInventory: inventoryQuantity ?? 0,
    priceMinCents: 1000,
    priceMaxCents: 1000,
    skus: ["SKU-1"],
    variants: [
      {
        variantId: "variant-1",
        title: null,
        sku: "SKU-1",
        priceCents: 1000,
        inventoryQuantity,
      },
    ],
    createdAtMs: null,
    updatedAtMs: null,
  };
}

function squareItem(
  inventoryTotal: number | null,
  inventoryByLocation: Record<string, number> | null,
): SquareItemSummary {
  return {
    id: "square-row-1",
    squareItemId: "square-item-1",
    name: "Tea",
    status: "ACTIVE",
    imageUrl: null,
    priceMinCents: 1000,
    priceMaxCents: 1000,
    hasVariablePrice: false,
    currency: "USD",
    inventoryTotal,
    skus: ["SKU-1"],
    variations: [
      {
        squareVariationId: "square-variation-1",
        name: null,
        sku: "SKU-1",
        pricingType: "FIXED_PRICING",
        priceCents: 1000,
        currency: "USD",
        inventoryTotal,
        inventoryByLocation,
      },
    ],
    createdAtMs: 0,
    sourceUpdatedAtMs: null,
  };
}

const link: ProductLinkInput = {
  shopifyProductId: "product-1",
  squareItemId: "square-item-1",
  variants: [
    {
      shopifyVariantId: "variant-1",
      squareVariationId: "square-variation-1",
    },
  ],
};

function scope(shopifyAvailable: number | undefined): InventoryScope {
  const shopifyByVariantId = new Map<string, number>();
  if (shopifyAvailable !== undefined) {
    shopifyByVariantId.set("variant-1", shopifyAvailable);
  }
  return {
    squareLocationId: LINKED_SQUARE_LOCATION,
    shopifyByVariantId,
  };
}

describe("verifyLinkedProduct — location-scoped inventory drift", () => {
  it("keeps the totals comparison when no scope is given", () => {
    const comparison = verifyLinkedProduct(
      product(5),
      link,
      squareItem(9, { [LINKED_SQUARE_LOCATION]: 9 }),
      "USD",
    );
    expect(comparison.drift).toContain("inventory");
  });

  it("reports no drift when the linked locations agree but totals differ", () => {
    // Totals: Shopify 5 vs Square 9 (a second Square location holds 4).
    // At the linked pair both sides hold 5 — sync is doing its job.
    const comparison = verifyLinkedProduct(
      product(5),
      link,
      squareItem(9, { [LINKED_SQUARE_LOCATION]: 5, "SQ-LOC-2": 4 }),
      "USD",
      scope(5),
    );
    expect(comparison.drift).not.toContain("inventory");
    expect(comparison.kind).toBe("matched");
  });

  it("reports drift when the linked locations disagree despite equal totals", () => {
    // Totals agree at 5, but the linked Square location holds 2 — the counts
    // sync actually maintains are wrong, and the totals were hiding it.
    const comparison = verifyLinkedProduct(
      product(5),
      link,
      squareItem(5, { [LINKED_SQUARE_LOCATION]: 2, "SQ-LOC-2": 3 }),
      "USD",
      scope(5),
    );
    expect(comparison.drift).toContain("inventory");
  });

  it("skips the comparison when the Square side has no count at the pair", () => {
    const comparison = verifyLinkedProduct(
      product(5),
      link,
      squareItem(5, { "SQ-LOC-2": 5 }),
      "USD",
      scope(5),
    );
    expect(comparison.drift).not.toContain("inventory");
  });

  it("skips the comparison when the Shopify side is unknown at the pair", () => {
    const comparison = verifyLinkedProduct(
      product(5),
      link,
      squareItem(9, { [LINKED_SQUARE_LOCATION]: 9 }),
      "USD",
      scope(undefined),
    );
    expect(comparison.drift).not.toContain("inventory");
  });
});
