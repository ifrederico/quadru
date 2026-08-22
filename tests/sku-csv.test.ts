import { describe, expect, it } from "vitest";

import {
  buildSkuCsv,
  filterSkuRowsForExport,
  rowChannel,
  rowName,
  rowVariant,
} from "../app/lib/sku-csv";
import type { SkuRow } from "../app/.server/sku-rows";

function skuRow(overrides: Partial<SkuRow> = {}): SkuRow {
  return {
    key: "sh:gid://shopify/ProductVariant/11",
    sku: "TEA-001",
    shopify: {
      variantId: "gid://shopify/ProductVariant/11",
      legacyProductId: "1",
      productTitle: "Bai Hao Oolong",
      productStatus: "ACTIVE",
      variantTitle: "50g",
      priceCents: 1800,
      inventoryQuantity: 42,
      productCreatedAtMs: null,
      imageUrl: null,
    },
    square: {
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
    },
    status: "matched",
    duplicateCount: 1,
    ...overrides,
  };
}

describe("row helpers", () => {
  it("collapses the channels' default variant names", () => {
    expect(
      rowVariant(
        skuRow({
          square: null,
          shopify: { ...skuRow().shopify!, variantTitle: "Default Title" },
        }),
      ),
    ).toBe("");
    expect(
      rowVariant(
        skuRow({
          shopify: null,
          square: { ...skuRow().square!, variationName: "Regular" },
        }),
      ),
    ).toBe("");
    expect(rowVariant(skuRow())).toBe("50g");
  });

  it("names the channel a row lives on", () => {
    expect(rowChannel(skuRow())).toBe("Both");
    expect(rowChannel(skuRow({ square: null }))).toBe("Shopify");
    expect(rowChannel(skuRow({ shopify: null }))).toBe("Square");
  });

  it("falls back to the Square item name when there is no Shopify side", () => {
    expect(rowName(skuRow({ shopify: null }))).toBe("Bai Hao Oolong");
  });
});

describe("buildSkuCsv", () => {
  it("writes rows in SKU order with a BOM and CRLF line ends", () => {
    const csv = buildSkuCsv([
      skuRow({
        key: "sh:v2",
        sku: "TEA-002",
        shopify: { ...skuRow().shopify!, productTitle: "Sencha" },
        square: null,
        status: "shopify_only",
      }),
      skuRow(),
    ]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toBe(
      "SKU,Product,Variant,Channel,Status,Shopify price,Square price,Shopify inventory,Square inventory",
    );
    expect(lines[1]).toBe(
      "TEA-001,Bai Hao Oolong,50g,Both,Matched,18.00,18.00,42,42",
    );
    expect(lines[2]).toBe("TEA-002,Sencha,50g,Shopify,Shopify only,18.00,,42,");
    expect(lines[3]).toBe("");
  });

  it("quotes fields containing commas or quotes", () => {
    const csv = buildSkuCsv([
      skuRow({
        square: null,
        status: "shopify_only",
        shopify: {
          ...skuRow().shopify!,
          productTitle: 'Tea, "Reserve" Lot',
        },
      }),
    ]);
    expect(csv).toContain('"Tea, ""Reserve"" Lot"');
  });

  it.each([
    ["equals", "=2+2", "'=2+2"],
    ["plus", "+2", "'+2"],
    ["minus", "-2", "'-2"],
    ["at sign", "@SUM(A1:A2)", "'@SUM(A1:A2)"],
    ["leading spaces", "  =2+2", "'  =2+2"],
    ["leading tab", "\t+2", "'\t+2"],
    ["leading carriage return", "\r-2", "\"'\r-2\""],
    ["leading newline", "\n@SUM(A1:A2)", "\"'\n@SUM(A1:A2)\""],
    ["leading NUL", "\u0000=2+2", "'\u0000=2+2"],
    ["leading byte-order mark", "\uFEFF=2+2", "'\uFEFF=2+2"],
  ])("neutralizes %s formula prefixes in merchant text", (_, sku, field) => {
    const csv = buildSkuCsv([skuRow({ sku })], { bom: false });
    expect(csv).toContain(
      `${field},Bai Hao Oolong,50g,Both,Matched,18.00,18.00,42,42`,
    );
  });

  it("protects product and variant text without changing numeric cells", () => {
    const csv = buildSkuCsv(
      [
        skuRow({
          sku: "SAFE-001",
          shopify: {
            ...skuRow().shopify!,
            productTitle: " \t=HYPERLINK(\"bad\")",
            variantTitle: "@variant",
            priceCents: -125,
            inventoryQuantity: -2,
          },
          square: {
            ...skuRow().square!,
            priceCents: -375,
            inventoryTotal: -4,
          },
        }),
      ],
      { bom: false },
    );

    expect(csv).toContain(
      `SAFE-001,"' \t=HYPERLINK(""bad"")",'@variant,Both,Matched,-1.25,-3.75,-2,-4`,
    );
  });

  it("keeps missing SKUs and default variants as empty cells", () => {
    const csv = buildSkuCsv(
      [
        skuRow({
          sku: null,
          shopify: {
            ...skuRow().shopify!,
            variantTitle: "Default Title",
          },
          square: {
            ...skuRow().square!,
            variationName: "Regular",
          },
        }),
      ],
      { bom: false },
    );

    expect(csv.split("\r\n")[1]).toBe(
      ",Bai Hao Oolong,,Both,Matched,18.00,18.00,42,42",
    );
  });

  it("skips the BOM when asked for a plain file", () => {
    const csv = buildSkuCsv([skuRow()], { bom: false });
    expect(csv.startsWith("﻿")).toBe(false);
    expect(csv.startsWith("SKU,")).toBe(true);
  });

  it("labels variable pricing and leaves missing values empty", () => {
    const csv = buildSkuCsv([
      skuRow({
        shopify: null,
        status: "square_only",
        square: {
          ...skuRow().square!,
          pricingType: "VARIABLE_PRICING",
          priceCents: null,
          inventoryTotal: null,
        },
      }),
    ]);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[1]).toBe(
      "TEA-001,Bai Hao Oolong,50g,Square,Square only,,Variable,,",
    );
  });
});

describe("filterSkuRowsForExport", () => {
  const matchedRow = skuRow();
  const shopifyOnly = skuRow({
    key: "sh:v2",
    sku: "TEA-002",
    shopify: { ...skuRow().shopify!, productTitle: "Sencha" },
    square: null,
    status: "shopify_only",
  });
  const squareOnly = skuRow({
    key: "sq:v3",
    sku: "TEA-003",
    shopify: null,
    square: { ...skuRow().square!, itemName: "Genmaicha" },
    status: "square_only",
  });
  const missingSku = skuRow({
    key: "sh:v4",
    sku: null,
    square: null,
    status: "missing_sku",
  });
  const drifted = skuRow({ key: "sh:v5", status: "price_differs" });
  const rows = [matchedRow, shopifyOnly, squareOnly, missingSku, drifted];

  it("returns everything for the all scope, whatever the view says", () => {
    expect(filterSkuRowsForExport(rows, "all", "only_square", "tea")).toEqual(
      rows,
    );
  });

  it("projects each tab onto the variant rows", () => {
    expect(filterSkuRowsForExport(rows, "view", "matched", "")).toEqual([
      matchedRow,
      drifted,
    ]);
    expect(filterSkuRowsForExport(rows, "view", "only_shopify", "")).toEqual([
      shopifyOnly,
      missingSku,
    ]);
    expect(filterSkuRowsForExport(rows, "view", "only_square", "")).toEqual([
      squareOnly,
    ]);
    expect(filterSkuRowsForExport(rows, "view", "differences", "")).toEqual([
      missingSku,
      drifted,
    ]);
  });

  it("matches the search against name, variant, SKU, and Square item name", () => {
    expect(filterSkuRowsForExport(rows, "search", "all", "SENCHA")).toEqual([
      shopifyOnly,
    ]);
    expect(filterSkuRowsForExport(rows, "search", "all", "genmai")).toEqual([
      squareOnly,
    ]);
    expect(filterSkuRowsForExport(rows, "search", "all", "tea-002")).toEqual([
      shopifyOnly,
    ]);
    expect(filterSkuRowsForExport(rows, "search", "matched", "50g")).toEqual([
      matchedRow,
      drifted,
    ]);
  });

  it("downgrades a blank search to the plain view filter", () => {
    expect(filterSkuRowsForExport(rows, "search", "only_square", "  ")).toEqual(
      [squareOnly],
    );
  });

  it("matches selections by product gid tail and Square item row id", () => {
    const shopifyA = skuRow({
      key: "sh:a",
      shopify: { ...skuRow().shopify!, legacyProductId: "101" },
      square: null,
      status: "shopify_only",
    });
    const shopifyB = skuRow({
      key: "sh:b",
      shopify: { ...skuRow().shopify!, legacyProductId: "202" },
      square: null,
      status: "shopify_only",
    });
    const squareItem = skuRow({
      key: "sq:c",
      shopify: null,
      square: { ...skuRow().square!, itemRowId: "item-row-9" },
      status: "square_only",
    });
    const all = [shopifyA, shopifyB, squareItem];

    expect(
      filterSkuRowsForExport(all, "selected", "all", "", [
        "gid://shopify/Product/101",
        "item-row-9",
      ]),
    ).toEqual([shopifyA, squareItem]);
    // The selection wins outright: view and query do not narrow it.
    expect(
      filterSkuRowsForExport(all, "selected", "only_square", "ignored", [
        "gid://shopify/Product/202",
      ]),
    ).toEqual([shopifyB]);
  });

  it("exports nothing for an empty selection instead of widening", () => {
    expect(filterSkuRowsForExport(rows, "selected", "all", "", [])).toEqual(
      [],
    );
  });
});
