import { describe, expect, it } from "vitest";

import {
  EVIDENCE_TOKEN_BUDGET,
  buildSkuEvidence,
} from "../app/lib/sku-evidence";
import type { SkuContextEntry } from "../app/lib/sku-suggest";
import { estimateTokens } from "../app/lib/token-budget";

const store: SkuContextEntry[] = [
  { sku: "41011", name: "Matte Finish", variant: "Small", category: "Paint" },
  { sku: "41012", name: "Matte Finish", variant: "Large", category: "Paint" },
  { sku: "41021", name: "Gloss Finish", variant: "Small", category: "Paint" },
  { sku: "81011", name: "Claw Hammer", variant: "Small", category: "Tools" },
  { sku: "81012", name: "Claw Hammer", variant: "Large", category: "Tools" },
  { sku: "81021", name: "Pry Bar", variant: "Small", category: "Tools" },
  { sku: "82011", name: "Finish Nailer", variant: null, category: "Tools" },
];

describe("buildSkuEvidence", () => {
  it("collects the requested category's rows and prefix stats", () => {
    const evidence = buildSkuEvidence(store, "Satin Finish", "Paint");
    expect(evidence.total_skus).toBe(7);
    expect(evidence.category_examples).toEqual([
      "41011 — Matte Finish — Small — Paint",
      "41012 — Matte Finish — Large — Paint",
      "41021 — Gloss Finish — Small — Paint",
    ]);
    expect(evidence.category_prefix).toEqual({
      token: "4",
      matching: 3,
      total: 3,
    });
    expect(evidence.category_highest_code).toBe("41021");
  });

  it("finds similar names outside the category", () => {
    const evidence = buildSkuEvidence(store, "Satin Finish", "Paint");
    // "Finish Nailer" shares a name word but lives in Tools.
    expect(evidence.similar_name_examples).toContain(
      "82011 — Finish Nailer — Tools",
    );
  });

  it("adds nearby numeric families around relevant product-name matches", () => {
    const evidence = buildSkuEvidence(
      [
        {
          sku: "905801",
          name: "Year of the Horse Greeting Card",
          category: "Stationery",
        },
        { sku: "108101", name: "SML Mtn Black", variant: "1 oz" },
        { sku: "108001", name: "Jaipuri Assam Black", variant: "1 oz" },
        { sku: "107904", name: "Jade Rouge", variant: "4 oz" },
        { sku: "107902", name: "Jade Rouge", variant: "2 oz" },
        { sku: "107901", name: "Jade Rouge", variant: "1 oz" },
      ],
      "Taiwanese black tea",
    );

    expect(evidence.similar_name_examples).toEqual(
      expect.arrayContaining([
        expect.stringContaining("108001"),
        expect.stringContaining("108101"),
      ]),
    );
    expect(evidence.neighboring_code_examples).toEqual(
      expect.arrayContaining([
        expect.stringContaining("107901"),
        expect.stringContaining("107902"),
        expect.stringContaining("107904"),
      ]),
    );
    expect(evidence.neighboring_code_examples.join(" ")).not.toContain(
      "905801",
    );
  });

  it("uses first segments for separator-style SKUs", () => {
    const lettered: SkuContextEntry[] = [
      { sku: "TEA-SS0-01", name: "Spring Oolong", category: "Drinks" },
      { sku: "TEA-GR1-01", name: "Green One", category: "Drinks" },
      { sku: "MUG-CL2-01", name: "Classic Mug", category: "Wares" },
    ];
    const evidence = buildSkuEvidence(lettered, "Summer Oolong", "Drinks");
    expect(evidence.category_prefix).toEqual({
      token: "TEA",
      matching: 2,
      total: 2,
    });
    expect(evidence.category_highest_code).toBeUndefined();
  });

  it("handles no category and blank data", () => {
    const evidence = buildSkuEvidence(store, "Anything");
    expect(evidence.category_examples).toEqual([]);
    expect(evidence.category_prefix).toBeUndefined();
    expect(evidence.other_examples.length).toBeGreaterThan(0);
  });

  it("dedupes SKUs and skips blanks", () => {
    const evidence = buildSkuEvidence(
      [{ sku: "A-1" }, { sku: "a-1" }, { sku: "" }, { sku: null }],
      "X",
    );
    expect(evidence.total_skus).toBe(1);
  });

  it("bounds valid long catalog text below the evidence budget", () => {
    const longText = Array.from(
      { length: 40 },
      (_, index) => `catalogword${index}`,
    ).join(" ");
    const rows = Array.from({ length: 60 }, (_, index) => ({
      sku: `SKU-${String(index).padStart(3, "0")}-${longText}`,
      name: `${longText} ${index}`,
      variant: longText,
      category: "Long Catalog",
    }));

    const evidence = buildSkuEvidence(
      rows,
      "catalogword1",
      "Long Catalog",
    );

    expect(estimateTokens(JSON.stringify(evidence))).toBeLessThanOrEqual(
      EVIDENCE_TOKEN_BUDGET,
    );
    expect(evidence.truncated).toBe(true);
  });

  it("bounds a CJK catalog by tokens, where a byte budget would not", () => {
    // Three bytes but three tokens per character: the old byte budget let a
    // CJK catalog through at roughly a third of the token cost it really has.
    const longText = "\u8336\u8449\u5c0f\u7f50\u88dd".repeat(40);
    const rows = Array.from({ length: 60 }, (_, index) => ({
      sku: `${String(index).padStart(6, "0")}`,
      name: `${longText}${index}`,
      variant: longText,
      category: "\u8336\u8449",
    }));

    const evidence = buildSkuEvidence(rows, longText, "\u8336\u8449");

    expect(estimateTokens(JSON.stringify(evidence))).toBeLessThanOrEqual(
      EVIDENCE_TOKEN_BUDGET,
    );
    expect(evidence.truncated).toBe(true);
  });

  it("never cuts an emoji product name into a lone surrogate", () => {
    // The name straddles RENDERED_FIELD_LIMIT (160 code points) exactly on an
    // astral character, so a UTF-16 slice would keep half of it. A lone
    // surrogate is not encodable as UTF-8 and round-trips to U+FFFD, so the
    // round trip below fails loudly rather than shipping a broken character.
    const name = `${"a".repeat(158)}\u{1f375}\u{1f375}\u{1f375}`;
    const evidence = buildSkuEvidence(
      [{ sku: "108201", name, variant: "1 oz", category: "Tea" }],
      "tea",
      "Tea",
    );

    const rendered = evidence.category_examples.join("\n");
    expect(rendered).toContain("\u2026");
    expect(Buffer.from(rendered, "utf8").toString("utf8")).toBe(rendered);
    expect(rendered).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});
