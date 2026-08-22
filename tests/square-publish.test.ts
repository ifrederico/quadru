import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import type {
  ShopifyProductForSquare,
  ShopifyVariantForSquare,
} from "../app/.server/shopify/product-for-square";
import type { SquareTax } from "../app/.server/square/catalog";
import {
  blockersFor,
  buildSkuChecks,
  parsePriceCents,
  squareDescriptionHtml,
  squareString,
  suggestedTaxes,
  type ExistingSquareSku,
} from "../app/.server/square/publish";

function variant(
  overrides: Partial<ShopifyVariantForSquare> = {},
): ShopifyVariantForSquare {
  return {
    id: "gid://shopify/ProductVariant/1",
    title: "Default Title",
    sku: "TEA-001",
    price: "18.00",
    ...overrides,
  };
}

function product(
  overrides: Partial<ShopifyProductForSquare> = {},
): ShopifyProductForSquare {
  return {
    id: "gid://shopify/Product/1",
    title: "Bai Hao Oolong",
    description: null,
    productType: "Tea",
    status: "ACTIVE",
    currencyCode: "USD",
    featuredImageUrl: null,
    variants: [variant()],
    ...overrides,
  };
}

function tax(overrides: Partial<SquareTax> = {}): SquareTax {
  return {
    id: "TAX1",
    name: "Sales Tax",
    percentage: "8.5",
    enabled: true,
    ...overrides,
  };
}

describe("parsePriceCents", () => {
  it("converts a dollar amount to cents", () => {
    expect(parsePriceCents("18.00")).toBe(1800);
  });

  it("converts a sub-dollar amount to cents", () => {
    expect(parsePriceCents("0.05")).toBe(5);
  });

  it("rounds a half cent up", () => {
    expect(parsePriceCents("1.005")).toBe(101);
  });

  it("rejects empty, non-numeric, and negative input", () => {
    expect(parsePriceCents("")).toBeNull();
    expect(parsePriceCents("abc")).toBeNull();
    expect(parsePriceCents("-5.00")).toBeNull();
  });
});

describe("squareDescriptionHtml", () => {
  it("returns undefined for empty or null input", () => {
    expect(squareDescriptionHtml(null)).toBeUndefined();
    expect(squareDescriptionHtml("   ")).toBeUndefined();
  });

  it("splits paragraphs on blank lines and turns single newlines into <br />", () => {
    const html = squareDescriptionHtml(
      "First line\nSecond line\n\nSecond paragraph",
    );
    expect(html).toBe(
      "<p>First line<br />Second line</p><p>Second paragraph</p>",
    );
  });

  it("escapes HTML-sensitive characters", () => {
    const html = squareDescriptionHtml("Tom & Jerry's <script>");
    expect(html).toBe("<p>Tom &amp; Jerry&#39;s &lt;script&gt;</p>");
  });
});

describe("squareString", () => {
  it("trims but leaves short strings unchanged", () => {
    expect(squareString("  Bai Hao Oolong  ")).toBe("Bai Hao Oolong");
  });

  it("truncates to 255 characters with an ellipsis", () => {
    const long = "a".repeat(300);
    const result = squareString(long);
    expect(result).toHaveLength(255);
    expect(result).toBe(`${"a".repeat(252)}...`);
  });
});

describe("buildSkuChecks", () => {
  it("flags a variant with no SKU as missing", () => {
    const checks = buildSkuChecks(
      product({ variants: [variant({ sku: null })] }),
      [],
    );
    expect(checks[0].status).toBe("missing");
    expect(checks[0].message).toBe("Missing SKU");
  });

  it("flags a SKU reused across variants of the same product", () => {
    const checks = buildSkuChecks(
      product({
        variants: [
          variant({ id: "v1", sku: "TEA-001" }),
          variant({ id: "v2", sku: "tea-001 " }),
        ],
      }),
      [],
    );
    expect(checks.map((check) => check.status)).toEqual([
      "duplicate-product",
      "duplicate-product",
    ]);
  });

  it("flags a SKU that already exists in Square, naming the item", () => {
    const existing: ExistingSquareSku[] = [
      { sku: "TEA-001", itemName: "Bai Hao Oolong", variationName: "Regular" },
    ];
    const checks = buildSkuChecks(product(), existing);
    expect(checks[0].status).toBe("exists-square");
    expect(checks[0].message).toBe("Already in Square: Bai Hao Oolong");
  });

  it("appends the variation name when it isn't the default", () => {
    const existing: ExistingSquareSku[] = [
      {
        sku: "TEA-001",
        itemName: "Bai Hao Oolong",
        variationName: "Large Tin",
      },
    ];
    const checks = buildSkuChecks(product(), existing);
    expect(checks[0].message).toBe(
      "Already in Square: Bai Hao Oolong / Large Tin",
    );
  });

  it("flags a price that can't be converted to Square money", () => {
    const checks = buildSkuChecks(
      product({ variants: [variant({ price: "abc" })] }),
      [],
    );
    expect(checks[0].status).toBe("invalid-price");
  });

  it("marks a variant ready when its SKU is new and its price parses", () => {
    const checks = buildSkuChecks(product(), []);
    expect(checks[0].status).toBe("ready");
    expect(checks[0].message).toBe("Ready");
  });
});

describe("blockersFor", () => {
  it("never blocks on missing categories", () => {
    const readyProduct = product();
    const checks = buildSkuChecks(readyProduct, []);
    expect(blockersFor(checks, readyProduct)).toEqual([]);
  });

  it("surfaces messages from non-ready SKU checks", () => {
    const missingSkuProduct = product({ variants: [variant({ sku: null })] });
    const checks = buildSkuChecks(missingSkuProduct, []);
    expect(blockersFor(checks, missingSkuProduct)).toContain("Missing SKU");
  });

  it("blocks an empty item title", () => {
    const untitledProduct = product({ title: "   " });
    const checks = buildSkuChecks(untitledProduct, []);
    expect(blockersFor(checks, untitledProduct)).toContain(
      "Square item name is required",
    );
  });

  it("blocks a description that is too long for Square", () => {
    const longDescriptionProduct = product({
      description: "a".repeat(70_000),
    });
    const checks = buildSkuChecks(longDescriptionProduct, []);
    expect(blockersFor(checks, longDescriptionProduct)).toContain(
      "Customer-facing description is too long for Square",
    );
  });
});

describe("suggestedTaxes", () => {
  it("suggests the single enabled tax", () => {
    expect(suggestedTaxes([tax()])).toEqual(["TAX1"]);
  });

  it("suggests nothing when multiple taxes are enabled", () => {
    expect(
      suggestedTaxes([tax(), tax({ id: "TAX2", name: "Other Tax" })]),
    ).toEqual([]);
  });

  it("ignores disabled taxes", () => {
    expect(suggestedTaxes([tax({ enabled: false })])).toEqual([]);
  });
});
