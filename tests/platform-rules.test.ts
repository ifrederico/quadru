import { describe, expect, it } from "vitest";

import {
  describeCondition,
  MAX_RULE_CONDITIONS,
  parseRuleConditions,
  parseRulePlatform,
  ruleCoversProduct,
  ruleCoversVariant,
  ruleHasVariantConditions,
  type RuleCondition,
} from "../app/lib/rules";

describe("parseRuleConditions", () => {
  it("normalizes and trims a valid array of conditions", () => {
    const result = parseRuleConditions([
      { field: "sku", operator: "is", value: "  ABC-1  " },
      { field: "title", operator: "contains", value: "Winter " },
      { field: "variant_title", operator: "is", value: " Large " },
    ]);
    expect(result).toEqual([
      { field: "sku", operator: "is", value: "ABC-1" },
      { field: "title", operator: "contains", value: "Winter" },
      { field: "variant_title", operator: "is", value: "Large" },
    ]);
  });

  it("rejects non-array input", () => {
    expect(parseRuleConditions(null)).toBeNull();
    expect(parseRuleConditions(undefined)).toBeNull();
    expect(parseRuleConditions("not an array")).toBeNull();
    expect(parseRuleConditions({ field: "sku", operator: "is", value: "x" })).toBeNull();
  });

  it("rejects an empty array", () => {
    expect(parseRuleConditions([])).toBeNull();
  });

  it("rejects an invalid field", () => {
    expect(
      parseRuleConditions([{ field: "price", operator: "is", value: "x" }]),
    ).toBeNull();
  });

  it("rejects an invalid operator", () => {
    expect(
      parseRuleConditions([{ field: "sku", operator: "ends_with", value: "x" }]),
    ).toBeNull();
  });

  it("rejects an empty or whitespace-only value", () => {
    expect(
      parseRuleConditions([{ field: "sku", operator: "is", value: "" }]),
    ).toBeNull();
    expect(
      parseRuleConditions([{ field: "sku", operator: "is", value: "   " }]),
    ).toBeNull();
  });

  it("rejects a value over 255 characters", () => {
    expect(
      parseRuleConditions([
        { field: "sku", operator: "is", value: "x".repeat(256) },
      ]),
    ).toBeNull();
    expect(
      parseRuleConditions([
        { field: "sku", operator: "is", value: "x".repeat(255) },
      ]),
    ).not.toBeNull();
  });

  it("rejects more than MAX_RULE_CONDITIONS entries", () => {
    const tooMany = Array.from({ length: MAX_RULE_CONDITIONS + 1 }, () => ({
      field: "sku",
      operator: "is",
      value: "x",
    }));
    expect(parseRuleConditions(tooMany)).toBeNull();

    const atLimit = Array.from({ length: MAX_RULE_CONDITIONS }, () => ({
      field: "sku",
      operator: "is",
      value: "x",
    }));
    expect(parseRuleConditions(atLimit)).not.toBeNull();
  });
});

describe("parseRulePlatform", () => {
  it("accepts SHOPIFY and SQUARE", () => {
    expect(parseRulePlatform("SHOPIFY")).toBe("SHOPIFY");
    expect(parseRulePlatform("SQUARE")).toBe("SQUARE");
  });

  it("rejects anything else", () => {
    expect(parseRulePlatform("shopify")).toBeNull();
    expect(parseRulePlatform("BOTH")).toBeNull();
    expect(parseRulePlatform(null)).toBeNull();
    expect(parseRulePlatform(undefined)).toBeNull();
    expect(parseRulePlatform(1)).toBeNull();
  });
});

describe("describeCondition", () => {
  it("produces the expected human labels", () => {
    expect(describeCondition({ field: "sku", operator: "is", value: "ABC-1" })).toBe(
      "SKU is ABC-1",
    );
    expect(
      describeCondition({ field: "title", operator: "starts_with", value: "Winter" }),
    ).toBe("Title starts with Winter");
    expect(
      describeCondition({ field: "sku", operator: "contains", value: "CAFE" }),
    ).toBe("SKU contains CAFE");
    expect(
      describeCondition({
        field: "variant_title",
        operator: "is",
        value: "1 oz",
      }),
    ).toBe("Variant is 1 oz");
  });
});

describe("variant rule scope", () => {
  const conditions: RuleCondition[] = [
    { field: "title", operator: "contains", value: "Tea" },
    { field: "variant_title", operator: "is", value: "1 oz" },
  ];

  it("infers variant scope from SKU or Variant conditions", () => {
    expect(ruleHasVariantConditions(conditions)).toBe(true);
    expect(
      ruleHasVariantConditions([
        { field: "title", operator: "contains", value: "Tea" },
      ]),
    ).toBe(false);
  });

  it("requires product and variant conditions on the same variant", () => {
    expect(
      ruleCoversVariant(conditions, "Winter Tea", {
        sku: "TEA-1",
        title: "1 OZ",
      }),
    ).toBe(true);
    expect(
      ruleCoversVariant(conditions, "Winter Coffee", {
        sku: "TEA-1",
        title: "1 oz",
      }),
    ).toBe(false);
  });

  it("covers a product when one of its variants matches", () => {
    expect(
      ruleCoversProduct(conditions, {
        title: "Winter Tea",
        skus: ["TEA-1", "TEA-2"],
        variants: [
          { sku: "TEA-1", title: "1 oz" },
          { sku: "TEA-2", title: "2 oz" },
        ],
      }),
    ).toBe(true);
    expect(
      ruleCoversProduct(conditions, {
        title: "Winter Tea",
        skus: ["TEA-2"],
        variants: [{ sku: "TEA-2", title: "2 oz" }],
      }),
    ).toBe(false);
  });

  it("does not satisfy two SKU conditions on different variants", () => {
    expect(
      ruleCoversProduct(
        [
          { field: "sku", operator: "is", value: "TEA-1" },
          { field: "sku", operator: "is", value: "TEA-2" },
        ],
        {
          title: "Winter Tea",
          skus: ["TEA-1", "TEA-2"],
          variants: [
            { sku: "TEA-1", title: "1 oz" },
            { sku: "TEA-2", title: "2 oz" },
          ],
        },
      ),
    ).toBe(false);
  });
});

describe("ruleCoversProduct", () => {
  const skuIs = (value: string): RuleCondition => ({
    field: "sku",
    operator: "is",
    value,
  });
  const skuStartsWith = (value: string): RuleCondition => ({
    field: "sku",
    operator: "starts_with",
    value,
  });
  const skuContains = (value: string): RuleCondition => ({
    field: "sku",
    operator: "contains",
    value,
  });
  const titleContains = (value: string): RuleCondition => ({
    field: "title",
    operator: "contains",
    value,
  });

  it("returns false for an empty conditions array", () => {
    expect(ruleCoversProduct([], { skus: ["ABC-1"], title: "Widget" })).toBe(false);
  });

  it("matches SKU 'is' case-insensitively and trimmed on both sides", () => {
    expect(
      ruleCoversProduct([skuIs(" abc-1 ")], { skus: ["  ABC-1  "], title: "Widget" }),
    ).toBe(true);
    expect(
      ruleCoversProduct([skuIs("abc-1")], { skus: ["ABC-2"], title: "Widget" }),
    ).toBe(false);
  });

  it("matches SKU 'starts_with' as a prefix", () => {
    expect(
      ruleCoversProduct([skuStartsWith("abc")], { skus: ["ABC-123"], title: "Widget" }),
    ).toBe(true);
    expect(
      ruleCoversProduct([skuStartsWith("xyz")], { skus: ["ABC-123"], title: "Widget" }),
    ).toBe(false);
  });

  it("matches SKU 'contains' as a substring", () => {
    expect(
      ruleCoversProduct([skuContains("caf")], { skus: ["DECAF-1"], title: "Widget" }),
    ).toBe(true);
    expect(
      ruleCoversProduct([skuContains("tea")], { skus: ["DECAF-1"], title: "Widget" }),
    ).toBe(false);
  });

  it("matches title 'contains' case-insensitively", () => {
    expect(
      ruleCoversProduct([titleContains("winter")], {
        skus: [],
        title: "Winter Jacket",
      }),
    ).toBe(true);
    expect(
      ruleCoversProduct([titleContains("summer")], {
        skus: [],
        title: "Winter Jacket",
      }),
    ).toBe(false);
  });

  it("requires ALL conditions to be satisfied (AND semantics)", () => {
    const conditions = [skuStartsWith("ABC"), titleContains("gift")];
    expect(
      ruleCoversProduct(conditions, { skus: ["ABC-1"], title: "Gift Set" }),
    ).toBe(true);
    expect(
      ruleCoversProduct(conditions, { skus: ["ABC-1"], title: "Plain Set" }),
    ).toBe(false);
    expect(
      ruleCoversProduct(conditions, { skus: ["XYZ-1"], title: "Gift Set" }),
    ).toBe(false);
  });

  it("satisfies a SKU condition when ANY of the product's SKUs matches", () => {
    expect(
      ruleCoversProduct([skuIs("SKU-2")], {
        skus: ["SKU-1", "SKU-2", "SKU-3"],
        title: "Widget",
      }),
    ).toBe(true);
    expect(
      ruleCoversProduct([skuIs("SKU-9")], {
        skus: ["SKU-1", "SKU-2", "SKU-3"],
        title: "Widget",
      }),
    ).toBe(false);
  });
});
