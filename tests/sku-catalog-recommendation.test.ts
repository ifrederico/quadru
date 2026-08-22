import { describe, expect, it } from "vitest";

import {
  CATALOG_REFUSAL_MESSAGES,
  catalogRefusalMessage,
  chooseCategoryScope,
  recommendSkuFromCatalog,
} from "../app/lib/sku-catalog-recommendation";
import type { CatalogRecommendationResult } from "../app/lib/sku-catalog-recommendation";
import type { SkuContextEntry } from "../app/lib/sku-suggest";

function entry(
  sku: string,
  name: string,
  variant: string,
  category = "Loose Leaf",
): SkuContextEntry {
  return { sku, name, variant, category, channel: "shopify" };
}

/** Narrow to the recommendation arm so a regression that starts refusing
 * fails with the reason it refused for, not an undefined-property error. */
function recommended(result: CatalogRecommendationResult) {
  if (result.outcome !== "recommended") {
    throw new Error(`expected a recommendation, refused: ${result.reason}`);
  }
  return result;
}

/** Two categories whose only shared token is the one every label carries.
 * Pre-fix, the gift names shared two words with the request, so name rarity
 * ranked the gift rows above the tea rows and a loose-leaf request was
 * answered by continuing the GIFT family. */
function sharedTokenCatalog(): SkuContextEntry[] {
  return [
    entry("108001", "Jaipuri Assam Black", "1 oz", "Tea"),
    entry("108002", "Jaipuri Assam Black", "2 oz", "Tea"),
    entry("108101", "SML Mtn Black", "1 oz", "Tea"),
    entry("108102", "SML Mtn Black", "2 oz", "Tea"),
    entry("108201", "Taiwanese Tea Gift Set", "Default", "Tea Gifts"),
    entry("108202", "Taiwanese Tea Gift Set", "Deluxe", "Tea Gifts"),
    entry("108301", "Taiwanese Tea Sampler", "Default", "Tea Gifts"),
    entry("108302", "Taiwanese Tea Sampler", "Deluxe", "Tea Gifts"),
  ];
}

describe("recommendSkuFromCatalog", () => {
  it("uses the closest numeric product families instead of a global maximum", () => {
    const context = [
      entry(
        "905801",
        "Year of the Horse Greeting Card",
        "1 pack",
        "Stationery",
      ),
      entry("905800", "Lunar New Year Horse Stickers", "", "Stationery"),
      entry("103301", "Rosy Black", "1 oz"),
      entry("108001", "Jaipuri Assam Black", "1 oz"),
      entry("108101", "SML Mtn Black", "1 oz"),
      entry("107901", "Jade Rouge", "1 oz"),
      entry("107902", "Jade Rouge", "2 oz"),
      entry("107904", "Jade Rouge", "4 oz"),
      entry("107908", "Jade Rouge", "8 oz"),
    ];

    const result = recommended(
      recommendSkuFromCatalog(context, {
        name: "Black Bloom",
        productType: "Loose Leaf",
        variant: "1 oz",
      }),
    );

    expect(result.candidate.sku).toBe("108201");
    expect(result.candidate.alternates).toEqual([
      "108301",
      "108401",
      "108501",
    ]);
    expect(result.rule).toMatchObject({
      format: "numeric_family",
      familyWidth: 4,
      variantWidth: 2,
      variantSuffix: "01",
      anchorFamilies: ["1080", "1081"],
    });
    expect(JSON.stringify(result)).not.toContain("9059");
  });

  it("uses an exact known variant suffix when the catalog supports it", () => {
    const context = [
      entry("107901", "Jade Rouge", "1 oz"),
      entry("107902", "Jade Rouge", "2 oz"),
      entry("107904", "Jade Rouge", "4 oz"),
      entry("108001", "Jaipuri Assam Black", "1 oz"),
      entry("108002", "Jaipuri Assam Black", "2 oz"),
      entry("108004", "Jaipuri Assam Black", "4 oz"),
      entry("108101", "SML Mtn Black", "1 oz"),
      entry("108102", "SML Mtn Black", "2 oz"),
      entry("108104", "SML Mtn Black", "4 oz"),
    ];

    expect(
      recommended(
        recommendSkuFromCatalog(context, {
          name: "Black Bloom",
          productType: "Loose Leaf",
          variant: "4 oz",
        }),
      ).candidate.sku,
    ).toBe("108204");
  });

  it("does not let generic tea-named gift families outweigh loose-leaf black tea", () => {
    const context = [
      entry("400101", "Iconic Taiwanese Tea Set", "", "Retail Gifts"),
      entry("400201", "Formosa Collection", "", "Retail Gifts"),
      entry("400301", "Choicest Tea & Biscuits", "", "Retail Gifts"),
      entry("400401", "Classic Taiwanese Oolong Set", "", "Retail Gifts"),
      entry("400501", "High Mountain Tea Set", "", "Retail Gifts"),
      entry("400601", "Superb Iced Tea Duo", "", "Retail Gifts"),
      entry("400701", "Royal Teatime Jubilee", "", "Retail Gifts"),
      entry("400801", "Teatime Spectacular", "", "Retail Gifts"),
      entry("103601", "Bergamot Black", "", "Retail Loose Leaf Tea"),
      entry("108001", "Jaipuri Assam Black", "1 oz", "Retail Loose Leaf Tea"),
      entry("108101", "SML Mtn Black", "1 oz", "Retail Loose Leaf Tea"),
      entry("107901", "Jade Rouge", "1 oz", "Retail Loose Leaf Tea"),
      entry("107902", "Jade Rouge", "2 oz", "Retail Loose Leaf Tea"),
      entry("107904", "Jade Rouge", "4 oz", "Retail Loose Leaf Tea"),
    ];
    const request = {
      name: "Taiwanese black tea",
      variant: "1 oz",
    };

    // TEA is in one of the two labels, so it still discriminates and the
    // loose-leaf family is selected from the merchant's own vocabulary.
    const result = recommended(
      recommendSkuFromCatalog(context, { ...request, productType: "Tea" }),
    );

    expect(result.candidate.sku).toBe("108201");
    expect(result.candidate.alternates).toEqual([
      "108301",
      "108401",
      "108501",
    ]);
    expect(result.rule).toMatchObject({
      format: "numeric_family",
      anchorFamilies: ["1080", "1081"],
      variantSuffix: "01",
    });
    // Without a product type nothing says which of the two families the
    // request belongs to, and the product name alone is not evidence.
    expect(
      recommendSkuFromCatalog(context, { ...request, productType: null }),
    ).toEqual({ outcome: "refused", reason: "ambiguous_scope" });
  });

  it("refuses a product type two of the store's labels fit equally well", () => {
    const context = [
      entry("400101", "Iconic Taiwanese Tea Set", "", "Gift"),
      entry("400201", "Formosa Collection", "", "Gift"),
      entry("108001", "Jaipuri Assam Black", "1 oz", "Retail Loose Leaf Tea"),
      entry("108002", "Jaipuri Assam Black", "2 oz", "Retail Loose Leaf Tea"),
      entry("108101", "SML Mtn Black", "1 oz", "Retail Loose Leaf Tea"),
      entry("108102", "SML Mtn Black", "2 oz", "Retail Loose Leaf Tea"),
      entry("107901", "Jade Rouge", "1 oz", "Loose Leaf"),
      entry("107902", "Jade Rouge", "2 oz", "Loose Leaf"),
    ];

    // "Loose Leaf" fits its own label and "Retail Loose Leaf Tea" identically,
    // and no token rule separates them. Their ROWS do: the two labels carry
    // entirely different SKUs here, so they are two families and the refusal
    // stands. It now names them, because "supply a product type" is advice this
    // merchant already followed.
    expect(
      recommendSkuFromCatalog(context, {
        name: "Black Bloom",
        productType: "Loose Leaf",
        variant: "1 oz",
      }),
    ).toEqual({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Loose Leaf", "Retail Loose Leaf Tea"],
    });

    // Naming the whole label is the way out of that refusal, and it still has
    // to come from the merchant's own vocabulary.
    const result = recommended(
      recommendSkuFromCatalog(context, {
        name: "Black Bloom",
        productType: "Retail Loose Leaf Tea",
        variant: "1 oz",
      }),
    );
    expect(result.candidate.sku).toBe("108201");
    expect(result.rule).toMatchObject({
      format: "numeric_family",
      anchorFamilies: ["1080", "1081"],
      variantSuffix: "01",
    });
    // The same proven scope, asked for a variant it never uses. The scope rule
    // and the variant rule are pinned on one fixture so neither can be relaxed
    // to rescue the other.
    expect(
      recommendSkuFromCatalog(context, {
        name: "Black Bloom",
        productType: "Retail Loose Leaf Tea",
        variant: "100 g",
      }),
    ).toEqual({ outcome: "refused", reason: "unsupported_variant" });
  });

  it("continues a catalog-derived trailing numeric sequence", () => {
    const context = [
      entry("TEA-001", "Ceylon black tea", "100 g", "Tea"),
      entry("TEA-002", "Assam black tea", "100 g", "Tea"),
      entry("TEA-003", "Jasmine green tea", "100 g", "Tea"),
      entry("MUG-010", "Stoneware mug", "Default Title", "Accessories"),
    ];

    const result = recommended(
      recommendSkuFromCatalog(context, {
        name: "Darjeeling black tea",
        productType: "Tea",
        variant: "100 g",
      }),
    );

    expect(result.candidate.sku).toBe("TEA-004");
    expect(result.rule).toMatchObject({
      format: "trailing_sequence",
      sequencePrefix: "TEA-",
    });
  });

  it("returns no recommendation when the catalog has no supported pattern", () => {
    expect(
      recommendSkuFromCatalog(
        [entry("HANDMADE", "One-off object", "Default Title", "Art")],
        { name: "Another object", productType: "Art" },
      ),
    ).toEqual({ outcome: "refused", reason: "no_supported_pattern" });
  });

  it("fails closed when equally relevant categories use incompatible SKU systems", () => {
    const result = recommendSkuFromCatalog(
      [
        entry("400101", "Taiwanese Tea Gift Set", "Default", "Tea Gifts"),
        entry("400102", "Taiwanese Tea Gift Set", "Deluxe", "Tea Gifts"),
        entry("400201", "Taiwanese Tea Sampler", "Default", "Tea Gifts"),
        entry("400202", "Taiwanese Tea Sampler", "Deluxe", "Tea Gifts"),
        entry("108001", "Jaipuri Assam Black", "1 oz", "Loose Leaf Tea"),
        entry("108002", "Jaipuri Assam Black", "2 oz", "Loose Leaf Tea"),
        entry("108101", "SML Mtn Black", "1 oz", "Loose Leaf Tea"),
        entry("108102", "SML Mtn Black", "2 oz", "Loose Leaf Tea"),
      ],
      {
        name: "Taiwanese black tea",
        productType: "Tea",
        variant: "1 oz",
      },
    );

    // TEA is carried by both labels, so it separates nothing, and the two
    // labels carry different products, so nothing else does either.
    expect(result).toEqual({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Loose Leaf Tea", "Tea Gifts"],
    });
  });

  it("refuses a product type whose only match is a token every category shares", () => {
    const context = sharedTokenCatalog();

    expect(
      recommendSkuFromCatalog(context, {
        name: "Taiwanese black tea",
        productType: "Tea",
        variant: "1 oz",
      }),
    ).toEqual({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Tea", "Tea Gifts"],
    });

    // GIFTS is carried by one label out of two, so it still discriminates and
    // the same catalog answers a gift request.
    const gifts = recommended(
      recommendSkuFromCatalog(context, {
        name: "Taiwanese Tea Assortment",
        productType: "Tea Gifts",
        variant: "Default",
      }),
    );
    expect(gifts.candidate.sku).toBe("108401");
    expect(gifts.rule).toMatchObject({
      anchorFamilies: ["1082", "1083"],
      variantSuffix: "01",
      variantBasis: "exact_catalog_match",
    });
  });

  it("keeps refusing the shared token once the store carries a third category", () => {
    // The refusal above must not depend on the shared token appearing in EVERY
    // label. One unrelated category is enough to make TEA rarer than the label
    // count, and the tie between the two tea labels is what has to refuse.
    const context = [
      ...sharedTokenCatalog(),
      entry(
        "905801",
        "Year of the Horse Greeting Card",
        "1 pack",
        "Stationery",
      ),
    ];

    expect(
      recommendSkuFromCatalog(context, {
        name: "Taiwanese black tea",
        productType: "Tea",
        variant: "1 oz",
      }),
    ).toEqual({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Tea", "Tea Gifts"],
    });
    // Not a blanket refusal: the same three-label catalog still answers a
    // request that names one label.
    expect(
      recommended(
        recommendSkuFromCatalog(context, {
          name: "Taiwanese Tea Assortment",
          productType: "Tea Gifts",
          variant: "Default",
        }),
      ).candidate.sku,
    ).toBe("108401");
  });

  it("refuses a multi-category catalog when the request states no product type", () => {
    const context = sharedTokenCatalog();
    // GIFTS is deliberately in the product NAME and in exactly one of the two
    // labels, so it is the rare token that WOULD select the gift scope if the
    // name were ever reinstated as a fallback for a missing product type. The
    // name is not evidence, so this must still refuse.
    const name = "Taiwanese Gifts Assortment";

    expect(
      recommendSkuFromCatalog(context, {
        name,
        productType: null,
        variant: "Default",
      }),
    ).toEqual({ outcome: "refused", reason: "ambiguous_scope" });
    expect(
      recommended(
        recommendSkuFromCatalog(context, {
          name,
          productType: "Tea Gifts",
          variant: "Default",
        }),
      ).candidate.sku,
    ).toBe("108401");
  });

  it("does not reinterpret plain numeric serials as family and suffix codes", () => {
    const context = Array.from({ length: 10 }, (_, index) =>
      entry(
        String(100001 + index),
        `Item ${index + 1}`,
        "Default",
        "Items",
      ),
    );

    expect(
      recommendSkuFromCatalog(context, {
        name: "Another item",
        productType: "Items",
        variant: "Default",
      }),
    ).toEqual({ outcome: "refused", reason: "no_supported_pattern" });
  });

  it("does not escape a sparse matched category into an unrelated catalog", () => {
    const context = [
      entry("CND-001", "Rose Candle", "Default", "Candles"),
      entry("200001", "Tea A", "1 oz", "Tea"),
      entry("200002", "Tea A", "2 oz", "Tea"),
      entry("200101", "Tea B", "1 oz", "Tea"),
      entry("200102", "Tea B", "2 oz", "Tea"),
      entry("200201", "Tea C", "1 oz", "Tea"),
      entry("200202", "Tea C", "2 oz", "Tea"),
    ];

    expect(
      recommendSkuFromCatalog(context, {
        name: "Rose Candle",
        productType: "Candles",
        variant: "Default",
      }),
    ).toEqual({ outcome: "refused", reason: "no_supported_pattern" });
  });

  it("refuses an unsupported numeric variant instead of reusing the catalog's most common suffix", () => {
    const context = [
      entry("120001", "Shirt A", "Small", "Apparel"),
      entry("120002", "Shirt A", "Large", "Apparel"),
      entry("120101", "Shirt B", "Small", "Apparel"),
      entry("120102", "Shirt B", "Large", "Apparel"),
      entry("120201", "Shirt C", "Small", "Apparel"),
      entry("120202", "Shirt C", "Large", "Apparel"),
    ];

    // "01" means Small in this catalog. Handing it to Red would give two
    // variant labels the same suffix.
    expect(
      recommendSkuFromCatalog(context, {
        name: "Shirt D",
        productType: "Apparel",
        variant: "Red",
      }),
    ).toEqual({ outcome: "refused", reason: "unsupported_variant" });
    expect(
      recommended(
        recommendSkuFromCatalog(context, {
          name: "Shirt D",
          productType: "Apparel",
          variant: "Small",
        }),
      ),
    ).toMatchObject({
      candidate: { sku: "120301" },
      rule: { variantBasis: "exact_catalog_match", variantSuffix: "01" },
    });
  });

  it("does not allocate the same trailing sequence to an unsupported variant", () => {
    const context = [
      entry("TEA-001", "Tea A", "Small", "Tea"),
      entry("TEA-002", "Tea B", "Small", "Tea"),
      entry("TEA-003", "Tea C", "Small", "Tea"),
    ];

    expect(
      recommended(
        recommendSkuFromCatalog(context, {
          name: "Tea D",
          productType: "Tea",
          variant: "Small",
        }),
      ).candidate.sku,
    ).toBe("TEA-004");
    expect(
      recommendSkuFromCatalog(context, {
        name: "Tea D",
        productType: "Tea",
        variant: "Large",
      }),
    ).toEqual({ outcome: "refused", reason: "unsupported_variant" });
  });

  it("does not choose among multiple alphanumeric systems for a generic request", () => {
    const context = [
      entry("TEA-001", "Tea A", "Default", "Products"),
      entry("TEA-002", "Tea B", "Default", "Products"),
      entry("TEA-003", "Tea C", "Default", "Products"),
      entry("MUG-001", "Mug A", "Default", "Products"),
      entry("MUG-002", "Mug B", "Default", "Products"),
      entry("MUG-003", "Mug C", "Default", "Products"),
    ];

    expect(
      recommendSkuFromCatalog(context, {
        name: "New product",
        productType: "Products",
        variant: "Default",
      }),
    ).toEqual({ outcome: "refused", reason: "no_supported_pattern" });
  });

  it("refuses a trailing sequence shared by multiple variant labels", () => {
    const context = [
      entry("TEA-001", "Tea A", "Small", "Tea"),
      entry("TEA-002", "Tea B", "Large", "Tea"),
      entry("TEA-003", "Tea C", "Small", "Tea"),
    ];

    expect(
      recommendSkuFromCatalog(context, {
        name: "Tea D",
        productType: "Tea",
        variant: "Small",
      }),
    ).toEqual({ outcome: "refused", reason: "unsupported_variant" });
    expect(
      recommendSkuFromCatalog(context, {
        name: "Tea D",
        productType: "Tea",
        variant: "Large",
      }),
    ).toEqual({ outcome: "refused", reason: "unsupported_variant" });
  });

  it("does not invent a unit step for a non-unit family sequence", () => {
    const context = [
      entry("01001", "Tea A", "1 oz", "Tea"),
      entry("01002", "Tea A", "2 oz", "Tea"),
      entry("02001", "Tea B", "1 oz", "Tea"),
      entry("02002", "Tea B", "2 oz", "Tea"),
      entry("03001", "Tea C", "1 oz", "Tea"),
      entry("03002", "Tea C", "2 oz", "Tea"),
    ];

    const result = recommendSkuFromCatalog(context, {
      name: "Tea D",
      productType: "Tea",
      variant: "1 oz",
    });

    // The nested zero padding makes more than one suffix width plausible.
    // Refusing is safer than claiming the next family is 031.
    expect(result).toEqual({
      outcome: "refused",
      reason: "no_supported_pattern",
    });
  });

  it("refuses at numeric and trailing namespace exhaustion", () => {
    expect(
      recommendSkuFromCatalog(
        [
          entry("999801", "Item A", "1", "Items"),
          entry("999802", "Item A", "2", "Items"),
          entry("999901", "Item B", "1", "Items"),
          entry("999902", "Item B", "2", "Items"),
        ],
        { name: "Item C", productType: "Items", variant: "1" },
      ),
    ).toEqual({ outcome: "refused", reason: "namespace_exhausted" });
    expect(
      recommendSkuFromCatalog(
        [
          entry("P-997", "Part A", "Default", "Parts"),
          entry("P-998", "Part B", "Default", "Parts"),
          entry("P-999", "Part C", "Default", "Parts"),
        ],
        { name: "Part D", productType: "Parts", variant: "Default" },
      ),
    ).toEqual({ outcome: "refused", reason: "namespace_exhausted" });
  });

  it("terminates safely for numeric families beyond Number.MAX_SAFE_INTEGER", () => {
    const context = [
      entry("99999999999999999801", "Item A", "1", "Items"),
      entry("99999999999999999802", "Item A", "2", "Items"),
      entry("99999999999999999901", "Item B", "1", "Items"),
      entry("99999999999999999902", "Item B", "2", "Items"),
    ];

    expect(
      recommendSkuFromCatalog(context, {
        name: "Item C",
        productType: "Items",
        variant: "1",
      }).outcome,
    ).toBe("refused");
  });

  it("tokenizes non-Latin catalog names and categories", () => {
    const result = recommended(
      recommendSkuFromCatalog(
        [
          entry("CHA-001", "煎茶 一", "100g", "日本茶"),
          entry("CHA-002", "煎茶 二", "100g", "日本茶"),
          entry("CHA-003", "煎茶 三", "100g", "日本茶"),
          entry("MUG-001", "茶杯", "Default", "器具"),
          entry("MUG-002", "茶杯 二", "Default", "器具"),
          entry("MUG-003", "茶杯 三", "Default", "器具"),
        ],
        { name: "煎茶 四", productType: "日本茶", variant: "100g" },
      ),
    );

    expect(result.candidate.sku).toBe("CHA-004");
  });
});

describe("chooseCategoryScope", () => {
  it("scopes nothing when the catalog has at most one label", () => {
    expect(chooseCategoryScope(["Tea", "Tea", null], null)).toEqual({
      outcome: "unscoped",
      labels: [],
    });
  });

  it("refuses when several labels exist and no product type was supplied", () => {
    expect(chooseCategoryScope(["Tea", "Tea Gifts"], "")).toEqual({
      outcome: "ambiguous",
      labels: [],
    });
  });

  it("refuses a product type that matches none of the merchant's labels", () => {
    expect(chooseCategoryScope(["Tea", "Candles"], "Apparel")).toEqual({
      outcome: "ambiguous",
      labels: [],
    });
  });

  it("refuses tied labels, with no rows, even when one refines the other", () => {
    // Containment is not evidence of one family: "Tea" inside "Tea Gifts" has
    // the same shape and is two. With no rows to compare, a tie stays a
    // question for the merchant, and the decision names the labels it is
    // about so a caller that CAN fetch their rows knows which ones to ask for.
    expect(
      chooseCategoryScope(
        ["Gift", "Retail Loose Leaf Tea", "Loose Leaf"],
        "Loose Leaf",
      ),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Retail Loose Leaf Tea", "Loose Leaf"],
    });
    // The full label breaks the tie on the merchant's own wording.
    expect(
      chooseCategoryScope(
        ["Gift", "Retail Loose Leaf Tea", "Loose Leaf"],
        "Retail Loose Leaf Tea",
      ),
    ).toEqual({ outcome: "selected", labels: ["Retail Loose Leaf Tea"] });
  });

  it("refuses a tie that only an IEEE rounding error would break", () => {
    // Both winners match RR, QQ and PP/SS, so both score 1 + 1/2 + 1/6. Summed
    // as doubles the two totals differ by one ULP purely from the order the
    // tokens were visited, which would hand the "selected" arm a label the tie
    // rule says nobody won. Exact arithmetic is what makes the tie — and so
    // the refusal — reproducible.
    expect(
      chooseCategoryScope(
        [
          "Pp Qq Rr",
          "Rr Qq Ss",
          "Rr Cc",
          "Rr Dd",
          "Rr Ee",
          "Rr Ff",
          "Gg",
        ],
        "Pp Qq Rr Ss",
      ),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Pp Qq Rr", "Rr Qq Ss"],
    });
  });

  it("refuses an equal-sum tie built from different token rarities", () => {
    // The same rule with no shared tokens at all between the winners:
    // "Aa Bb" scores 1/2 + 1/12 and "Cc Dd" scores 1/3 + 1/4. Both are 7/12,
    // but the first is one ULP larger as a double. The filler labels exist only
    // to give Aa, Bb, Cc and Dd those document frequencies.
    const labels = [
      "Aa Bb",
      "Cc Dd",
      "Aa Z1",
      ...Array.from({ length: 11 }, (_, index) => `Bb Z${index + 2}`),
      "Cc Z13",
      "Cc Z14",
      "Dd Z15",
      "Dd Z16",
      "Dd Z17",
    ];

    expect(chooseCategoryScope(labels, "Aa Bb Cc Dd")).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Aa Bb", "Cc Dd"],
    });
  });

  it("returns every raw spelling of a winning label", () => {
    // S8 hands decision.labels to a literal IN filter, so a store that carries
    // both spellings of one category must get both back or half its rows fall
    // out of the scope that was just proven.
    expect(
      chooseCategoryScope(["Tea Gifts", "tea gifts", "Loose Leaf"], "Gifts"),
    ).toEqual({
      outcome: "selected",
      labels: ["Tea Gifts", "tea gifts"],
    });
  });

  it("refuses a tie carried by different rare tokens", () => {
    // LOOSE is in every label so it decides nothing; LEAF and TEA are the rare
    // tokens, and they point at two different families.
    expect(
      chooseCategoryScope(["Loose Leaf", "Loose Tea"], "Loose Leaf Tea"),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Loose Leaf", "Loose Tea"],
    });
  });

  it("merges tied labels the merchant's own rows show carry one family", () => {
    // The production case, at the level of the decision: two platforms word one
    // shelf differently, so the labels tie on tokens and the SKUs under them
    // are the same products. Both spellings come back, because a caller filters
    // rows by these strings literally and either spelling identifies the scope.
    expect(
      chooseCategoryScope(
        ["Accessories", "Retail Accessories", "Stationery"],
        "Accessories",
        [
          { category: "Accessories", sku: "acc-1" },
          { category: "Accessories", sku: "acc-2" },
          { category: "Retail Accessories", sku: "ACC-1" },
          { category: "Retail Accessories", sku: "ACC-2" },
          { category: "Retail Accessories", sku: "ACC-3" },
          { category: "Stationery", sku: "STN-1" },
        ],
      ),
    ).toEqual({
      outcome: "selected",
      labels: ["Accessories", "Retail Accessories"],
    });
  });

  it("keeps refusing when the tied labels carry different products", () => {
    // Same rule, rows that disprove one family: nothing is under both labels,
    // which is what two genuinely different families look like.
    expect(
      chooseCategoryScope(["Loose Leaf", "Loose Tea"], "Loose Leaf Tea", [
        { category: "Loose Leaf", sku: "LL-1" },
        { category: "Loose Leaf", sku: "LL-2" },
        { category: "Loose Tea", sku: "LT-1" },
        { category: "Loose Tea", sku: "LT-2" },
      ]),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Loose Leaf", "Loose Tea"],
    });
  });

  it("refuses an overlap that is exactly half of the smaller label", () => {
    // The bound is a STRICT majority of the smaller label's products, so this
    // is the first case on the refusing side of it: four products under the
    // smaller label, two of them shared. Half the shelf sitting under another
    // label is as consistent with two families that share a few items as it is
    // with one family, and the rule fails closed on that.
    const rows = [
      { category: "Loose Leaf", sku: "S-1" },
      { category: "Loose Leaf", sku: "S-2" },
      { category: "Loose Leaf", sku: "S-3" },
      { category: "Loose Leaf", sku: "S-4" },
      { category: "Loose Tea", sku: "S-1" },
      { category: "Loose Tea", sku: "S-2" },
      { category: "Loose Tea", sku: "T-3" },
      { category: "Loose Tea", sku: "T-4" },
      { category: "Loose Tea", sku: "T-5" },
    ];

    expect(
      chooseCategoryScope(["Loose Leaf", "Loose Tea"], "Loose Leaf Tea", rows),
    ).toMatchObject({ outcome: "ambiguous" });
    // One more shared product carries the smaller label's majority, and the
    // same rule now merges. The threshold is read off the merchant's rows, not
    // off a count someone chose.
    expect(
      chooseCategoryScope(["Loose Leaf", "Loose Tea"], "Loose Leaf Tea", [
        ...rows,
        { category: "Loose Tea", sku: "S-3" },
      ]),
    ).toEqual({ outcome: "selected", labels: ["Loose Leaf", "Loose Tea"] });
  });

  it("refuses when the only evidence is a single shared product (PR review P1)", () => {
    // A majority of a one-row label is that one row, and one row is exactly
    // the slip the identity test exists to resist: one miscategorized product
    // must not merge two genuinely different families. Two distinct shared
    // products is the floor; below it the merchant is asked.
    expect(
      chooseCategoryScope(["Tea", "Tea Gifts"], "Tea", [
        { category: "Tea", sku: "T-1" },
        { category: "Tea", sku: "T-2" },
        { category: "Tea", sku: "T-3" },
        // The single Tea Gifts row carries a SKU also filed under Tea — a
        // 1-of-1 "majority" that used to merge the scopes.
        { category: "Tea Gifts", sku: "T-1" },
      ]),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Tea", "Tea Gifts"],
    });
  });

  it("still merges a two-row label whose two products are both shared", () => {
    // The floor is two DISTINCT shared products, not a bigger label: a two-row
    // label fully contained in the other spelling is the smallest evidence two
    // independent filings can produce, and it is enough.
    expect(
      chooseCategoryScope(["Tea", "Tea Gifts"], "Tea", [
        { category: "Tea", sku: "T-1" },
        { category: "Tea", sku: "T-2" },
        { category: "Tea", sku: "T-3" },
        { category: "Tea Gifts", sku: "T-1" },
        { category: "Tea Gifts", sku: "T-2" },
      ]),
    ).toEqual({
      outcome: "selected",
      labels: ["Tea", "Tea Gifts"],
    });
  });

  it("refuses when a third tied label shares nothing with the other two", () => {
    // Merging only the pair that agrees would leave the merged scope tied
    // against the leftover label, which is the same unanswered question with
    // fewer labels in it. Every tied label has to be reachable, or none merge.
    expect(
      chooseCategoryScope(
        ["Zone Aa", "Zone Bb", "Zone Cc"],
        "Zone Aa Bb Cc",
        [
          { category: "Zone Aa", sku: "Z-1" },
          { category: "Zone Aa", sku: "Z-2" },
          { category: "Zone Bb", sku: "Z-1" },
          { category: "Zone Bb", sku: "Z-2" },
          { category: "Zone Cc", sku: "Z-9" },
        ],
      ),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Zone Aa", "Zone Bb", "Zone Cc"],
    });
  });
});

describe("a product type in the singular the store spells plural", () => {
  /** The production shape: three labels the merchant filed one shelf under,
   * and rows that make two of them one family and leave the third alone. */
  function snackRows() {
    return [
      { category: "Snacks", sku: "SNK-1" },
      { category: "Snacks", sku: "SNK-2" },
      { category: "Snacks", sku: "SNK-3" },
      { category: "Retail Snacks", sku: "SNK-1" },
      { category: "Retail Snacks", sku: "SNK-2" },
      { category: "Retail Snacks", sku: "SNK-3" },
      { category: "Retail Snacks", sku: "SNK-4" },
      { category: "Service Snacks", sku: "SVC-1" },
      { category: "Service Snacks", sku: "SVC-2" },
    ];
  }

  it("folds a word and its own plural, in either direction", () => {
    // Sidekick writes the product type from the merchant's sentence, so it
    // passes the singular the merchant said. The store spells its labels
    // plural. One letter must not be a dead end.
    expect(chooseCategoryScope(["Snacks", "Candles"], "Snack")).toEqual({
      outcome: "selected",
      labels: ["Snacks"],
    });
    expect(chooseCategoryScope(["Dresses", "Candles"], "Dress")).toEqual({
      outcome: "selected",
      labels: ["Dresses"],
    });
    expect(chooseCategoryScope(["Boxes", "Candles"], "Box")).toEqual({
      outcome: "selected",
      labels: ["Boxes"],
    });
    // The other direction too: a plural request against a singular label.
    expect(chooseCategoryScope(["Top", "Candles"], "Tops")).toEqual({
      outcome: "selected",
      labels: ["Top"],
    });
  });

  it("relates a word only to its own plural, never to a similar word", () => {
    // A stemmer trims until different words look alike, and it would merge
    // labels that are genuinely distinct. This rule adds one suffix, so a
    // truncation and an unrelated neighbour both stay unmatched.
    expect(chooseCategoryScope(["Snacks", "Candles"], "Snac")).toEqual({
      outcome: "ambiguous",
      labels: [],
    });
    expect(chooseCategoryScope(["Serviette", "Candles"], "Service")).toEqual({
      outcome: "ambiguous",
      labels: [],
    });
    expect(chooseCategoryScope(["Serviettes", "Candles"], "Service")).toEqual({
      outcome: "ambiguous",
      labels: [],
    });
  });

  it("names the tied labels instead of refusing with none", () => {
    // The defect, exactly as it happened: "a new snack product" reached the
    // engine as "Snack", matched none of the three plural labels, and refused
    // as ambiguous_scope with nothing the merchant could act on. The fold makes
    // it the tie it always was, and the rows keep the third label out of the
    // family, so the refusal stands and NAMES all three.
    expect(
      chooseCategoryScope(
        ["Snacks", "Retail Snacks", "Service Snacks"],
        "Snack",
        snackRows(),
      ),
    ).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Snacks", "Retail Snacks", "Service Snacks"],
    });
  });

  it("resolves the tie the fold created when the rows prove one family", () => {
    // Same request, same rows, without the isolated third label. The fold
    // creates the tie; only the merchant's rows resolve it.
    expect(
      chooseCategoryScope(["Snacks", "Retail Snacks"], "Snack", snackRows()),
    ).toEqual({
      outcome: "selected",
      labels: ["Snacks", "Retail Snacks"],
    });
  });

  it("prefers the exact spelling over its plural sibling", () => {
    // A store with separate "Gift" and "Gifts" shelves: the fold makes both
    // reachable from a "Gift" request, but the merchant named the first one.
    // Their SKUs differ, so the data rule cannot merge them; without the
    // exact-match tier this refused with tied labels (PR 109 review).
    const rows = [
      { category: "Gift", sku: "GFT-1" },
      { category: "Gifts", sku: "GFT-9" },
    ];
    expect(chooseCategoryScope(["Gift", "Gifts"], "Gift", rows)).toEqual({
      outcome: "selected",
      labels: ["Gift"],
    });
    // The other spelling names the other shelf.
    expect(chooseCategoryScope(["Gift", "Gifts"], "Gifts", rows)).toEqual({
      outcome: "selected",
      labels: ["Gifts"],
    });
  });

  it("carries the fold through a whole recommendation", () => {
    // "Tea Gift" against labels "Tea" and "Tea Gifts": TEA is in both and
    // separates nothing, GIFT folds to the GIFTS only one label carries, and
    // that label wins. Same answer the full plural label already gave.
    expect(
      recommended(
        recommendSkuFromCatalog(sharedTokenCatalog(), {
          name: "Taiwanese Tea Assortment",
          productType: "Tea Gift",
          variant: "Default",
        }),
      ).candidate.sku,
    ).toBe("108401");
  });

  it("leaves exact matches and token rarity exactly as they were", () => {
    // The escape hatch from a tie is still naming the whole label, and the
    // fold cannot change what an exact match scores.
    expect(
      chooseCategoryScope(["Snacks", "Retail Snacks"], "Retail Snacks"),
    ).toEqual({ outcome: "selected", labels: ["Retail Snacks"] });
    expect(
      chooseCategoryScope(["Tea Gifts", "tea gifts", "Loose Leaf"], "Gifts"),
    ).toEqual({ outcome: "selected", labels: ["Tea Gifts", "tea gifts"] });
    // A token every label carries separates nothing, and folding it to the
    // singular does not make it evidence: both labels still score the same.
    expect(chooseCategoryScope(["Tea", "Tea Gifts"], "Teas")).toEqual({
      outcome: "ambiguous",
      labels: [],
      tiedLabels: ["Tea", "Tea Gifts"],
    });
  });
});

describe("catalogRefusalMessage", () => {
  it("names the tied labels and keeps one wording per reason", () => {
    const message = catalogRefusalMessage({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Accessories", "Retail Accessories"],
    });

    expect(message).toContain(CATALOG_REFUSAL_MESSAGES.tied_scope_labels);
    expect(message).toContain(
      "Tied categories: Accessories, Retail Accessories.",
    );
    // The merchant's own words, and only those: the engine has no vocabulary
    // of its own to describe a category with.
    expect(CATALOG_REFUSAL_MESSAGES.tied_scope_labels).not.toContain(
      "Accessories",
    );
  });

  it("bounds the list at a label boundary and states the true count", () => {
    // Labels are merchant data, so their length is not ours to assume, and this
    // warning shares a hard token limit with the rest of the response. A label
    // cut in half is one the merchant cannot retype, so the list stops whole.
    const tied = Array.from({ length: 12 }, (_, index) =>
      `Zone ${String(index).padStart(2, "0")} ${"x".repeat(20)}`,
    );

    const message = catalogRefusalMessage({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: tied,
    });

    expect(message).toContain("Tied categories (5 of 12):");
    expect(message).toContain(tied[4]);
    expect(message).not.toContain(tied[5]);
  });

  it("never shows a truncated label; an all-oversized list reports the count instead (PR review P2)", () => {
    // A cut label reads like a category but is not one the merchant can
    // retype, and the recovery instruction depends on retyping it exactly.
    const oversized = `Gargantuan ${"x".repeat(400)}`;
    const message = catalogRefusalMessage({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: [oversized, `Also huge ${"y".repeat(400)}`],
    });
    expect(message).not.toContain("xxxx");
    expect(message).toContain("2 of the store's categories matched equally");
  });

  it("skips an oversized label but still lists the shorter ones after it", () => {
    const oversized = `Gargantuan ${"x".repeat(400)}`;
    const message = catalogRefusalMessage({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: [oversized, "Tea", "Tea Gifts"],
    });
    expect(message).toContain("Tied categories (2 of 3): Tea, Tea Gifts.");
    expect(message).not.toContain("xxxx");
  });

  it("leaves a refusal with no labels exactly as its reason words it", () => {
    expect(
      catalogRefusalMessage({ outcome: "refused", reason: "ambiguous_scope" }),
    ).toBe(CATALOG_REFUSAL_MESSAGES.ambiguous_scope);
    expect(
      catalogRefusalMessage({
        outcome: "refused",
        reason: "no_supported_pattern",
      }),
    ).toBe(CATALOG_REFUSAL_MESSAGES.no_supported_pattern);
  });
});

describe("labels the two platforms word differently", () => {
  /** The shape that produced the defect, at the sizes it produced it at: one
   * shelf, carried by both platforms, filed under labels that tie on tokens.
   * `shared` products are in both sources, `squareOnly` in one, which is what
   * every real synced catalog looks like. */
  function dualSourceCatalog(): SkuContextEntry[] {
    const shared: Array<[string, string, string]> = [
      ["300101", "Cast Iron Kettle", "Small"],
      ["300102", "Cast Iron Kettle", "Large"],
      ["300201", "Bamboo Whisk", "Small"],
      ["300202", "Bamboo Whisk", "Large"],
    ];
    const squareOnly: Array<[string, string, string]> = [
      ["300301", "Stoneware Bowl", "Small"],
      ["300302", "Stoneware Bowl", "Large"],
    ];
    return [
      ...shared.map(([sku, name, variant]) => ({
        sku,
        name,
        variant,
        category: "Accessories",
        channel: "shopify" as const,
      })),
      ...[...shared, ...squareOnly].map(([sku, name, variant]) => ({
        sku,
        name,
        variant,
        category: "Retail Accessories",
        channel: "square" as const,
      })),
      entry("905801", "Greeting Card", "1 pack", "Stationery"),
    ];
  }

  it("recommends across a tie the merchant's own rows resolve", () => {
    const context = dualSourceCatalog();

    // "Accessories" fits the Shopify label and the Square one identically, and
    // pre-fix that tie was the end of it: every request from a dual-platform
    // shop whose two labels word one shelf differently refused. The rows say
    // what the labels cannot, because the same SKUs sit under both.
    const result = recommended(
      recommendSkuFromCatalog(context, {
        name: "Copper Tray",
        productType: "Accessories",
        variant: "Small",
      }),
    );

    expect(result.candidate.sku).toBe("300401");
    expect(result.rule).toMatchObject({
      format: "numeric_family",
      // Every family of the merged scope anchors the progression, including
      // 3003, which only the Square label carries: the merge is what keeps the
      // rows whose category the source disagreement nulled.
      anchorFamilies: ["3001", "3002", "3003"],
      variantSuffix: "01",
      variantBasis: "exact_catalog_match",
    });
    // The unrelated third label is still outside the scope: a resolved tie
    // widens the scope to the labels that tied, not to the whole catalog.
    expect(JSON.stringify(result)).not.toContain("9058");
  });

  it("resolves the same tie for a catalog with no numeric families", () => {
    // Nothing in the rule is about codes or categories of a particular shape.
    // Same tie, a different SKU system and a vocabulary from another trade.
    const shared: Array<[string, string]> = [
      ["SHIRT-001", "Oxford Shirt"],
      ["SHIRT-002", "Poplin Shirt"],
      ["SHIRT-003", "Linen Shirt"],
    ];
    const context: SkuContextEntry[] = [
      ...shared.map(([sku, name]) => ({
        sku,
        name,
        variant: "Medium",
        category: "Apparel",
        channel: "shopify" as const,
      })),
      ...[...shared, ["SHIRT-004", "Chambray Shirt"] as [string, string]].map(
        ([sku, name]) => ({
          sku,
          name,
          variant: "Medium",
          category: "Retail Apparel",
          channel: "square" as const,
        }),
      ),
    ];

    const result = recommended(
      recommendSkuFromCatalog(context, {
        name: "Denim Shirt",
        productType: "Apparel",
        variant: "Medium",
      }),
    );

    expect(result.candidate.sku).toBe("SHIRT-005");
    expect(result.rule).toMatchObject({
      format: "trailing_sequence",
      sequencePrefix: "SHIRT-",
      // Four rows, not three: the Square-only row is in the merged scope too.
      supportingRows: 4,
    });
  });

  it("keeps refusing when nothing matched a label at all", () => {
    // The other half of what ambiguous_scope used to cover. A product type that
    // matches NO label is not a tie, has no labels to name, and keeps the
    // wording it always had.
    const refusal = recommendSkuFromCatalog(dualSourceCatalog(), {
      name: "Copper Tray",
      productType: "Homeware",
      variant: "Small",
    });

    expect(refusal).toEqual({ outcome: "refused", reason: "ambiguous_scope" });
    if (refusal.outcome !== "refused") return;
    expect(catalogRefusalMessage(refusal)).toBe(
      CATALOG_REFUSAL_MESSAGES.ambiguous_scope,
    );
  });
});

describe("bounded rule and prose (to-do.md \u00a78)", () => {
  it("reports the first families and the true count for a long progression", () => {
    // A 40-family progression used to put 40 six-digit codes in the rule array
    // AND list all 40 again in the prose, inside a response with a hard token
    // limit. The count is still exact; only the enumeration is bounded.
    const rows: SkuContextEntry[] = [];
    for (let index = 0; index < 40; index += 1) {
      const family = String(2000 + index);
      rows.push(entry(`${family}01`, `Blend ${index}`, "1 oz", "Tea"));
      rows.push(entry(`${family}02`, `Blend ${index}`, "2 oz", "Tea"));
    }

    const result = recommendSkuFromCatalog(rows, {
      name: "Blend 7",
      productType: "Tea",
      variant: "1 oz",
    });

    expect(result.outcome).toBe("recommended");
    if (result.outcome !== "recommended") return;
    expect(result.rule.anchorFamilies).toHaveLength(8);
    expect(result.rule.familySupport).toBe(40);
    expect(result.candidate.convention).toContain("(40 families)");
    expect([...result.candidate.convention].length).toBeLessThanOrEqual(320);
  });
});

describe("a caller-supplied category scope", () => {
  // The read model decides the scope over the shop's WHOLE label space and then
  // fetches only the winning categories, so the rows the engine sees no longer
  // carry the labels the decision was made against. The decision therefore
  // travels with the rows: re-deriving one from a narrowed — or truncated —
  // view of the label space is deciding from evidence the caller already knows
  // is incomplete.
  const wholeCatalog: SkuContextEntry[] = [
    entry("108001", "Jaipuri Assam Black", "1 oz", "Loose Leaf"),
    entry("108002", "Jaipuri Assam Black", "2 oz", "Loose Leaf"),
    entry("108101", "SML Mtn Black", "1 oz", "Loose Leaf"),
    entry("108102", "SML Mtn Black", "2 oz", "Loose Leaf"),
    entry("108201", "Assam Sampler", "1 oz", "Retail Leaf Tea"),
    entry("108202", "Assam Sampler", "2 oz", "Retail Leaf Tea"),
    entry("905801", "Greeting Card", "1 pack", "Stationery"),
    entry("905802", "Greeting Card", "2 pack", "Stationery"),
  ];
  const request = {
    name: "Taiwanese black tea",
    productType: "Leaf",
    variant: "1 oz",
  };

  it("refuses this request when it has to derive the scope itself", () => {
    // LEAF is carried by two of the three labels and decides nothing between
    // them, so they tie; their rows carry different products, so nothing else
    // decides either and neither label is proven. Control for the case below.
    expect(recommendSkuFromCatalog(wholeCatalog, request)).toEqual({
      outcome: "refused",
      reason: "tied_scope_labels",
      tiedLabels: ["Loose Leaf", "Retail Leaf Tea"],
    });
  });

  it("scopes to the supplied labels instead of re-deriving a decision", () => {
    const result = recommended(
      recommendSkuFromCatalog(wholeCatalog, request, {
        outcome: "selected",
        labels: ["Loose Leaf"],
      }),
    );

    // 1080 and 1081 are the Loose Leaf families. 1082 is outside the supplied
    // scope, so it anchors nothing — but it is still OCCUPIED, and the engine
    // sees the whole catalog for that purpose, so the candidate skips past it.
    expect(result.rule.anchorFamilies).toEqual(["1080", "1081"]);
    expect(result.candidate.sku).toBe("108301");
  });

  it("refuses when the supplied decision is ambiguous, whatever the rows say", () => {
    // The truncated-label-space case: the caller could not see every label, so
    // no scope derived from what it did see is trustworthy.
    expect(
      recommendSkuFromCatalog(
        wholeCatalog,
        { name: "SML Mtn Black", productType: "Loose Leaf", variant: "1 oz" },
        { outcome: "ambiguous", labels: [] },
      ),
    ).toEqual({ outcome: "refused", reason: "ambiguous_scope" });
  });
});
