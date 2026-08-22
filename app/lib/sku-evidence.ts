import { countCodePoints, estimateTokens, truncateByCodePoints } from "./token-budget";
import type { SkuContextEntry } from "./sku-suggest";

/** A compact factual digest for SKU recommendation evidence. Everything here
 *  is verbatim store data or a counted
 *  aggregate of it — nothing interpreted, nothing assumed — which is what
 *  keeps the model's rationale honest for any SKU style (positional codes,
 *  ABC-XY0-01 segments, run-together words) without per-scheme code. */

/** One catalog row rendered as a compact "sku — name — variant — category"
 *  string. Strings instead of objects keep the payload dense and null-free;
 *  absent parts are simply omitted from the line. */
type SkuEvidenceRow = string;

export interface SkuEvidence {
  /** How many distinct SKUs exist in the supplied inference sample. */
  total_skus: number;
  /** "sku — name — variant — category" lines from the requested category. */
  category_examples: SkuEvidenceRow[];
  /** "N of M <category> SKUs start with <token>", as data. Omitted when no
   *  category was given or it has no SKUs. */
  category_prefix?: {
    token: string;
    matching: number;
    total: number;
  };
  /** The category's highest all-numeric SKU — the tail a code scheme
   *  would continue from. Omitted when there is none. */
  category_highest_code?: string;
  /** Lines whose product names share words with the request. */
  similar_name_examples: SkuEvidenceRow[];
  /** Numeric-code rows nearest to the similar/category examples. This exposes
   *  the surrounding product-family sequence without assuming what any
   *  prefix or suffix means. */
  neighboring_code_examples: SkuEvidenceRow[];
  /** A cross-section of the wider catalog for style calibration. */
  other_examples: SkuEvidenceRow[];
  /** True when text or examples were trimmed to fit the response budget. */
  truncated?: true;
}

/** Caps keep recommendation evidence bounded. */
const CATEGORY_EXAMPLE_LIMIT = 12;
const SIMILAR_EXAMPLE_LIMIT = 12;
const NEIGHBOR_EXAMPLE_LIMIT = 12;
const OTHER_EXAMPLE_LIMIT = 6;
const RENDERED_FIELD_LIMIT = 160;
/** Evidence is the largest, most variable part of a recommendation response, so
 *  it carries the share of the response budget. RE-DERIVED for the byte-length
 *  estimator (app/lib/token-budget.ts), which charges ASCII about twice what
 *  the heuristic it replaced did, so the old 2,400 no longer left the margin it
 *  was chosen for:
 *
 *    - measured non-evidence part of a recommendation across the four shipped
 *      2,500-row fixtures (tests/helpers/sidekick-fixtures.ts): 546 tokens
 *      (emoji) to 1,122 (ASCII, the longest prose and the longest SKUs).
 *    - round that up to 1,400 for the parts a fixture does not stress: the
 *      occupied-candidate convention sentence, the longest refusal warning, and
 *      a SKU no producer may shorten.
 *    - SIDEKICK_RESPONSE_TOKEN_LIMIT (3,600) − 1,400 = 2,200.
 *
 *  At 2,400 the worst fixture landed at 3,522 of 3,600, which is a margin thin
 *  enough that ordinary prose growth would spend it. Tokens rather than bytes
 *  because the limit this defends is a token limit; the two now agree on ASCII
 *  and still disagree by a factor of three on CJK. */
export const EVIDENCE_TOKEN_BUDGET = 2_200;

/** Words that describe the request rather than the merchandise. Product
 *  categories are deliberately absent: relevance remains store-derived. */
const REQUEST_WORDS = new Set([
  "ADD",
  "ADDING",
  "CREATE",
  "CREATING",
  "FOR",
  "NEW",
  "PRODUCT",
  "SHOPIFY",
  "SKU",
  "SQUARE",
  "THE",
  "VARIANT",
]);

function normalize(text: string | null | undefined): string {
  return (text ?? "").trim().normalize("NFKC").toUpperCase();
}

interface RawRow {
  sku: string;
  name: string | null;
  variant: string | null;
  category: string | null;
}

function renderRow(row: RawRow): string {
  return [row.sku, row.name, row.variant, row.category]
    .filter(Boolean)
    .map((value) => {
      const text = String(value);
      // Code points, not UTF-16 units: slicing an emoji product name in half
      // leaves a lone surrogate, which JSON hands the model as U+FFFD.
      return countCodePoints(text) <= RENDERED_FIELD_LIMIT
        ? text
        : `${truncateByCodePoints(text, RENDERED_FIELD_LIMIT - 1)}…`;
    })
    .join(" — ");
}

function wordsOf(text: string | null | undefined): Set<string> {
  return new Set(
    normalize(text)
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
}

function serializedTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value));
}

function boundedEvidence(evidence: SkuEvidence): SkuEvidence {
  const result: SkuEvidence = {
    ...evidence,
    category_examples: [...evidence.category_examples],
    similar_name_examples: [...evidence.similar_name_examples],
    neighboring_code_examples: [...evidence.neighboring_code_examples],
    other_examples: [...evidence.other_examples],
  };
  const removalOrder: Array<
    | "other_examples"
    | "neighboring_code_examples"
    | "similar_name_examples"
    | "category_examples"
  > = [
    "other_examples",
    "neighboring_code_examples",
    "similar_name_examples",
    "category_examples",
  ];
  let truncated = false;
  // Measured on the value that will actually be RETURNED, `truncated: true`
  // included. Measuring `result` alone left the flag — about 19 bytes of it —
  // outside the budget it was supposed to be inside, which the previous
  // estimator's slack absorbed and the byte-length one does not.
  const returned = (): SkuEvidence =>
    truncated ? { ...result, truncated: true } : result;
  while (serializedTokens(returned()) > EVIDENCE_TOKEN_BUDGET) {
    const key = removalOrder.find((candidate) => result[candidate].length > 0);
    if (!key) break;
    result[key].pop();
    truncated = true;
  }
  return returned();
}

function requestWordsOf(text: string): Set<string> {
  return new Set(
    [...wordsOf(text)].filter(
      (word) => word.length > 1 && !REQUEST_WORDS.has(word),
    ),
  );
}

function neighboringNumericRows(
  rows: RawRow[],
  anchors: RawRow[],
  excluded: Set<RawRow>,
): RawRow[] {
  const numericAnchors = anchors.filter((row) => /^\d+$/.test(row.sku));
  if (numericAnchors.length === 0) return [];

  const scored = rows
    .filter(
      (row) =>
        !excluded.has(row) &&
        /^\d+$/.test(row.sku) &&
        numericAnchors.some((anchor) => anchor.sku.length === row.sku.length),
    )
    .map((row) => {
      const value = BigInt(row.sku);
      const distance = numericAnchors.reduce<bigint | null>(
        (closest, anchor) => {
          if (anchor.sku.length !== row.sku.length) return closest;
          const anchorValue = BigInt(anchor.sku);
          const next =
            value >= anchorValue ? value - anchorValue : anchorValue - value;
          return closest === null || next < closest ? next : closest;
        },
        null,
      );
      return { row, distance: distance ?? 0n };
    })
    .sort((a, b) =>
      a.distance === b.distance
        ? a.row.sku.localeCompare(b.row.sku)
        : a.distance < b.distance
          ? -1
          : 1,
    );
  if (scored.length === 0) return [];

  // A nearest row establishes the local numeric scale. Keep a generous
  // width-relative neighborhood, but do not let a sparse catalog pull an
  // unrelated high code into the evidence merely to fill the limit.
  const width = Math.max(...numericAnchors.map((anchor) => anchor.sku.length));
  const scale = 10n ** BigInt(Math.max(2, Math.floor(width / 2)));
  const cutoff = (scored[0]?.distance ?? 0n) * scale;

  return scored
    .filter(({ distance }) => distance <= cutoff)
    .slice(0, NEIGHBOR_EXAMPLE_LIMIT)
    .map(({ row }) => row);
}

/** The dominant first token of a set of SKUs: the first separator segment
 *  when the SKUs use separators, else the first character. Reported as a
 *  plain count so the caller can judge the share itself. */
function dominantPrefix(
  skus: string[],
): { token: string; matching: number; total: number } | null {
  if (skus.length === 0) return null;
  const counts = new Map<string, number>();
  for (const sku of skus) {
    const token =
      (sku.split(/[-_]/)[0] || sku).length < sku.length
        ? sku.split(/[-_]/)[0]
        : sku.slice(0, 1);
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let best: { token: string; matching: number } | null = null;
  for (const [token, matching] of counts) {
    if (!best || matching > best.matching) best = { token, matching };
  }
  return best ? { ...best, total: skus.length } : null;
}

export function buildSkuEvidence(
  context: SkuContextEntry[],
  name: string,
  category?: string | null,
): SkuEvidence {
  const seen = new Set<string>();
  const rows: RawRow[] = [];
  for (const item of context) {
    const sku = item.sku?.trim();
    if (!sku || seen.has(sku.toLowerCase())) continue;
    seen.add(sku.toLowerCase());
    rows.push({
      sku,
      name: item.name?.trim() || null,
      variant: item.variant?.trim() || null,
      category: item.category?.trim() || null,
    });
  }

  const categoryKey = normalize(category);
  const inCategory = categoryKey
    ? rows.filter((row) => normalize(row.category) === categoryKey)
    : [];

  const nameWords = requestWordsOf(name);
  const wordFrequency = new Map<string, number>();
  for (const row of rows) {
    for (const word of wordsOf(row.name)) {
      wordFrequency.set(word, (wordFrequency.get(word) ?? 0) + 1);
    }
  }
  const similar = rows
    .map((row) => {
      const shared = [...wordsOf(row.name)].filter((word) =>
        nameWords.has(word),
      );
      const rarity = shared.reduce(
        (score, word) => score + 1 / (wordFrequency.get(word) ?? rows.length),
        0,
      );
      return { row, overlap: shared.length, rarity };
    })
    .filter(({ row, overlap }) => overlap > 0 && !inCategory.includes(row))
    .sort((a, b) => b.rarity - a.rarity || b.overlap - a.overlap)
    .map(({ row }) => row);

  const categoryExamples = inCategory.slice(0, CATEGORY_EXAMPLE_LIMIT);
  const similarExamples = similar.slice(0, SIMILAR_EXAMPLE_LIMIT);
  const picked = new Set([...categoryExamples, ...similarExamples]);
  const neighboringExamples = neighboringNumericRows(
    rows,
    [...similarExamples, ...categoryExamples],
    picked,
  );
  for (const row of neighboringExamples) picked.add(row);
  // Spread the cross-section across the whole catalog rather than taking
  // one alphabetical clump.
  const rest = rows.filter((row) => !picked.has(row));
  const step = Math.max(1, Math.floor(rest.length / OTHER_EXAMPLE_LIMIT));
  const others = rest.filter((_, index) => index % step === 0);

  const categoryCodes = inCategory
    .map((row) => row.sku)
    .filter((sku) => /^\d+$/.test(sku))
    .sort((a, b) => b.length - a.length || b.localeCompare(a));

  const prefix = dominantPrefix(inCategory.map((row) => row.sku));
  return boundedEvidence({
    total_skus: rows.length,
    category_examples: categoryExamples.map(renderRow),
    ...(prefix
      ? {
          category_prefix: {
            ...prefix,
            token: truncateByCodePoints(prefix.token, RENDERED_FIELD_LIMIT),
          },
        }
      : {}),
    ...(categoryCodes[0]
      ? {
          category_highest_code: truncateByCodePoints(
            categoryCodes[0],
            RENDERED_FIELD_LIMIT,
          ),
        }
      : {}),
    similar_name_examples: similarExamples.map(renderRow),
    neighboring_code_examples: neighboringExamples.map(renderRow),
    other_examples: others.slice(0, OTHER_EXAMPLE_LIMIT).map(renderRow),
  });
}
