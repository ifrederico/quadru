import { encode as encodeCl100k } from "gpt-tokenizer/encoding/cl100k_base";
import { encode as encodeO200k } from "gpt-tokenizer/encoding/o200k_base";
import { describe, expect, it } from "vitest";

import { buildSkuEvidence } from "../app/lib/sku-evidence";
import {
  countCodePoints,
  estimateTokens,
  truncateByCodePoints,
} from "../app/lib/token-budget";
import {
  largeAsciiCatalog,
  largeCjkCatalog,
  largeEmojiCatalog,
  largeHighEntropyCatalog,
  type SidekickEntryRow,
} from "./helpers/sidekick-fixtures";

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * A recommendation response of the shape the read model returns, built from the
 * shipped fixtures. The bound has to hold for the text this app actually sends,
 * not only for strings chosen because they make it hold.
 */
function recommendationPayload(rows: SidekickEntryRow[]): string {
  const context = rows.map((entry) => ({
    sku: entry.sku,
    name: entry.name,
    variant: entry.variant,
    category: entry.category,
  }));
  return JSON.stringify({
    status: "ok",
    catalog_rows_considered: rows.length,
    distinct_skus_considered: rows.length,
    sample_limit: 2_500,
    sample_truncated: false,
    sample_scope: "catalog",
    recommendation: {
      sku: "ITEM-02501",
      convention: "A 5-digit sequence inside the ITEM- prefix.",
      confidence: "high",
      alternates: ["ITEM-02502", "ITEM-02503", "ITEM-02504"],
      rule: "category_sequence",
      assignment_ready: true,
    },
    evidence: buildSkuEvidence(context, "New catalog product", "Tea"),
    freshness: {
      shopify: { as_of: "2026-07-24T00:00:00.000Z", complete: true },
      square: { connected: true, complete: true },
    },
  });
}

describe("estimateTokens", () => {
  it("charges nothing for an empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("is the UTF-8 byte length, which is the whole of the proof", () => {
    // A byte-level BPE tokenizer emits at most one token per input byte,
    // because every token it emits covers at least one byte. So the byte count
    // bounds the token count from above with no assumption about the merge
    // table, the vocabulary, or the language. Everything below holds that claim
    // against real tokenizers instead of restating it.
    for (const text of ["", "a", "hello world", "茶", "\u{1f375}", '{"":""}']) {
      expect(estimateTokens(text)).toBe(utf8Bytes(text));
    }
  });

  // BOTH encodings, because which byte-level BPE sits behind Shopify's
  // 4,000-token app-data limit is not published and the bound has to survive
  // either answer. The adversarial strings are the ones that broke the
  // half-a-token-per-alphanumeric heuristic this replaced: with no repeated
  // substrings there is nothing for a merge table to compress, so the real
  // charge is about one token per character and the old estimate came in at
  // half of it.
  const cases: Array<[string, () => string]> = [
    [
      "ASCII prose",
      () => "Adding a new Taiwanese oolong to the loose leaf tea family.",
    ],
    ["repeated a0z9A0Z9", () => "a0z9A0Z9".repeat(4)],
    [
      "60-char high-entropy alphanumerics",
      () => "a0z9A0Z9x7Q2m5W8b3N6r1K4t9J0c2V5g8L1p4H7s6D3f0R9w2Y5n8T1u6E4",
    ],
    [
      "base64-ish",
      () => "aGVsbG8gd29ybGQsIHRoaXMgaXMgbm90IHByb3NlIGF0IGFsbCE=",
    ],
    ["hex UUID", () => "3f2504e0-4f89-11d3-9a0c-0305e82c3301"],
    [
      "CJK",
      () =>
        "高山烏龍茶 日月潭紅茶 文山包種茶",
    ],
    [
      "emoji and ZWJ sequences",
      () =>
        "\u{1f375}\u{1fad6}\u{1f9cb} \u{1f469}‍\u{1f469}‍\u{1f467}‍\u{1f466} \u{1f3f3}️‍\u{1f308} \u{1f1f9}\u{1f1fc}",
    ],
    [
      "ASCII recommendation payload",
      () => recommendationPayload(largeAsciiCatalog()),
    ],
    [
      "CJK recommendation payload",
      () => recommendationPayload(largeCjkCatalog()),
    ],
    [
      "emoji recommendation payload",
      () => recommendationPayload(largeEmojiCatalog()),
    ],
    [
      "high-entropy recommendation payload",
      () => recommendationPayload(largeHighEntropyCatalog()),
    ],
  ];

  for (const [label, build] of cases) {
    it(`bounds cl100k_base and o200k_base on ${label}`, () => {
      const text = build();
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(
        encodeCl100k(text).length,
      );
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(
        encodeO200k(text).length,
      );
    });
  }

  it("charges every non-ASCII code point at least its UTF-8 byte count", () => {
    for (const character of [
      "茶", // CJK, 3 bytes
      "葉",
      "é", // 2-byte precomposed acute
      "́", // 2-byte combining acute
      "ﬁ", // 3-byte ligature
      "\u{1f375}", // astral, 4 bytes
      "\u{1fad6}",
    ]) {
      expect(estimateTokens(character)).toBeGreaterThanOrEqual(
        utf8Bytes(character),
      );
    }
  });

  it("is monotonic: appending text never lowers the estimate", () => {
    const parts = ["Tea", " — ", "茶", "\u{1f375}", "!"];
    let previous = 0;
    let accumulated = "";
    for (const part of parts) {
      accumulated += part;
      const current = estimateTokens(accumulated);
      expect(current).toBeGreaterThanOrEqual(previous);
      previous = current;
    }
  });
});

describe("truncateByCodePoints", () => {
  it("returns the input untouched when it already fits", () => {
    expect(truncateByCodePoints("Tea", 3)).toBe("Tea");
    expect(truncateByCodePoints("\u{1f375}", 1)).toBe("\u{1f375}");
  });

  it("never emits a lone surrogate", () => {
    // An astral character is two UTF-16 units, so slice(0, 1) would cut it in
    // half. A lone surrogate is not encodable as UTF-8 and comes back as
    // U+FFFD, so the round trip is the assertion that no half survived.
    const text = "\u{1f375}\u{1f375}\u{1f375}";
    for (let limit = 0; limit <= 4; limit += 1) {
      const truncated = truncateByCodePoints(text, limit);
      const roundTripped = Buffer.from(truncated, "utf8").toString("utf8");
      expect(roundTripped).toBe(truncated);
      expect(truncated).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(countCodePoints(truncated)).toBeLessThanOrEqual(limit);
    }
  });

  it("truncates to a whole number of code points", () => {
    expect(truncateByCodePoints("abcdef", 3)).toBe("abc");
    expect(truncateByCodePoints("a\u{1f375}b\u{1f375}c", 3)).toBe(
      "a\u{1f375}b",
    );
    expect(truncateByCodePoints("anything", 0)).toBe("");
  });
});

describe("countCodePoints", () => {
  it("counts astral characters once, unlike String#length", () => {
    expect("\u{1f375}".length).toBe(2);
    expect(countCodePoints("\u{1f375}")).toBe(1);
    expect(countCodePoints("茶\u{1f375}a")).toBe(3);
  });
});
