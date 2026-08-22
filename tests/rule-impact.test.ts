import { describe, expect, it } from "vitest";

import type {
  ComparisonContext,
  ProductComparison,
  ShopifyProductSummary,
  SquareItemSummary,
} from "../app/.server/catalog-compare";
import {
  buildRuleImpactCandidates,
  filterRuleImpactCandidates,
  ruleImpactSkuLabel,
} from "../app/.server/rule-impact";

function shopifyProduct(
  overrides: Partial<ShopifyProductSummary> = {},
): ShopifyProductSummary {
  return {
    id: "gid://shopify/Product/1",
    title: "Winter Tea",
    status: "ACTIVE",
    totalInventory: 4,
    priceMinCents: 1200,
    priceMaxCents: 1200,
    skus: ["TEA-1"],
    variants: [],
    createdAtMs: 1,
    updatedAtMs: null,
    ...overrides,
  };
}

function squareItem(
  overrides: Partial<SquareItemSummary> = {},
): SquareItemSummary {
  return {
    id: "square-row-1",
    squareItemId: "SQ-1",
    name: "Winter Tea",
    status: "ACTIVE",
    imageUrl: null,
    priceMinCents: 1200,
    priceMaxCents: 1200,
    hasVariablePrice: false,
    currency: "USD",
    inventoryTotal: 4,
    skus: ["TEA-1"],
    variations: [],
    createdAtMs: 1,
    sourceUpdatedAtMs: null,
    ...overrides,
  };
}

function comparison(item: SquareItemSummary | null): ProductComparison {
  return {
    kind: item ? "matched" : "only_shopify",
    linked: Boolean(item),
    matchCount: item ? 1 : 0,
    drift: [],
    squareItem: item,
    ruleViolation: null,
  };
}

function context(
  products: ShopifyProductSummary[],
  onlySquare: SquareItemSummary[] = [],
  comparisons: ProductComparison[] = products.map(() => comparison(null)),
): Pick<ComparisonContext, "summaries" | "comparisons" | "onlySquare"> {
  return {
    summaries: new Map(products.map((product) => [product.id, product])),
    comparisons: new Map(
      products.map((product, index) => [product.id, comparisons[index]]),
    ),
    onlySquare,
  };
}

describe("buildRuleImpactCandidates", () => {
  const conditions = [
    { field: "title" as const, operator: "contains" as const, value: "Tea" },
  ];

  it("includes a matching Shopify product", () => {
    const product = shopifyProduct();
    const [candidate] = buildRuleImpactCandidates(context([product]), {
      conditions,
    });

    expect(candidate).toMatchObject({
      shopifyProductId: product.id,
      title: product.title,
      inShopify: true,
      inSquare: false,
    });
  });

  it("shows both channels when the Shopify product has a Square counterpart", () => {
    const product = shopifyProduct();
    const item = squareItem();
    const [candidate] = buildRuleImpactCandidates(
      context([product], [], [comparison(item)]),
      { conditions },
    );

    expect(candidate).toMatchObject({ inShopify: true, inSquare: true });
  });

  it("includes a matching unmatched Square item", () => {
    const [candidate] = buildRuleImpactCandidates(context([], [squareItem()]), {
      conditions,
    });

    expect(candidate).toMatchObject({
      shopifyProductId: null,
      squareItemId: "SQ-1",
      inShopify: false,
      inSquare: true,
    });
  });

  it("omits products that do not satisfy every condition", () => {
    const product = shopifyProduct({ title: "Summer Coffee" });
    expect(
      buildRuleImpactCandidates(context([product]), {
        conditions,
      }),
    ).toEqual([]);
  });

  it("includes a product when one variant matches", () => {
    const product = shopifyProduct({
      variants: [
        {
          variantId: "variant-1",
          title: "1 oz",
          sku: "TEA-1",
          priceCents: 1200,
          inventoryQuantity: 4,
        },
      ],
    });

    expect(
      buildRuleImpactCandidates(context([product]), {
        conditions: [
          { field: "variant_title", operator: "is", value: "1 oz" },
        ],
      }),
    ).toHaveLength(1);
  });
});

describe("rule impact display helpers", () => {
  it("searches product titles and SKUs case-insensitively", () => {
    const product = shopifyProduct();
    const candidates = buildRuleImpactCandidates(context([product]), {
      conditions: [{ field: "title", operator: "contains", value: "Winter" }],
    });

    expect(filterRuleImpactCandidates(candidates, "winter")).toHaveLength(1);
    expect(filterRuleImpactCandidates(candidates, "tea-1")).toHaveLength(1);
    expect(filterRuleImpactCandidates(candidates, "coffee")).toHaveLength(0);
  });

  it("summarizes additional SKUs", () => {
    expect(ruleImpactSkuLabel([])).toBeNull();
    expect(ruleImpactSkuLabel(["ONE"])).toBe("ONE");
    expect(ruleImpactSkuLabel(["ONE", "TWO", "THREE"])).toBe("ONE +2 more");
  });
});
