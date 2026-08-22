import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import {
  applyPlatformRules,
  buildComparisonContext,
  buildShopifyProductSummaries,
  buildSquareSkuMap,
  comparisonBelongsToView,
  normalizeSku,
  suggestSquareMatch,
  unmatchedSquareItems,
  verifyLinkedProduct,
  type PlatformRuleInput,
  type ProductLinkInput,
  type ShopifyProductSummary,
  type SquareItemSummary,
} from "../app/.server/catalog-compare";
import type {
  SweepVariantRow,
  VariantSweep,
} from "../app/.server/shopify-products";

function sweepRow(overrides: Partial<SweepVariantRow> = {}): SweepVariantRow {
  return {
    variantId: "gid://shopify/ProductVariant/1",
    variantTitle: null,
    productType: null,
    sku: "TEA-001",
    priceCents: 1800,
    inventoryQuantity: null,
    productId: "gid://shopify/Product/1",
    productTitle: "Bai Hao Oolong",
    productStatus: "ACTIVE",
    productTotalInventory: 42,
    productCreatedAtMs: null,
    productUpdatedAtMs: null,
    variantImageUrl: null,
    productImageUrl: null,
    ...overrides,
  };
}

function shopifySummary(
  overrides: Partial<ShopifyProductSummary> = {},
): ShopifyProductSummary {
  return {
    id: "gid://shopify/Product/1",
    title: "Bai Hao Oolong",
    status: "ACTIVE",
    totalInventory: 42,
    priceMinCents: 1800,
    priceMaxCents: 1800,
    skus: ["TEA-001"],
    variants: [
      {
        variantId: "gid://shopify/ProductVariant/1",
        title: null,
        sku: "TEA-001",
        priceCents: 1800,
        inventoryQuantity: 42,
      },
    ],
    createdAtMs: null,
    updatedAtMs: null,
    ...overrides,
  };
}

function squareItem(
  overrides: Partial<SquareItemSummary> = {},
): SquareItemSummary {
  return {
    id: "sq-row-1",
    squareItemId: "SQ1",
    name: "Bai Hao Oolong",
    status: "ACTIVE",
    imageUrl: null,
    priceMinCents: 1800,
    priceMaxCents: 1800,
    hasVariablePrice: false,
    currency: "USD",
    inventoryTotal: 42,
    skus: ["TEA-001"],
    variations: [
      {
        squareVariationId: "SQV1",
        name: null,
        sku: "TEA-001",
        pricingType: "FIXED_PRICING",
        priceCents: 1800,
        currency: "USD",
        inventoryTotal: 42,
      },
    ],
    createdAtMs: 0,
    sourceUpdatedAtMs: null,
    ...overrides,
  };
}

function productLink(
  overrides: Partial<ProductLinkInput> = {},
): ProductLinkInput {
  return {
    shopifyProductId: "gid://shopify/Product/1",
    squareItemId: "SQ1",
    variants: [
      {
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SQV1",
      },
    ],
    ...overrides,
  };
}

describe("normalizeSku", () => {
  it("trims, uppercases, and rejects empty values", () => {
    expect(normalizeSku("  tea-001 ")).toBe("TEA-001");
    expect(normalizeSku("   ")).toBeNull();
    expect(normalizeSku(null)).toBeNull();
    expect(normalizeSku(undefined)).toBeNull();
  });
});

describe("comparisonBelongsToView", () => {
  it("keeps rule-covered Shopify-only products in the Shopify view", () => {
    expect(comparisonBelongsToView("only_shopify", "only_shopify")).toBe(true);
    expect(comparisonBelongsToView("rule_covered", "only_shopify")).toBe(true);
    expect(comparisonBelongsToView("matched", "only_shopify")).toBe(false);
  });

  it("shows suggested matches under Review alongside differences", () => {
    expect(comparisonBelongsToView("suggested", "differences")).toBe(true);
    expect(comparisonBelongsToView("differences", "differences")).toBe(true);
    expect(comparisonBelongsToView("suggested", "matched")).toBe(false);
  });
});

describe("buildShopifyProductSummaries", () => {
  it("groups variants per product with a price range and deduped SKUs", () => {
    const summaries = buildShopifyProductSummaries([
      sweepRow({ sku: "tea-001", priceCents: 1800 }),
      sweepRow({ sku: "TEA-001 ", priceCents: 2400 }),
      sweepRow({ sku: "TEA-002", priceCents: 1200 }),
      sweepRow({
        sku: "GIFT-1",
        priceCents: null,
        productId: "gid://shopify/Product/2",
        productTitle: "Oolong Gift Set",
      }),
    ]);

    expect(summaries.size).toBe(2);
    const first = summaries.get("gid://shopify/Product/1")!;
    expect(first.skus).toEqual(["TEA-001", "TEA-002"]);
    expect(first.priceMinCents).toBe(1200);
    expect(first.priceMaxCents).toBe(2400);

    const second = summaries.get("gid://shopify/Product/2")!;
    expect(second.priceMinCents).toBeNull();
    expect(second.priceMaxCents).toBeNull();
  });

  it("keeps every physical variant with its normalized SKU", () => {
    const summaries = buildShopifyProductSummaries([
      sweepRow({ sku: " tea-001 " }),
      sweepRow({
        variantId: "gid://shopify/ProductVariant/2",
        sku: null,
        priceCents: 900,
      }),
    ]);
    const summary = summaries.get("gid://shopify/Product/1")!;
    expect(summary.variants).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/1",
        title: null,
        sku: "TEA-001",
        priceCents: 1800,
        inventoryQuantity: null,
      },
      {
        variantId: "gid://shopify/ProductVariant/2",
        title: null,
        sku: null,
        priceCents: 900,
        inventoryQuantity: null,
      },
    ]);
  });
});

describe("verifyLinkedProduct", () => {
  it("marks a fully linked, aligned product as matched", () => {
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink(),
      squareItem(),
      "USD",
    );
    expect(result.kind).toBe("matched");
    expect(result.linked).toBe(true);
    expect(result.drift).toEqual([]);
    expect(result.squareItem?.squareItemId).toBe("SQ1");
  });

  it("flags per-variant price drift", () => {
    const item = squareItem();
    item.variations[0].priceCents = 2000;
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink(),
      item,
      "USD",
    );
    expect(result.kind).toBe("differences");
    expect(result.drift).toEqual(["price"]);
  });

  it("flags per-variant inventory drift", () => {
    const item = squareItem();
    item.variations[0].inventoryTotal = 11;
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink(),
      item,
      "USD",
    );
    expect(result.drift).toEqual(["inventory"]);
  });

  it("skips price for variable pricing and mismatched currencies", () => {
    const variable = squareItem();
    variable.variations[0].pricingType = "VARIABLE_PRICING";
    variable.variations[0].priceCents = 100;
    expect(
      verifyLinkedProduct(shopifySummary(), productLink(), variable, "USD")
        .kind,
    ).toBe("matched");

    const foreign = squareItem();
    foreign.variations[0].currency = "CAD";
    foreign.variations[0].priceCents = 100;
    expect(
      verifyLinkedProduct(shopifySummary(), productLink(), foreign, "USD").kind,
    ).toBe("matched");
  });

  it("skips inventory when either side does not track it", () => {
    const untrackedSquare = squareItem();
    untrackedSquare.variations[0].inventoryTotal = null;
    expect(
      verifyLinkedProduct(
        shopifySummary(),
        productLink(),
        untrackedSquare,
        "USD",
      ).kind,
    ).toBe("matched");

    const untrackedShopify = shopifySummary();
    untrackedShopify.variants[0].inventoryQuantity = null;
    const item = squareItem();
    item.variations[0].inventoryTotal = 7;
    expect(
      verifyLinkedProduct(untrackedShopify, productLink(), item, "USD").kind,
    ).toBe("matched");
  });

  it("flags an unlinked Shopify variant as variant drift", () => {
    const product = shopifySummary();
    product.variants.push({
      variantId: "gid://shopify/ProductVariant/2",
      title: null,
      sku: "TEA-001-B",
      priceCents: 2100,
      inventoryQuantity: 3,
    });
    const result = verifyLinkedProduct(
      product,
      productLink(),
      squareItem(),
      "USD",
    );
    expect(result.kind).toBe("differences");
    expect(result.drift).toEqual(["variants"]);
  });

  it("flags an unlinked Square variation as variant drift", () => {
    const item = squareItem();
    item.variations.push({
      squareVariationId: "SQV2",
      name: null,
      sku: "TEA-001-B",
      pricingType: "FIXED_PRICING",
      priceCents: 2100,
      currency: "USD",
      inventoryTotal: 3,
    });
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink(),
      item,
      "USD",
    );
    expect(result.drift).toEqual(["variants"]);
  });

  it("allows a matching Square-only variant without variant drift", () => {
    const product = shopifySummary({
      title: "Breakfast Tea",
      skus: ["TEA-2", "TEA-4"],
      variants: [
        {
          variantId: "shopify-2oz",
          title: "2 oz",
          sku: "TEA-2",
          priceCents: 1800,
          inventoryQuantity: 4,
        },
        {
          variantId: "shopify-4oz",
          title: "4 oz",
          sku: "TEA-4",
          priceCents: 3200,
          inventoryQuantity: 2,
        },
      ],
    });
    const item = squareItem({
      name: "Breakfast Tea",
      skus: ["TEA-1", "TEA-2", "TEA-4"],
      variations: [
        {
          squareVariationId: "square-1oz",
          name: "1 oz",
          sku: "TEA-1",
          pricingType: "FIXED_PRICING",
          priceCents: 1000,
          currency: "USD",
          inventoryTotal: 8,
        },
        {
          squareVariationId: "square-2oz",
          name: "2 oz",
          sku: "TEA-2",
          pricingType: "FIXED_PRICING",
          priceCents: 1800,
          currency: "USD",
          inventoryTotal: 4,
        },
        {
          squareVariationId: "square-4oz",
          name: "4 oz",
          sku: "TEA-4",
          pricingType: "FIXED_PRICING",
          priceCents: 3200,
          currency: "USD",
          inventoryTotal: 2,
        },
      ],
    });
    const link = productLink({
      variants: [
        {
          shopifyVariantId: "shopify-2oz",
          squareVariationId: "square-2oz",
        },
        {
          shopifyVariantId: "shopify-4oz",
          squareVariationId: "square-4oz",
        },
      ],
    });
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [
          { field: "title", operator: "contains", value: "Tea" },
          { field: "variant_title", operator: "is", value: "1 oz" },
        ],
      },
    ];

    const result = verifyLinkedProduct(
      product,
      link,
      item,
      "USD",
      undefined,
      rules,
    );

    expect(result.kind).toBe("matched");
    expect(result.drift).toEqual([]);
    expect(result.ruleViolation).toBeNull();
  });

  it("flags a variant rule when the covered variant exists on both channels", () => {
    const product = shopifySummary({
      title: "Breakfast Tea",
      variants: [
        {
          variantId: "shopify-1oz",
          title: "1 oz",
          sku: "TEA-1",
          priceCents: 1000,
          inventoryQuantity: 8,
        },
      ],
    });
    const item = squareItem({
      name: "Breakfast Tea",
      variations: [
        {
          squareVariationId: "square-1oz",
          name: "1 oz",
          sku: "TEA-1",
          pricingType: "FIXED_PRICING",
          priceCents: 1000,
          currency: "USD",
          inventoryTotal: 8,
        },
      ],
    });
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [{ field: "variant_title", operator: "is", value: "1 oz" }],
      },
    ];

    const result = verifyLinkedProduct(
      product,
      productLink({
        variants: [
          {
            shopifyVariantId: "shopify-1oz",
            squareVariationId: "square-1oz",
          },
        ],
      }),
      item,
      "USD",
      undefined,
      rules,
    );

    expect(result.kind).toBe("differences");
    expect(result.ruleViolation).toBe("SQUARE");
  });

  it("pairs the remainder by SKU when the link has no variant links", () => {
    // Legacy product-level links (migrated from ItemMapping) carry no
    // variant links; unambiguous SKUs inside the linked pair fill the gap.
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink({ variants: [] }),
      squareItem(),
      "USD",
    );
    expect(result.kind).toBe("matched");
    expect(result.drift).toEqual([]);
  });

  it("flags a variant rule proven by SKU pairing when the link stores no variant links", () => {
    // The legacy-link version of the both-channels proof: the Shopify
    // variant's title matches a Shopify-only rule, the Square counterpart
    // is titled differently (so the rule maps miss it there), and no stored
    // variant link exists — only the unambiguous SKU pair shows the covered
    // variant living on both channels. That is a violation, not a variant
    // to quietly filter out of the comparison.
    const product = shopifySummary({
      title: "Breakfast Tea",
      variants: [
        {
          variantId: "shopify-1oz",
          title: "1 oz",
          sku: "TEA-1",
          priceCents: 1000,
          inventoryQuantity: 8,
        },
      ],
    });
    const item = squareItem({
      name: "Breakfast Tea",
      skus: ["TEA-1"],
      variations: [
        {
          squareVariationId: "square-1oz",
          name: "One Ounce",
          sku: "TEA-1",
          pricingType: "FIXED_PRICING",
          priceCents: 1000,
          currency: "USD",
          inventoryTotal: 8,
        },
      ],
    });
    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "variant_title", operator: "is", value: "1 oz" }],
      },
    ];

    const result = verifyLinkedProduct(
      product,
      productLink({ variants: [] }),
      item,
      "USD",
      undefined,
      rules,
    );

    expect(result.kind).toBe("differences");
    expect(result.ruleViolation).toBe("SHOPIFY");
  });

  it("catches drift on implicitly paired variants too", () => {
    const item = squareItem();
    item.variations[0].priceCents = 2000;
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink({ variants: [] }),
      item,
      "USD",
    );
    expect(result.kind).toBe("differences");
    expect(result.drift).toEqual(["price"]);
  });

  it("does not implicitly pair duplicate SKUs", () => {
    const product = shopifySummary();
    product.variants.push({
      variantId: "gid://shopify/ProductVariant/2",
      title: null,
      sku: "TEA-001",
      priceCents: 1800,
      inventoryQuantity: 1,
    });
    const result = verifyLinkedProduct(
      product,
      productLink({ variants: [] }),
      squareItem(),
      "USD",
    );
    expect(result.kind).toBe("differences");
    expect(result.drift).toEqual(["variants"]);
  });

  it("heals a dangling variant link end when the remainder pairs by SKU", () => {
    const link = productLink({
      variants: [
        {
          shopifyVariantId: "gid://shopify/ProductVariant/deleted",
          squareVariationId: "SQV1",
        },
      ],
    });
    const result = verifyLinkedProduct(
      shopifySummary(),
      link,
      squareItem(),
      "USD",
    );
    expect(result.kind).toBe("matched");
  });

  it("flags a dangling variant link end the remainder cannot re-pair", () => {
    const link = productLink({
      variants: [
        {
          shopifyVariantId: "gid://shopify/ProductVariant/deleted",
          squareVariationId: "SQV1",
        },
      ],
    });
    const item = squareItem();
    item.variations[0].sku = null; // nothing to re-pair by
    const result = verifyLinkedProduct(shopifySummary(), link, item, "USD");
    expect(result.kind).toBe("differences");
    expect(result.drift).toEqual(["variants"]);
  });

  it("reports a linked item missing from the Square cache", () => {
    const result = verifyLinkedProduct(
      shopifySummary(),
      productLink(),
      undefined,
      "USD",
    );
    expect(result.kind).toBe("differences");
    expect(result.linked).toBe(true);
    expect(result.squareItem).toBeNull();
    expect(result.drift).toEqual(["variants"]);
  });
});

describe("suggestSquareMatch", () => {
  it("suggests an aligned SKU pair instead of matching it", () => {
    const map = buildSquareSkuMap([squareItem()]);
    const result = suggestSquareMatch(shopifySummary(), map, new Set());
    expect(result.kind).toBe("suggested");
    expect(result.linked).toBe(false);
    expect(result.matchCount).toBe(1);
    expect(result.squareItem?.squareItemId).toBe("SQ1");
  });

  it("counts multiple candidates and picks a deterministic representative", () => {
    const map = buildSquareSkuMap([
      squareItem(),
      squareItem({ id: "sq-row-2", squareItemId: "SQ2", name: "Alt listing" }),
    ]);
    const result = suggestSquareMatch(shopifySummary(), map, new Set());
    expect(result.kind).toBe("suggested");
    expect(result.matchCount).toBe(2);
    // First by name.
    expect(result.squareItem?.squareItemId).toBe("SQ2");
  });

  it("never suggests an item that is already linked elsewhere", () => {
    const map = buildSquareSkuMap([squareItem()]);
    const result = suggestSquareMatch(shopifySummary(), map, new Set(["SQ1"]));
    expect(result.kind).toBe("only_shopify");
    expect(result.squareItem).toBeNull();
  });

  it("reports products with no Square counterpart", () => {
    const result = suggestSquareMatch(shopifySummary(), new Map(), new Set());
    expect(result.kind).toBe("only_shopify");
    expect(result.squareItem).toBeNull();
  });
});

describe("unmatchedSquareItems", () => {
  it("keeps items whose SKUs never appear in Shopify, including SKU-less items", () => {
    const items = [
      squareItem(),
      squareItem({ id: "sq-row-2", squareItemId: "SQ2", skus: ["POS-ONLY"] }),
      squareItem({ id: "sq-row-3", squareItemId: "SQ3", skus: [] }),
    ];
    const result = unmatchedSquareItems(items, new Set(["TEA-001"]));
    expect(result.map((item) => item.squareItemId)).toEqual(["SQ2", "SQ3"]);
  });
});

describe("buildComparisonContext", () => {
  it("computes stats across both catalogs and carries the partial flag", () => {
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: true,
      variants: [
        sweepRow(),
        sweepRow({
          variantId: "gid://shopify/ProductVariant/2",
          sku: "TEA-002",
          priceCents: 1500,
          productId: "gid://shopify/Product/2",
          productTitle: "Shan Lin Xi",
          productTotalInventory: 11,
        }),
        sweepRow({
          variantId: "gid://shopify/ProductVariant/3",
          sku: null,
          priceCents: 900,
          productId: "gid://shopify/Product/3",
          productTitle: "Oolong Gift Set",
        }),
      ],
    };
    const squareItems = [
      squareItem(),
      squareItem({
        id: "sq-row-2",
        squareItemId: "SQ2",
        name: "Shan Lin Xi",
        skus: ["TEA-002"],
      }),
      squareItem({
        id: "sq-row-3",
        squareItemId: "SQ3",
        name: "Tasting Flight",
        skus: ["FLIGHT-1"],
      }),
    ];

    const context = buildComparisonContext(sweep, squareItems);

    expect(context.stats).toEqual({
      shopifyProducts: 3,
      matched: 0,
      differences: 0,
      suggested: 2, // TEA-001 and TEA-002 pairs await confirmation
      onlyShopify: 1, // gift set has no SKU
      onlySquare: 1, // tasting flight
      ruleCovered: 0,
      inventoryDrift: 0, // nothing here is linked, so nothing can drift
      locationScoped: false, // no sync pair in play for this comparison
      sweepPartial: true,
    });
    expect(context.onlySquare[0].squareItemId).toBe("SQ3");
  });

  it("verifies linked products instead of suggesting them", () => {
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: false,
      variants: [sweepRow({ inventoryQuantity: 42 })],
    };
    const context = buildComparisonContext(
      sweep,
      [squareItem()],
      [],
      [productLink()],
    );
    const comparison = context.comparisons.get("gid://shopify/Product/1")!;
    expect(comparison.kind).toBe("matched");
    expect(comparison.linked).toBe(true);
    expect(context.stats).toMatchObject({ matched: 1, suggested: 0 });
  });

  it("keeps a linked Square item out of onlySquare even without SKU overlap", () => {
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: false,
      variants: [sweepRow({ sku: "RENAMED-1" })],
    };
    // Item's SKUs no longer intersect Shopify's, but the link still claims it.
    const context = buildComparisonContext(
      sweep,
      [squareItem()],
      [],
      [productLink()],
    );
    expect(context.onlySquare).toEqual([]);
    expect(context.stats.onlySquare).toBe(0);
  });

  it("keeps a linked item claimed when a partial sweep may hide its product", () => {
    // Missing from a partial sweep may just mean "beyond the cap", not
    // "deleted" — the link keeps its claim instead of demoting the item.
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: true,
      variants: [],
    };
    const context = buildComparisonContext(
      sweep,
      [squareItem()],
      [],
      [productLink()],
    );
    expect(context.onlySquare).toEqual([]);
    expect(context.stats.onlySquare).toBe(0);
  });

  it("ignores an orphaned link whose Shopify product is gone", () => {
    // The merchant deleted the imported draft: the item must fall back to
    // Square-only instead of vanishing behind a stale link.
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: false,
      variants: [],
    };
    const context = buildComparisonContext(
      sweep,
      [squareItem()],
      [],
      [productLink()],
    );
    expect(context.onlySquare.map((item) => item.squareItemId)).toEqual([
      "SQ1",
    ]);
    expect(context.stats.onlySquare).toBe(1);
  });

  const baseSweep = (): VariantSweep => ({
    shopCurrency: "USD",
    partial: false,
    variants: [sweepRow()],
  });

  it("SHOPIFY rule covering an only-in-Shopify product silences it as rule_covered", () => {
    const sweep: VariantSweep = {
      ...baseSweep(),
      variants: [
        sweepRow({
          sku: "TEA-999",
          productId: "gid://shopify/Product/9",
          productTitle: "Members-Only Blend",
        }),
      ],
    };
    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "sku", operator: "is", value: "TEA-999" }],
      },
    ];

    const context = buildComparisonContext(sweep, [], rules);
    const comparison = context.comparisons.get("gid://shopify/Product/9")!;

    expect(comparison.kind).toBe("rule_covered");
    expect(comparison.ruleViolation).toBeNull();
    expect(context.stats.onlyShopify).toBe(0);
    expect(context.stats.ruleCovered).toBe(1);
  });

  it("SHOPIFY rule covering a linked product is a violation, preserving drift", () => {
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: false,
      variants: [sweepRow({ inventoryQuantity: 42 })],
    };
    const item = squareItem();
    item.variations[0].inventoryTotal = 11;
    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "sku", operator: "is", value: "TEA-001" }],
      },
    ];

    const context = buildComparisonContext(sweep, [item], rules, [
      productLink(),
    ]);
    const comparison = context.comparisons.get("gid://shopify/Product/1")!;

    expect(comparison.kind).toBe("differences");
    expect(comparison.ruleViolation).toBe("SHOPIFY");
    expect(comparison.drift).toEqual(["inventory"]);
    expect(context.stats.differences).toBe(1);
  });

  it("SHOPIFY rule covering a suggested match is a violation too", () => {
    const context = buildComparisonContext(
      baseSweep(),
      [squareItem()],
      [
        {
          platform: "SHOPIFY",
          conditions: [{ field: "sku", operator: "is", value: "TEA-001" }],
        },
      ],
    );
    const comparison = context.comparisons.get("gid://shopify/Product/1")!;
    expect(comparison.kind).toBe("differences");
    expect(comparison.ruleViolation).toBe("SHOPIFY");
    expect(context.stats.suggested).toBe(0);
    expect(context.stats.differences).toBe(1);
  });

  it("SQUARE rule covering a Shopify-only product is a violation", () => {
    const sweep = baseSweep();
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [{ field: "sku", operator: "is", value: "TEA-001" }],
      },
    ];

    const context = buildComparisonContext(sweep, [], rules);
    const comparison = context.comparisons.get("gid://shopify/Product/1")!;

    expect(comparison.kind).toBe("differences");
    expect(comparison.ruleViolation).toBe("SQUARE");
    expect(context.stats.onlyShopify).toBe(0);
    expect(context.stats.differences).toBe(1);
  });

  it("SQUARE rule silences an unmatched Square item but keeps it visible", () => {
    const sweep = baseSweep();
    const squareItems = [
      squareItem({
        id: "sq-row-2",
        squareItemId: "SQ2",
        name: "POS Only",
        skus: ["POS-1"],
        variations: [
          {
            squareVariationId: "SQV2",
            name: "Regular",
            sku: "POS-1",
            pricingType: "FIXED_PRICING",
            priceCents: 1800,
            currency: "USD",
            inventoryTotal: 42,
          },
        ],
      }),
    ];
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [{ field: "sku", operator: "is", value: "POS-1" }],
      },
    ];

    const context = buildComparisonContext(sweep, squareItems, rules);

    // Still listed (with a covered marker), but no longer a discrepancy.
    expect(context.onlySquare.map((item) => item.squareItemId)).toEqual([
      "SQ2",
    ]);
    expect(context.squareRuleCovered.has("sq-row-2")).toBe(true);
    expect(context.stats.onlySquare).toBe(0);
    expect(context.stats.ruleCovered).toBe(1);
  });

  it("a SKU rule covering only SOME variants no longer silences the whole item — deliberate", () => {
    // Variant-grain semantics, pinned on purpose: before variant rules, ONE
    // matching SKU silenced the whole one-sided item. Now SKU conditions
    // cover matching variants only, so an item with an uncovered variant
    // (here a SKU-less one) stays a discrepancy — the uncovered variant
    // really is missing from the other channel and a partial rule must not
    // hide it. A merchant silences the rest with a broader title rule.
    const sweep = baseSweep();
    const squareItems = [
      squareItem({
        id: "sq-row-2",
        squareItemId: "SQ2",
        name: "POS Only",
        skus: ["POS-1"],
        variations: [
          {
            squareVariationId: "SQV2",
            name: "Regular",
            sku: "POS-1",
            pricingType: "FIXED_PRICING",
            priceCents: 1800,
            currency: "USD",
            inventoryTotal: 42,
          },
          {
            squareVariationId: "SQV3",
            name: "Large",
            sku: null,
            pricingType: "FIXED_PRICING",
            priceCents: 2400,
            currency: "USD",
            inventoryTotal: 12,
          },
        ],
      }),
    ];
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [{ field: "sku", operator: "starts_with", value: "POS-" }],
      },
    ];

    const context = buildComparisonContext(sweep, squareItems, rules);

    expect(context.squareRuleCovered.has("sq-row-2")).toBe(false);
    expect(context.stats.ruleCovered).toBe(0);
    expect(context.stats.onlySquare).toBe(1);
  });

  it("SHOPIFY rule covering an unmatched Square item keeps it, flagged as a violation", () => {
    const sweep = baseSweep();
    const squareItems = [
      squareItem({
        id: "sq-row-2",
        squareItemId: "SQ2",
        name: "POS Only",
        skus: ["POS-1"],
        variations: [
          {
            squareVariationId: "SQV2",
            name: "Regular",
            sku: "POS-1",
            pricingType: "FIXED_PRICING",
            priceCents: 1800,
            currency: "USD",
            inventoryTotal: 42,
          },
        ],
      }),
    ];
    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "sku", operator: "is", value: "POS-1" }],
      },
    ];

    const context = buildComparisonContext(sweep, squareItems, rules);

    expect(context.onlySquare.map((item) => item.squareItemId)).toEqual([
      "SQ2",
    ]);
    expect(context.stats.onlySquare).toBe(1);
    expect(context.squareRuleViolations.has("sq-row-2")).toBe(true);
  });

  it("rules that match nothing leave stats identical to a no-rules run", () => {
    const sweep: VariantSweep = {
      shopCurrency: "USD",
      partial: false,
      variants: [
        sweepRow(),
        sweepRow({
          sku: "TEA-002",
          productId: "gid://shopify/Product/2",
          productTitle: "Shan Lin Xi",
        }),
      ],
    };
    const squareItems = [
      squareItem(),
      squareItem({
        id: "sq-row-2",
        squareItemId: "SQ2",
        name: "Tasting Flight",
        skus: ["FLIGHT-1"],
      }),
    ];
    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "sku", operator: "is", value: "NO-MATCH" }],
      },
    ];

    const withRules = buildComparisonContext(sweep, squareItems, rules);
    const withoutRules = buildComparisonContext(sweep, squareItems, []);

    expect(withRules.stats).toEqual(withoutRules.stats);
  });

  it("first covering rule wins when two rules cover the same product", () => {
    const sweep = baseSweep();
    const rules: PlatformRuleInput[] = [
      {
        platform: "SQUARE",
        conditions: [{ field: "sku", operator: "is", value: "TEA-001" }],
      },
      {
        platform: "SHOPIFY",
        conditions: [{ field: "sku", operator: "is", value: "TEA-001" }],
      },
    ];

    const context = buildComparisonContext(sweep, [], rules);
    const comparison = context.comparisons.get("gid://shopify/Product/1")!;

    // The first rule (SQUARE) wins, not the second (SHOPIFY).
    expect(comparison.ruleViolation).toBe("SQUARE");
  });
});

describe("applyPlatformRules", () => {
  it("returns the comparison unchanged when no rule covers the product", () => {
    const comparison = suggestSquareMatch(
      shopifySummary(),
      new Map(),
      new Set(),
    );
    const result = applyPlatformRules(comparison, shopifySummary(), []);
    expect(result).toEqual(comparison);
  });

  it("flags a variant rule proven by SKU pairing on a SUGGESTED counterpart", () => {
    // Same both-channels proof as verifyLinkedProduct, on the unlinked
    // path: the Shopify variant's title matches a Shopify-only rule, the
    // suggested Square counterpart is titled differently (so the Square
    // rule map misses it), and only the unambiguous SKU pair shows the
    // covered variant selling on both channels.
    const product = shopifySummary({
      title: "Breakfast Tea",
      skus: ["TEA-1"],
      variants: [
        {
          variantId: "shopify-1oz",
          title: "1 oz",
          sku: "TEA-1",
          priceCents: 1000,
          inventoryQuantity: 8,
        },
      ],
    });
    const item = squareItem({
      name: "Breakfast Tea",
      skus: ["TEA-1"],
      variations: [
        {
          squareVariationId: "square-1oz",
          name: "One Ounce",
          sku: "TEA-1",
          pricingType: "FIXED_PRICING",
          priceCents: 1000,
          currency: "USD",
          inventoryTotal: 8,
        },
      ],
    });
    const suggested = suggestSquareMatch(
      product,
      buildSquareSkuMap([item]),
      new Set(),
    );
    expect(suggested.kind).toBe("suggested");

    const rules: PlatformRuleInput[] = [
      {
        platform: "SHOPIFY",
        conditions: [{ field: "variant_title", operator: "is", value: "1 oz" }],
      },
    ];
    const result = applyPlatformRules(suggested, product, rules);

    expect(result.kind).toBe("differences");
    expect(result.ruleViolation).toBe("SHOPIFY");
  });
});
