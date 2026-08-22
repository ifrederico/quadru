import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import { buildSkuRows, type SquareVariationRow } from "../app/.server/sku-rows";
import type { SweepVariantRow } from "../app/.server/shopify-products";

function variant(overrides: Partial<SweepVariantRow> = {}): SweepVariantRow {
  return {
    variantId: "gid://shopify/ProductVariant/11",
    variantTitle: "50g",
    sku: "TEA-001",
    priceCents: 1800,
    inventoryQuantity: 42,
    productId: "gid://shopify/Product/1",
    productTitle: "Bai Hao Oolong",
    productStatus: "ACTIVE",
    productType: null,
    productTotalInventory: 42,
    productCreatedAtMs: null,
    productUpdatedAtMs: null,
    variantImageUrl: null,
    productImageUrl: null,
    ...overrides,
  };
}

function variation(
  overrides: Partial<SquareVariationRow> = {},
): SquareVariationRow {
  return {
    variationId: "var-row-1",
    itemRowId: "item-row-1",
    squareItemId: "SQ1",
    itemName: "Bai Hao Oolong",
    itemStatus: "ACTIVE",
    categoryName: null,
    imageUrl: null,
    variationName: "50g",
    sku: "TEA-001",
    pricingType: "FIXED_PRICING",
    priceCents: 1800,
    currency: "USD",
    inventoryTotal: 42,
    createdAtMs: 0,
    ...overrides,
  };
}

describe("buildSkuRows", () => {
  it("merges a 1-to-1 SKU pair into one matched row", () => {
    const rows = buildSkuRows([variant()], [variation()], "USD");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: "sh:gid://shopify/ProductVariant/11",
      sku: "TEA-001",
      status: "matched",
      duplicateCount: 1,
    });
    expect(rows[0].shopify).toMatchObject({
      legacyProductId: "1",
      productTitle: "Bai Hao Oolong",
    });
    expect(rows[0].square).toMatchObject({ squareItemId: "SQ1" });
  });

  it("joins case- and whitespace-insensitively but keeps the raw SKU", () => {
    const rows = buildSkuRows(
      [variant({ sku: "tea-001 " })],
      [variation({ sku: "TEA-001" })],
      "USD",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("matched");
    expect(rows[0].sku).toBe("tea-001 ");
  });

  it("flags price drift on merged rows", () => {
    const rows = buildSkuRows(
      [variant({ priceCents: 1800 })],
      [variation({ priceCents: 2400 })],
      "USD",
    );
    expect(rows[0].status).toBe("price_differs");
  });

  it("treats incomparable prices as matched, not drifted", () => {
    const variable = buildSkuRows(
      [variant()],
      [variation({ pricingType: "VARIABLE_PRICING", priceCents: null })],
      "USD",
    );
    expect(variable[0].status).toBe("matched");

    const otherCurrency = buildSkuRows(
      [variant({ priceCents: 1800 })],
      [variation({ priceCents: 2400, currency: "EUR" })],
      "USD",
    );
    expect(otherCurrency[0].status).toBe("matched");

    const unpriced = buildSkuRows(
      [variant({ priceCents: null })],
      [variation({ priceCents: 2400 })],
      "USD",
    );
    expect(unpriced[0].status).toBe("matched");
  });

  it("keeps one-sided SKUs as their own rows", () => {
    const rows = buildSkuRows(
      [variant({ sku: "SHOP-ONLY" })],
      [variation({ sku: "SQUARE-ONLY" })],
      "USD",
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.status).sort()).toEqual([
      "shopify_only",
      "square_only",
    ]);
  });

  it("never merges duplicate SKUs: every physical variant keeps a row", () => {
    const rows = buildSkuRows(
      [
        variant({ variantId: "gid://shopify/ProductVariant/11" }),
        variant({
          variantId: "gid://shopify/ProductVariant/12",
          variantTitle: "100g",
        }),
      ],
      [variation()],
      "USD",
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.status).toBe("duplicate");
      expect(row.duplicateCount).toBe(3);
      // Each row carries exactly one side; a duplicate set has no true pair.
      expect(Boolean(row.shopify) !== Boolean(row.square)).toBe(true);
    }
    expect(new Set(rows.map((row) => row.key)).size).toBe(3);
  });

  it("flags intra-channel duplicates even with no counterpart", () => {
    const rows = buildSkuRows(
      [
        variant({ variantId: "gid://shopify/ProductVariant/11" }),
        variant({ variantId: "gid://shopify/ProductVariant/12" }),
      ],
      [],
      "USD",
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "duplicate")).toBe(true);
    expect(rows.every((row) => row.duplicateCount === 2)).toBe(true);
  });

  it("gives blank SKUs their own rows instead of dropping or joining them", () => {
    const rows = buildSkuRows(
      [variant({ sku: null })],
      [variation({ sku: "  " })],
      "USD",
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "missing_sku")).toBe(true);
    expect(
      rows.every((row) => row.shopify === null || row.square === null),
    ).toBe(true);
  });

  it("sorts by display name with the key as tiebreaker", () => {
    const rows = buildSkuRows(
      [
        variant({
          variantId: "gid://shopify/ProductVariant/21",
          productTitle: "Zealong Green",
          sku: "Z-1",
        }),
        variant({
          variantId: "gid://shopify/ProductVariant/22",
          productTitle: "Aged Puerh",
          sku: "A-1",
        }),
      ],
      [],
      "USD",
    );
    expect(rows.map((row) => row.shopify?.productTitle)).toEqual([
      "Aged Puerh",
      "Zealong Green",
    ]);
  });
});
