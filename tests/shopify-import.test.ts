import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import { formatMoney } from "../app/lib/format";
import {
  blockersForImport,
  buildImportSkuChecks,
  importVariationName,
  type SquareVariationForImport,
} from "../app/.server/shopify/import-from-square";

function variation(
  overrides: Partial<SquareVariationForImport> = {},
): SquareVariationForImport {
  return {
    squareVariationId: "VAR1",
    name: "Regular",
    sku: "TEA-001",
    priceCents: 1800,
    currency: "USD",
    inventory: null,
    // No measurement unit: the integer-safe default for these fixtures.
    measurementPrecision: null,
    ...overrides,
  };
}

describe("importVariationName", () => {
  it("falls back to Regular for a blank or missing name", () => {
    expect(importVariationName(null)).toBe("Regular");
    expect(importVariationName(undefined)).toBe("Regular");
    expect(importVariationName("   ")).toBe("Regular");
  });

  it("trims a real name", () => {
    expect(importVariationName("  Large Tin  ")).toBe("Large Tin");
  });
});

describe("buildImportSkuChecks", () => {
  it("flags a variation with no SKU as missing", () => {
    const checks = buildImportSkuChecks([variation({ sku: null })], new Set(), "USD", null);
    expect(checks[0].status).toBe("missing");
    expect(checks[0].message).toBe("Missing SKU");
  });

  it("flags a SKU reused across variations of the same item", () => {
    const checks = buildImportSkuChecks(
      [
        variation({ squareVariationId: "v1", sku: "TEA-001" }),
        variation({ squareVariationId: "v2", sku: "tea-001 " }),
      ],
      new Set(),
      "USD",
      null,
    );
    expect(checks.map((check) => check.status)).toEqual([
      "duplicate-item",
      "duplicate-item",
    ]);
  });

  it("flags a SKU that already exists in Shopify, naming it", () => {
    const checks = buildImportSkuChecks(
      [variation({ sku: "TEA-001" })],
      new Set(["TEA-001"]),
      "USD",
      null,
    );
    expect(checks[0].status).toBe("exists-shopify");
    expect(checks[0].message).toBe("Already in Shopify: TEA-001");
  });

  it("flags a variation with no fixed price as variable-price", () => {
    const checks = buildImportSkuChecks(
      [variation({ priceCents: null })],
      new Set(),
      "USD",
      null,
    );
    expect(checks[0].status).toBe("variable-price");
  });

  it("flags a variation priced in a different currency than the shop", () => {
    const checks = buildImportSkuChecks(
      [variation({ currency: "EUR" })],
      new Set(),
      "USD",
      null,
    );
    expect(checks[0].status).toBe("currency-mismatch");
  });

  it("does not flag a currency mismatch when the variation has no currency set", () => {
    const checks = buildImportSkuChecks(
      [variation({ currency: null })],
      new Set(),
      "USD",
      null,
    );
    expect(checks[0].status).toBe("ready");
  });

  it("marks a variation ready when its SKU is new, priced, and same-currency", () => {
    const checks = buildImportSkuChecks([variation()], new Set(), "USD", null);
    expect(checks[0].status).toBe("ready");
    expect(checks[0].message).toBe("Ready");
  });

  it("carries the variation's display name and formatted price through", () => {
    const checks = buildImportSkuChecks(
      [variation({ name: "  Large Tin  ", priceCents: 1800, currency: "USD" })],
      new Set(),
      "USD",
      null,
    );
    expect(checks[0].variationName).toBe("Large Tin");
    expect(checks[0].price).toBe(formatMoney(1800, "USD"));
  });
});

describe("blockersForImport", () => {
  it("has no blockers when every check is ready and the item is well-formed", () => {
    const checks = buildImportSkuChecks([variation()], new Set(), "USD", null);
    expect(blockersForImport(checks, { name: "Bai Hao Oolong", variationCount: 1 })).toEqual(
      [],
    );
  });

  it("surfaces messages from non-ready SKU checks", () => {
    const checks = buildImportSkuChecks([variation({ sku: null })], new Set(), "USD", null);
    expect(
      blockersForImport(checks, { name: "Bai Hao Oolong", variationCount: 1 }),
    ).toContain("Missing SKU");
  });

  it("blocks an empty item name", () => {
    const checks = buildImportSkuChecks([variation()], new Set(), "USD", null);
    expect(blockersForImport(checks, { name: "   ", variationCount: 1 })).toContain(
      "Shopify product title is required",
    );
  });

  it("blocks more than 100 variants", () => {
    const checks = buildImportSkuChecks([variation()], new Set(), "USD", null);
    expect(
      blockersForImport(checks, { name: "Bai Hao Oolong", variationCount: 101 }),
    ).toContain("Import supports up to 100 variations per item");
  });

  it("blocks duplicate variation names after the blank/default fallback", () => {
    const checks = buildImportSkuChecks(
      [
        variation({ squareVariationId: "v1", name: null, sku: "TEA-001" }),
        variation({ squareVariationId: "v2", name: "  ", sku: "TEA-002" }),
      ],
      new Set(),
      "USD",
      null,
    );
    expect(
      blockersForImport(checks, { name: "Bai Hao Oolong", variationCount: 2 }),
    ).toContain("Variation names must be unique to import");
  });

  it("dedupes repeated blocker messages", () => {
    const checks = buildImportSkuChecks(
      [variation({ sku: null }), variation({ squareVariationId: "v2", sku: null })],
      new Set(),
      "USD",
      null,
    );
    const blockers = blockersForImport(checks, {
      name: "Bai Hao Oolong",
      variationCount: 2,
    });
    expect(blockers.filter((message) => message === "Missing SKU")).toHaveLength(1);
  });
});

