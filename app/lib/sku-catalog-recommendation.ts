import type {
  SkuContextEntry,
  SkuSuggestion,
  SkuSuggestionConfidence,
} from "./sku-suggest";
import { countCodePoints, truncateByCodePoints } from "./token-budget";

const MAX_CANDIDATES = 16;
const MAX_CANDIDATE_ATTEMPTS = 256;
/** A progression can legitimately span hundreds of families, and both the rule
 * and the prose used to list every one of them — two unbounded strings inside a
 * response with a hard token limit. Report the first few; `familySupport`
 * still carries the true count, so nothing is silently lost. */
const MAX_ANCHOR_FAMILIES = 8;
/** The convention sentence is prose for the merchant, not data. Bounded by
 * code points so a CJK or emoji catalog cannot cut a character in half. */
const MAX_CONVENTION_CHARS = 320;
/** The tie refusal names the store's own labels, and a label is merchant data
 * whose length is not ours to assume. Labels are listed while the list fits in
 * this many code points; the count that follows keeps the sentence true when
 * they do not all fit, so nothing is silently dropped. */
const MAX_TIED_LABEL_CHARS = 160;
const REQUEST_WORDS = new Set([
  "A",
  "AN",
  "AND",
  "FOR",
  "NEW",
  "OF",
  "PRODUCT",
  "SHOPIFY",
  "SKU",
  "SQUARE",
  "THE",
  "TO",
  "VARIANT",
]);

interface CatalogRecommendationInput {
  name: string;
  productType?: string | null;
  variant?: string | null;
}

type CatalogVariantBasis = "exact_catalog_match" | "catalog_default";

export interface CatalogRecommendationRule {
  format: "numeric_family" | "trailing_sequence";
  /** Kept for the existing Sidekick contract; prefer supportingRows. */
  supportCount: number;
  supportingRows: number;
  skuWidth: number;
  familyWidth?: number;
  familySupport?: number;
  familyStep?: string;
  variantWidth?: number;
  variantSuffix?: string;
  variantBasis: CatalogVariantBasis;
  sequencePrefix?: string;
  anchorFamilies?: string[];
}

/** Why no candidate could be derived. The engine never guesses, so every
 * unproven hypothesis names the specific thing it could not prove. */
export type CatalogRecommendationRefusalReason =
  /** The scope is not proven: no product type, or one that matches none of the
   * store's own labels. A product type that fits SEVERAL labels equally well is
   * `tied_scope_labels` below: the merchant can act on that one, because the
   * refusal can name the labels that tied. */
  | "ambiguous_scope"
  /** Several of the store's own labels fit the product type equally well and
   * their rows carry different products, so they are different families and
   * only the merchant can say which one. Carries the tied labels. */
  | "tied_scope_labels"
  /** The requested variant label is not represented in the scoped catalog, so
   * the suffix that would encode it can only be guessed. */
  | "unsupported_variant"
  /** No unambiguous numeric or trailing hypothesis survived. */
  | "no_supported_pattern"
  /** The inferred pattern has no unused value left at its own width. */
  | "namespace_exhausted";

// Exported again since the tie-breaker change: the read model's Sidekick
// warning and SkuSuggestionUnavailableError both carry the whole refusal now.
export interface CatalogRecommendationRefusal {
  outcome: "refused";
  reason: CatalogRecommendationRefusalReason;
  /** Only for `tied_scope_labels`: the store's own labels that tied, every
   * spelling of each, so the message can NAME them instead of describing them.
   * The vocabulary is the merchant's; nothing here knows what a label means. */
  tiedLabels?: string[];
}

/** One wording per reason, shared by Sidekick's warning and the Catalog
 * modal's error, so a merchant who asks both surfaces is told the same thing
 * and neither can drift into a bare "try again". The tie wording carries no
 * labels: the data belongs to one refusal, not to the reason, so
 * `catalogRefusalMessage` composes the two and both surfaces call it. */
export const CATALOG_REFUSAL_MESSAGES: Record<
  CatalogRecommendationRefusalReason,
  string
> = {
  ambiguous_scope:
    "Quadru could not prove which SKU family this product belongs to from the catalog snapshot. Supply a product type that matches one of the store's own categories and retry.",
  tied_scope_labels:
    "More than one of the store's own categories fits this product type equally well, and their rows carry different products, so they are different SKU families. Retry with the exact category this product belongs to.",
  unsupported_variant:
    "The requested variant is not represented in the scoped catalog, so no suffix could be derived for it without guessing. Use a variant the catalog already uses, or choose the suffix yourself.",
  namespace_exhausted:
    "The catalog's SKU pattern has no unused value left at its current width.",
  no_supported_pattern:
    "Quadru could not infer an unambiguous, sufficiently supported SKU pattern from this catalog snapshot.",
};

/** List the tied labels under a bounded budget, whole labels only. A label cut
 * in half is not a shorter label, it is one the merchant cannot retype, so the
 * list stops at a label boundary and the caller reports how many there were. */
function reportedTiedLabels(tied: readonly string[]): {
  text: string;
  reported: number;
} {
  const reported: string[] = [];
  for (const label of tied) {
    const next = [...reported, label].join(", ");
    // Whole labels only, INCLUDING the first: a truncated label reads like a
    // category but is not one the merchant can retype, and the recovery
    // instruction depends on retyping it exactly. A label that cannot fit is
    // skipped, never cut — later, shorter labels still get their chance, and
    // an all-oversized list reports zero with the count carrying the news.
    if (countCodePoints(next) > MAX_TIED_LABEL_CHARS) continue;
    reported.push(label);
  }
  return {
    text: reported.join(", "),
    reported: reported.length,
  };
}

/** What to tell the merchant about a refusal: the single wording for its
 * reason, plus the data that only THIS refusal has. Every surface calls this
 * rather than indexing CATALOG_REFUSAL_MESSAGES directly, so the tie message
 * cannot name the labels in Sidekick and stay generic in the Catalog modal. */
export function catalogRefusalMessage(
  refusal: CatalogRecommendationRefusal,
): string {
  const wording = CATALOG_REFUSAL_MESSAGES[refusal.reason];
  const tied = refusal.tiedLabels ?? [];
  if (tied.length === 0) return wording;
  const { text, reported } = reportedTiedLabels(tied);
  if (reported === 0) {
    // Every tied label was too long to list whole. The count still tells the
    // merchant what happened; the store's own category picker shows the names.
    return `${wording} ${tied.length} of the store's categories matched equally; pick the intended one from the store's own category list and retry.`;
  }
  return reported < tied.length
    ? `${wording} Tied categories (${reported} of ${tied.length}): ${text}.`
    : `${wording} Tied categories: ${text}.`;
}

interface CatalogSkuRecommendation {
  outcome: "recommended";
  candidate: SkuSuggestion;
  candidates: string[];
  rule: CatalogRecommendationRule;
  /** Retained for the published Sidekick contract. Every basis that needed
   * merchant confirmation is now a refusal, so a returned candidate is always
   * assignable; the field survives a future non-exact basis. */
  assignmentReady: boolean;
}

export type CatalogRecommendationResult =
  | CatalogSkuRecommendation
  | CatalogRecommendationRefusal;

function refuse(
  reason: CatalogRecommendationRefusalReason,
): CatalogRecommendationRefusal {
  return { outcome: "refused", reason };
}

/** More specific reasons win, so composing the two pattern arms reports the
 * narrowest thing the engine could not prove rather than the last one tried.
 * Both scope reasons sit at the top and neither is ever compared against the
 * other: an unproven scope short-circuits before the second arm runs. Being
 * listed at all is what matters, since an absent reason would index to -1 and
 * silently outrank everything. */
const REFUSAL_PRECEDENCE: CatalogRecommendationRefusalReason[] = [
  "tied_scope_labels",
  "ambiguous_scope",
  "unsupported_variant",
  "namespace_exhausted",
  "no_supported_pattern",
];

/** The scope reasons, as a rule rather than a repeated pair of comparisons:
 * both mean "no scope was proven", which no pattern arm can recover from, and
 * which the read model reports under one status. */
export function isScopeRefusalReason(
  reason: CatalogRecommendationRefusalReason,
): boolean {
  return reason === "ambiguous_scope" || reason === "tied_scope_labels";
}

/** Report an unproven scope as the narrower of the two reasons whenever the
 * decision named the labels that tied, so the merchant is told which of the
 * store's own categories to choose between instead of only that something was
 * unprovable. */
export function refuseScope(
  decision: CategoryScopeDecision,
): CatalogRecommendationRefusal {
  return decision.tiedLabels?.length
    ? {
        outcome: "refused",
        reason: "tied_scope_labels",
        tiedLabels: decision.tiedLabels,
      }
    : refuse("ambiguous_scope");
}

interface NumericShape {
  skuWidth: number;
  variantWidth: number;
  repeatedFamilies: number;
  crossFamilySuffixSupport: number;
  score: number;
}

interface NumericRow {
  entry: SkuContextEntry;
  sku: string;
  family: string;
  familyNumber: bigint;
  suffix: string;
}

interface FamilyProgression {
  rows: NumericRow[];
  step: bigint;
}

type CategoryScopeOutcome = "selected" | "unscoped" | "ambiguous";

export interface CategoryScopeDecision {
  outcome: CategoryScopeOutcome;
  /** Raw labels, exactly as stored, whose rows form the scope — every spelling
   * of every winning label, so a caller can match on them literally. Empty for
   * "unscoped" (every row is in scope) and for "ambiguous" (no row is). A tie
   * the merchant's own rows resolved carries EVERY tied label here: the labels
   * are different spellings of one family, so all of their rows are in scope. */
  labels: string[];
  /** Only when `outcome` is "ambiguous" BECAUSE labels tied: the tied labels,
   * every spelling. A caller that can fetch rows for them can re-decide with
   * that evidence; one that cannot names them in its refusal. Absent for the
   * other ambiguous cases, which have no labels to name. */
  tiedLabels?: string[];
}

/** One row's category label and the SKU it carries, BEFORE the per-SKU merge.
 * The merge is exactly what destroys this evidence: a product both platforms
 * carry under differently worded labels has its category nulled by the
 * disagreement, so the pairing has to be read from the raw rows. */
export interface CategorySkuRow {
  category?: string | null;
  sku?: string | null;
}

interface ScopeResult {
  entries: SkuContextEntry[];
  decision: CategoryScopeDecision;
}

/** The engine's one folding of catalog text: trim, NFKC, upper. Exported so the
 *  read model's cross-source agreement check folds text exactly the way the
 *  scope rule that consumes it will — two spellings this call cannot tell apart
 *  are not a disagreement. */
export function normalizeCatalogText(value: string | null | undefined): string {
  return (value ?? "").trim().normalize("NFKC").toUpperCase();
}

function normalize(value: string | null | undefined): string {
  return normalizeCatalogText(value);
}

function words(value: string | null | undefined): Set<string> {
  return new Set(
    normalize(value)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 1 && !REQUEST_WORDS.has(word)),
  );
}

function overlap(left: Set<string>, right: Set<string>): number {
  let count = 0;
  for (const word of left) if (right.has(word)) count += 1;
  return count;
}

/** A category score as an exact fraction. Each matched token contributes
 * 1/documentFrequency, and in IEEE arithmetic two mathematically equal sums can
 * differ by one ULP purely from the order the tokens were visited. That
 * difference silently breaks a tie the algorithm is required to call ambiguous,
 * so the sum is carried exactly. An epsilon would only move the boundary. */
interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

const ZERO_SCORE: Fraction = { numerator: 0n, denominator: 1n };

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let larger = left < 0n ? -left : left;
  let smaller = right < 0n ? -right : right;
  while (smaller > 0n) {
    [larger, smaller] = [smaller, larger % smaller];
  }
  return larger === 0n ? 1n : larger;
}

function addScore(left: Fraction, right: Fraction): Fraction {
  const numerator =
    left.numerator * right.denominator + right.numerator * left.denominator;
  const denominator = left.denominator * right.denominator;
  // Reduce as we go so a label with many matched tokens cannot grow a
  // denominator large enough to make the comparisons expensive.
  const divisor = greatestCommonDivisor(numerator, denominator);
  return {
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  };
}

/** Denominators are document frequencies, so always positive; cross
 * multiplication needs no sign handling. */
function compareScore(left: Fraction, right: Fraction): number {
  const scaledLeft = left.numerator * right.denominator;
  const scaledRight = right.numerator * left.denominator;
  return scaledLeft < scaledRight ? -1 : scaledLeft > scaledRight ? 1 : 0;
}

function mergedText(
  entries: SkuContextEntry[],
  field: "name" | "variant" | "category",
): string | null {
  const values = new Map<string, string>();
  for (const entry of entries) {
    const raw = entry[field]?.trim();
    const key = normalize(raw);
    if (raw && key) values.set(key, raw);
  }
  return values.size === 1 ? ([...values.values()][0] ?? null) : null;
}

/** The rows one normalized SKU was seen on, before anything is merged. Held
 * separately from the merged entry because the scope rules need both: the merge
 * for the pattern arms, the raw rows for what each label actually carries. */
interface SkuGroup {
  normalizedSku: string;
  displaySku: string;
  entries: SkuContextEntry[];
}

/** Group the context by normalized SKU, in a stable order. Rows with no SKU are
 * dropped: the SKU is the identity everything downstream keys off, and a row
 * without one cannot be shown to be the same product as any other. */
function groupBySku(context: SkuContextEntry[]): SkuGroup[] {
  const grouped = new Map<string, SkuGroup>();
  for (const entry of context) {
    const sku = normalize(entry.sku);
    if (!sku) continue;
    const group = grouped.get(sku) ?? {
      normalizedSku: sku,
      displaySku: entry.sku?.trim() || sku,
      entries: [],
    };
    group.entries.push(entry);
    grouped.set(sku, group);
  }
  return [...grouped.values()].sort((left, right) =>
    left.normalizedSku.localeCompare(right.normalizedSku, undefined, {
      numeric: true,
    }),
  );
}

/** Count a normalized SKU once while retaining complementary metadata from
 * Shopify and Square. Conflicting metadata becomes null so later scoping
 * fails closed instead of silently preferring one source. */
function mergedEntry(group: SkuGroup): SkuContextEntry {
  return {
    sku: group.displaySku,
    name: mergedText(group.entries, "name"),
    variant: mergedText(group.entries, "variant"),
    category: mergedText(group.entries, "category"),
  };
}

function distinctEntries(context: SkuContextEntry[]): SkuContextEntry[] {
  return groupBySku(context).map(mergedEntry);
}

/**
 * Do two labels describe ONE family? Only the merchant's rows can say. A SKU is
 * a product identity, so a SKU carried under both labels is one product filed
 * under both spellings, and two GENUINELY different families cannot produce
 * that: no product is both a tea and a gift set.
 *
 * The bound is a STRICT MAJORITY OF THE SMALLER LABEL'S products AND at least
 * two shared products. Relative first, because the two labels are rarely the
 * same size — the production case is a Shopify label on 18 rows against a
 * Square label on 37 for the same shelf — and an absolute count alone would be
 * a number with no meaning in anyone's catalog. But a majority of a one- or
 * two-row label is a single row, and a single row is exactly the slip this
 * test exists to resist: one miscategorized product, or one cross-platform
 * filing accident, must not merge two genuinely different families. Two
 * DISTINCT products independently filed under both spellings cannot come from
 * one slip, so two is the floor — which means a one-row label can never merge
 * and its merchant is asked instead, the engine's honest fallback.
 *
 * What it fails closed to: at exactly half or below, with fewer than two
 * shared products, with an empty set, or with no rows supplied at all, this is
 * false, the labels stay tied, and the merchant is asked which family the
 * product belongs to.
 */
const MIN_SHARED_PRODUCTS = 2;

function sharesProductIdentity(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  const [smaller, larger] =
    left.size <= right.size ? [left, right] : [right, left];
  if (smaller.size === 0) return false;
  let shared = 0;
  for (const sku of smaller) if (larger.has(sku)) shared += 1;
  return shared * 2 > smaller.size && shared >= MIN_SHARED_PRODUCTS;
}

/**
 * Are ALL of the tied labels one family? Every label has to be reachable from
 * every other through pairwise product identity, so a chain of shared products
 * counts and an isolated label does not. Merging only the labels that do share
 * products would leave the merged scope tied against the leftover one, which is
 * the same unanswered question with fewer labels in it, so a partial match
 * refuses instead.
 */
function tiedLabelsAreOneFamily(
  tied: readonly string[],
  rows: readonly CategorySkuRow[] | undefined,
): boolean {
  if (!rows || tied.length < 2) return false;
  const skusByLabel = new Map<string, Set<string>>(
    tied.map((label) => [label, new Set<string>()]),
  );
  for (const row of rows) {
    const skus = skusByLabel.get(normalize(row.category));
    const sku = normalize(row.sku);
    if (skus && sku) skus.add(sku);
  }
  const reached = new Set<string>([tied[0]]);
  const queue = [tied[0]];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const label of tied) {
      if (reached.has(label)) continue;
      const currentSkus = skusByLabel.get(current);
      const labelSkus = skusByLabel.get(label);
      if (!currentSkus || !labelSkus) continue;
      if (sharesProductIdentity(currentSkus, labelSkus)) {
        reached.add(label);
        queue.push(label);
      }
    }
  }
  return reached.size === tied.length;
}

/**
 * Does a product type token stand for a label token? Exact equality, plus a
 * word and its own "+S" or "+ES" plural, in either direction.
 *
 * Sidekick writes the product type out of the merchant's own sentence, so it
 * passes the natural singular. "A new snack product" arrives as "Snack" while
 * the store's labels are "Snacks", "Retail Snacks" and "Service Snacks". Exact
 * equality made that one letter a dead end: no label scored, the engine refused
 * as `ambiguous_scope`, and the refusal named no labels at all. The useful
 * answer was there the whole time, a tie between three labels the merchant can
 * choose from.
 *
 * The fold stops at "+S" and "+ES" on purpose. A stemmer trims words until
 * different ones look alike, so it can merge labels that are genuinely
 * distinct: "Gifts" and "Gifting" reduce to one root, and they are not one
 * shelf. This rule can only relate a word to its own plural. The most it can do
 * is tie two labels that already differ by a plural, and a tie is answered by
 * the merchant's rows below, never by a guess.
 *
 * It is deliberately confined to this decision. Product names and variant
 * labels are matched elsewhere for a different purpose, and widening them is a
 * separate question with its own evidence.
 */
function matchesAllowingPlural(labelToken: string, typeToken: string): boolean {
  return (
    labelToken === typeToken ||
    labelToken === `${typeToken}S` ||
    labelToken === `${typeToken}ES` ||
    typeToken === `${labelToken}S` ||
    typeToken === `${labelToken}ES`
  );
}

/**
 * Decide which of the merchant's own category labels a request belongs to, or
 * refuse. Category tokens are weighted by inverse document frequency across the
 * label space, the same rarity idea `similarEntries` applies to product names:
 * a token only a few categories carry is evidence, a token every category
 * carries is not. Nothing about the labels is hardcoded.
 *
 * The product name is deliberately NOT a fallback for a missing product type.
 * A name shares words with whatever family happens to be worded like it, which
 * is how a loose-leaf request used to be answered from the gift-set family.
 *
 * `rows` is the label-to-SKU evidence the tie rule below needs: one entry per
 * (label, SKU) the merchant's catalog actually carries. It is optional because
 * a caller may hold the label space and the rows in different reads; without it
 * a tie simply stands, and the returned decision names the tied labels so that
 * caller can fetch their rows and ask again.
 */
export function chooseCategoryScope(
  labels: readonly (string | null | undefined)[],
  productType: string | null | undefined,
  rows?: readonly CategorySkuRow[],
): CategoryScopeDecision {
  // EVERY raw spelling of a normalized label, not just the first one seen. A
  // store carrying both "Tea Gifts" and "tea gifts" is one scope here, and
  // callers match rows by these strings literally, so dropping a spelling would
  // silently drop its rows.
  const rawByNormalized = new Map<string, string[]>();
  for (const label of labels) {
    const normalized = normalize(label);
    if (!normalized) continue;
    const spellings = rawByNormalized.get(normalized) ?? [];
    if (!spellings.includes(label ?? "")) spellings.push(label ?? "");
    rawByNormalized.set(normalized, spellings);
  }
  const distinct = [...rawByNormalized.keys()].map((normalized) => ({
    normalized,
    tokens: words(normalized),
  }));
  const total = distinct.length;

  const documentFrequency = new Map<string, number>();
  for (const { tokens } of distinct) {
    for (const token of tokens) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  // A token carried by every label separates nothing, and it no longer needs
  // its own check: every label carries it, so it adds the same score to all of
  // them and a label that wins on nothing else ties with the rest — which is a
  // refusal below.
  const typeTokens = words(productType);
  if (typeTokens.size === 0) {
    // One label (or none) means no family SELECTION happens at all, so the
    // whole sample is the scope. More than one and the request never said
    // which family it belongs to.
    return { outcome: total > 1 ? "ambiguous" : "unscoped", labels: [] };
  }

  const scoreTokens = (tokens: string[]) =>
    tokens.reduce(
      (sum, token) =>
        addScore(sum, {
          numerator: 1n,
          denominator: BigInt(documentFrequency.get(token) ?? total),
        }),
      ZERO_SCORE,
    );
  const scored = distinct.map((label) => {
    // Each LABEL token is weighed once, and it carries its own document
    // frequency, so the rarity rule reads off the label space exactly as
    // before. The plural fold only widens which product type token can claim
    // it; it never lets one label token be counted twice.
    const matched = [...label.tokens].filter((token) =>
      [...typeTokens].some((typeToken) =>
        matchesAllowingPlural(token, typeToken),
      ),
    );
    return {
      ...label,
      matched,
      score: scoreTokens(matched),
      // The same weighting over only the exact-spelling matches. This ranks
      // "Gift" above "Gifts" for a Gift request when the primary score ties:
      // the fold made both reachable, but the merchant named one of them.
      exactScore: scoreTokens(
        matched.filter((token) => typeTokens.has(token)),
      ),
    };
  });
  const bestScore = scored.reduce(
    (best, { score }) => (compareScore(score, best) > 0 ? score : best),
    ZERO_SCORE,
  );
  if (compareScore(bestScore, ZERO_SCORE) === 0) {
    return { outcome: "ambiguous", labels: [] };
  }

  const tiedOnScore = scored.filter(
    ({ score }) => compareScore(score, bestScore) === 0,
  );
  // One token rule DOES rank tied labels: exact spelling. A "Gift" request
  // that reaches both "Gift" and "Gifts" through the plural fold named the
  // first one, so only labels tied on the exact-match score too go on to the
  // data rule below (PR 109 review).
  const bestExactScore = tiedOnScore.reduce(
    (best, { exactScore }) =>
      compareScore(exactScore, best) > 0 ? exactScore : best,
    ZERO_SCORE,
  );
  const winners = tiedOnScore.filter(
    ({ exactScore }) => compareScore(exactScore, bestExactScore) === 0,
  );
  // No OTHER token rule can break the remaining tie. "Loose Leaf" inside
  // "Retail Loose Leaf Tea"
  // and "Tea" inside "Tea Gifts" are the same shape on tokens — one label
  // contained in the other, tied on the same rare words — but the first is a
  // refinement of one family and the second is two different families. No
  // frequency or containment rule separates them.
  //
  // A DATA rule does. Two spellings of one family carry the SAME PRODUCTS, and
  // the dual-platform case that produces most of these ties (Shopify wording
  // one label, Square wording another, over one shelf) is exactly the case
  // where the same SKUs sit under both. When their rows prove that, the tie is
  // one scope carrying every spelling; when they do not, the labels really are
  // different families, so the refusal stands and names them.
  if (winners.length > 1) {
    const tiedLabels = winners.flatMap(
      ({ normalized }) => rawByNormalized.get(normalized) ?? [normalized],
    );
    return tiedLabelsAreOneFamily(
      winners.map(({ normalized }) => normalized),
      rows,
    )
      ? { outcome: "selected", labels: tiedLabels }
      : { outcome: "ambiguous", labels: [], tiedLabels };
  }
  const [winner] = winners;
  return {
    outcome: "selected",
    labels: rawByNormalized.get(winner.normalized) ?? [winner.normalized],
  };
}

/**
 * `decided` is the caller's own scope decision, taken over the WHOLE label
 * space. A caller that already narrowed `context` to the winning categories
 * must pass it, because recomputing here would run the rarity rule over the
 * winners alone: every surviving label would carry the matched token, the token
 * would look generic, and a correctly selected scope would flip to ambiguous.
 */
function scopedEntries(
  context: SkuContextEntry[],
  input: CatalogRecommendationInput,
  decided?: CategoryScopeDecision,
): ScopeResult {
  const groups = groupBySku(context);
  // RAW rows, not the merged entries. The label space is what the merchant
  // actually filed rows under, and a product both platforms carry under two
  // spellings has both of them; reading the labels off the merged entries hid
  // that row's labels entirely, since the disagreement nulls the category. The
  // same rows are the tie evidence, so the decision is taken on one view.
  const rows: CategorySkuRow[] = groups.flatMap((group) =>
    group.entries.map((entry) => ({
      category: entry.category,
      sku: group.normalizedSku,
    })),
  );
  const decision =
    decided ??
    chooseCategoryScope(
      rows.map((row) => row.category),
      input.productType,
      rows,
    );
  if (decision.outcome !== "selected") {
    return { entries: groups.map(mergedEntry), decision };
  }
  const selected = new Set(decision.labels.map((label) => normalize(label)));
  return {
    // A group is in scope when it carries at least one label and EVERY label it
    // carries is a selected one. For a single-label scope that is what filtering
    // on the merged category did; for a scope built from tied labels it is the
    // difference between keeping the dual-platform rows and dropping every one
    // of them, because their merged category is null by construction.
    entries: groups
      .filter((group) => {
        const carried = group.entries
          .map((entry) => normalize(entry.category))
          .filter((label) => label.length > 0);
        return (
          carried.length > 0 && carried.every((label) => selected.has(label))
        );
      })
      .map(mergedEntry),
    decision,
  };
}

function similarEntries(
  entries: SkuContextEntry[],
  name: string,
): SkuContextEntry[] {
  const requestWords = words(name);
  if (requestWords.size === 0) return entries;
  const frequencies = new Map<string, number>();
  for (const entry of entries) {
    for (const word of words(entry.name)) {
      frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    }
  }
  const scored = entries
    .map((entry) => {
      const shared = [...words(entry.name)].filter((word) =>
        requestWords.has(word),
      );
      return {
        entry,
        overlap: shared.length,
        rarity: shared.reduce(
          (score, word) =>
            score + 1 / (frequencies.get(word) ?? entries.length),
          0,
        ),
      };
    })
    .filter(({ overlap: shared }) => shared > 0)
    .sort(
      (left, right) =>
        right.rarity - left.rarity ||
        right.overlap - left.overlap ||
        normalize(left.entry.sku).localeCompare(
          normalize(right.entry.sku),
          undefined,
          { numeric: true },
        ),
    );
  if (scored.length === 0) return entries;
  const bestRarity = scored[0]?.rarity ?? 0;
  return scored
    .filter(({ rarity }) => Math.abs(rarity - bestRarity) < Number.EPSILON)
    .map(({ entry }) => entry);
}

function mostCommon<T>(
  values: T[],
  key: (value: T) => string,
): { key: string; values: T[] } | null {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const groupKey = key(value);
    const group = groups.get(groupKey) ?? [];
    group.push(value);
    groups.set(groupKey, group);
  }
  return (
    [...groups.entries()]
      .map(([groupKey, groupValues]) => ({
        key: groupKey,
        values: groupValues,
      }))
      .sort(
        (left, right) =>
          right.values.length - left.values.length ||
          left.key.localeCompare(right.key, undefined, { numeric: true }),
      )[0] ?? null
  );
}

function compareBigInt(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function maxBigInt(values: bigint[]): bigint | null {
  if (values.length === 0) return null;
  return values.reduce((maximum, value) =>
    value > maximum ? value : maximum,
  );
}

function inferNumericShape(entries: SkuContextEntry[]): NumericShape | null {
  const numeric = entries
    .map((entry) => ({ entry, sku: normalize(entry.sku) }))
    .filter(({ sku }) => /^\d+$/.test(sku));
  const widthGroup = mostCommon(numeric, ({ sku }) => String(sku.length));
  if (!widthGroup || widthGroup.values.length < 3) return null;

  const skuWidth = Number(widthGroup.key);
  const sameWidth = widthGroup.values;
  const candidates = Array.from(
    { length: Math.min(3, skuWidth - 2) },
    (_, index) => index + 1,
  )
    .map((variantWidth): NumericShape => {
      const familySuffixes = new Map<string, Set<string>>();
      const suffixFamilies = new Map<string, Set<string>>();
      let zeroPadded = 0;
      let variantAgreement = 0;
      for (const { entry, sku } of sameWidth) {
        const family = sku.slice(0, -variantWidth);
        const suffix = sku.slice(-variantWidth);
        const suffixes = familySuffixes.get(family) ?? new Set<string>();
        suffixes.add(suffix);
        familySuffixes.set(family, suffixes);
        const families = suffixFamilies.get(suffix) ?? new Set<string>();
        families.add(family);
        suffixFamilies.set(suffix, families);
        if (variantWidth > 1 && suffix.startsWith("0")) zeroPadded += 1;
        const variantNumber = normalize(entry.variant).match(
          /(?:^|\D)(\d+(?:\.\d+)?)(?:\D|$)/,
        )?.[1];
        if (variantNumber && Number(suffix) === Number(variantNumber)) {
          variantAgreement += 1;
        }
      }
      const repeatedFamilies = [...familySuffixes.values()].filter(
        (suffixes) => suffixes.size > 1,
      ).length;
      const repeatedRows = [...familySuffixes.values()].reduce(
        (count, suffixes) => count + (suffixes.size > 1 ? suffixes.size : 0),
        0,
      );
      const crossFamilySuffixSupport = Math.max(
        0,
        ...[...suffixFamilies.values()].map((families) => families.size),
      );
      return {
        skuWidth,
        variantWidth,
        repeatedFamilies,
        crossFamilySuffixSupport,
        score:
          repeatedFamilies * 20 +
          repeatedRows +
          crossFamilySuffixSupport * 5 +
          zeroPadded * 2 +
          variantAgreement * 15,
      };
    })
    .filter(
      (candidate) =>
        candidate.repeatedFamilies >= 1 &&
        candidate.crossFamilySuffixSupport >= 2,
    )
    .sort(
      (left, right) =>
        right.score - left.score || right.variantWidth - left.variantWidth,
    );
  const best = candidates[0];
  const runnerUp = candidates[1];
  if (!best || runnerUp?.score === best.score) return null;
  return best;
}

function numericRows(
  entries: SkuContextEntry[],
  skuWidth: number,
  variantWidth: number,
): NumericRow[] {
  return entries
    .map((entry) => {
      const sku = normalize(entry.sku);
      if (!/^\d+$/.test(sku) || sku.length !== skuWidth) return null;
      const family = sku.slice(0, -variantWidth);
      return {
        entry,
        sku,
        family,
        familyNumber: BigInt(family),
        suffix: sku.slice(-variantWidth),
      };
    })
    .filter((row): row is NumericRow => row !== null);
}

/** Select one supported arithmetic family progression. Step-one sequences
 * need two families; wider steps need three. Competing equal-length runs are
 * ambiguous and fail closed. */
function chooseFamilyProgression(rows: NumericRow[]): FamilyProgression | null {
  const families = [...new Set(rows.map((row) => row.familyNumber))].sort(
    compareBigInt,
  );
  if (families.length < 2) return null;

  const steps = new Set<bigint>();
  for (let index = 1; index < families.length; index += 1) {
    const step = families[index] - families[index - 1];
    if (step > 0n) steps.add(step);
  }
  const progressions: Array<{ families: bigint[]; step: bigint }> = [];
  for (const step of steps) {
    let current: bigint[] = [families[0]];
    for (let index = 1; index < families.length; index += 1) {
      if (families[index] - families[index - 1] === step) {
        current.push(families[index]);
      } else {
        if (current.length >= (step === 1n ? 2 : 3)) {
          progressions.push({ families: current, step });
        }
        current = [families[index]];
      }
    }
    if (current.length >= (step === 1n ? 2 : 3)) {
      progressions.push({ families: current, step });
    }
  }
  progressions.sort(
    (left, right) =>
      right.families.length - left.families.length ||
      compareBigInt(left.step, right.step),
  );
  const best = progressions[0];
  if (
    !best ||
    progressions[1]?.families.length === best.families.length
  ) {
    return null;
  }
  const selected = new Set(best.families);
  return {
    rows: rows.filter((row) => selected.has(row.familyNumber)),
    step: best.step,
  };
}

type VariantSuffixChoice =
  | { suffix: string; support: number; basis: CatalogVariantBasis }
  | CatalogRecommendationRefusal;

function chooseVariantSuffix(
  rows: NumericRow[],
  variant: string | null | undefined,
): VariantSuffixChoice {
  const requestedVariant = normalize(variant);
  const exactVariantRows = requestedVariant
    ? rows.filter((row) => normalize(row.entry.variant) === requestedVariant)
    : [];
  // The catalog's most common suffix is the answer to a DIFFERENT variant.
  // Reusing it here would hand two variant labels the same suffix, which is
  // the collision the merchant asked us to avoid, not a low-confidence guess.
  if (requestedVariant && exactVariantRows.length === 0) {
    return refuse("unsupported_variant");
  }
  const source = exactVariantRows.length > 0 ? exactVariantRows : rows;
  const familiesBySuffix = new Map<string, Set<string>>();
  for (const row of source) {
    const families = familiesBySuffix.get(row.suffix) ?? new Set<string>();
    families.add(row.family);
    familiesBySuffix.set(row.suffix, families);
  }
  const ranked = [...familiesBySuffix.entries()].sort(
    ([leftSuffix, leftFamilies], [rightSuffix, rightFamilies]) =>
      rightFamilies.size - leftFamilies.size ||
      leftSuffix.localeCompare(rightSuffix, undefined, { numeric: true }),
  );
  const best = ranked[0];
  if (!best) return refuse("no_supported_pattern");
  return {
    suffix: best[0],
    support: best[1].size,
    basis: exactVariantRows.length ? "exact_catalog_match" : "catalog_default",
  };
}

function confidenceFor(
  familySupport: number,
  suffixSupport: number,
): SkuSuggestionConfidence {
  if (familySupport >= 2 && suffixSupport >= 3) return "high";
  if (familySupport >= 2 && suffixSupport >= 2) return "medium";
  return "low";
}

function numericRecommendation(
  context: SkuContextEntry[],
  input: CatalogRecommendationInput,
  decided?: CategoryScopeDecision,
): CatalogRecommendationResult {
  const scope = scopedEntries(context, input, decided);
  if (scope.decision.outcome === "ambiguous") {
    return refuseScope(scope.decision);
  }
  const scoped = scope.entries;
  const shape = inferNumericShape(scoped);
  if (!shape) return refuse("no_supported_pattern");

  const allEntries = distinctEntries(context);
  const allNumeric = numericRows(
    allEntries,
    shape.skuWidth,
    shape.variantWidth,
  );
  const scopedNumeric = numericRows(
    scoped,
    shape.skuWidth,
    shape.variantWidth,
  );
  const similar = similarEntries(
    scopedNumeric.map((row) => row.entry),
    input.name,
  );
  const similarSkus = new Set(similar.map((entry) => normalize(entry.sku)));
  const relevantNumeric = scopedNumeric.filter((row) =>
    similarSkus.has(row.sku),
  );
  const progression = chooseFamilyProgression(
    relevantNumeric.length >= 2 ? relevantNumeric : scopedNumeric,
  );
  if (!progression) return refuse("no_supported_pattern");

  const variant = chooseVariantSuffix(scopedNumeric, input.variant);
  if ("outcome" in variant) return variant;
  const familyWidth = shape.skuWidth - shape.variantWidth;
  const maxFamily = 10n ** BigInt(familyWidth) - 1n;
  const highestAnchor = maxBigInt(
    progression.rows.map((row) => row.familyNumber),
  );
  if (highestAnchor === null) return refuse("no_supported_pattern");

  const usedFamilies = new Set(allNumeric.map((row) => row.familyNumber));
  const taken = new Set(allEntries.map((entry) => normalize(entry.sku)));
  let nextFamily = highestAnchor + progression.step;
  let attempts = 0;
  const candidates: string[] = [];
  while (
    candidates.length < MAX_CANDIDATES &&
    attempts < MAX_CANDIDATE_ATTEMPTS &&
    nextFamily <= maxFamily
  ) {
    attempts += 1;
    if (!usedFamilies.has(nextFamily)) {
      const family = nextFamily.toString().padStart(familyWidth, "0");
      const sku = `${family}${variant.suffix}`;
      if (!taken.has(sku)) candidates.push(sku);
    }
    nextFamily += progression.step;
  }
  if (candidates.length === 0) return refuse("namespace_exhausted");

  const anchorFamilies = [
    ...new Set(progression.rows.map((row) => row.family)),
  ].sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true }),
  );
  const familySupport = anchorFamilies.length;
  // Report the first few families and say how many there are. A long
  // progression would otherwise put hundreds of six-digit codes in BOTH the
  // rule array and the prose, inside a response with a hard token limit.
  const reportedFamilies = anchorFamilies.slice(0, MAX_ANCHOR_FAMILIES);
  const familyList =
    familySupport > reportedFamilies.length
      ? `${reportedFamilies.join(", ")}, \u2026 (${familySupport} families)`
      : reportedFamilies.join(", ");
  const variantExplanation = `${variant.suffix} is supported by the scoped catalog for this variant basis.`;
  const convention = truncateByCodePoints(
    `${shape.skuWidth}-digit catalog SKUs use a ${familyWidth}-digit ` +
      `product-family block and ${shape.variantWidth}-digit variant suffix. ` +
      `The supported family progression is ${familyList} ` +
      `(step ${progression.step.toString()}), so ` +
      `${candidates[0].slice(0, -shape.variantWidth)} is the next unused family. ` +
      variantExplanation,
    MAX_CONVENTION_CHARS,
  );

  return {
    outcome: "recommended",
    candidate: {
      sku: candidates[0],
      convention,
      alternates: candidates.slice(1, 4),
      confidence: confidenceFor(familySupport, variant.support),
    },
    candidates,
    assignmentReady: true,
    rule: {
      format: "numeric_family",
      supportCount: progression.rows.length,
      supportingRows: progression.rows.length,
      skuWidth: shape.skuWidth,
      familyWidth,
      familySupport,
      familyStep: progression.step.toString(),
      variantWidth: shape.variantWidth,
      variantSuffix: variant.suffix,
      variantBasis: variant.basis,
      anchorFamilies: reportedFamilies,
    },
  };
}

function trailingSequenceRecommendation(
  context: SkuContextEntry[],
  input: CatalogRecommendationInput,
  decided?: CategoryScopeDecision,
): CatalogRecommendationResult {
  const scope = scopedEntries(context, input, decided);
  if (scope.decision.outcome === "ambiguous") {
    return refuseScope(scope.decision);
  }
  const parsed = scope.entries
    .map((entry) => {
      const sku = normalize(entry.sku);
      const match = sku.match(/^(.*\D)(\d+)$/);
      return match
        ? {
            entry,
            prefix: match[1],
            width: match[2].length,
            value: BigInt(match[2]),
          }
        : null;
    })
    .filter(
      (
        row,
      ): row is {
        entry: SkuContextEntry;
        prefix: string;
        width: number;
        value: bigint;
      } => row !== null,
    );
  const grouped = new Map<string, typeof parsed>();
  for (const row of parsed) {
    const key = `${row.prefix}\0${row.width}`;
    const values = grouped.get(key) ?? [];
    values.push(row);
    grouped.set(key, values);
  }
  const requestNameWords = words(input.name);
  const rankedGroups = [...grouped.entries()]
    .map(([key, values]) => ({
      key,
      values,
      nameSupport: values.filter(
        ({ entry }) => overlap(requestNameWords, words(entry.name)) > 0,
      ).length,
    }))
    .sort(
      (left, right) =>
        right.nameSupport - left.nameSupport ||
        right.values.length - left.values.length ||
        left.key.localeCompare(right.key, undefined, { numeric: true }),
    );
  const group = rankedGroups[0];
  const runnerUp = rankedGroups[1];
  if (
    !group ||
    group.values.length < 3 ||
    (runnerUp &&
      (group.nameSupport === 0 ||
        runnerUp.nameSupport === group.nameSupport))
  ) {
    return refuse("no_supported_pattern");
  }

  const requestedVariant = normalize(input.variant);
  const representedVariants = new Set(
    group.values
      .map((row) => normalize(row.entry.variant))
      .filter(Boolean),
  );
  const exactVariantSupport = requestedVariant
    ? group.values.filter(
        (row) => normalize(row.entry.variant) === requestedVariant,
      ).length
    : 0;
  if (
    requestedVariant &&
    (exactVariantSupport === 0 ||
      representedVariants.size !== 1 ||
      !representedVariants.has(requestedVariant))
  ) {
    // A trailing sequence has no suffix dimension, so one sequence can encode
    // exactly one variant label. Any other shape would hand two labels the
    // same next value.
    return refuse("unsupported_variant");
  }

  const [prefix, widthText] = group.key.split("\0");
  const width = Number(widthText);
  const maxValue = 10n ** BigInt(width) - 1n;
  const highest = maxBigInt(group.values.map((row) => row.value));
  if (highest === null) return refuse("no_supported_pattern");

  const taken = new Set(
    distinctEntries(context).map((entry) => normalize(entry.sku)),
  );
  let next = highest + 1n;
  let attempts = 0;
  const candidates: string[] = [];
  while (
    candidates.length < MAX_CANDIDATES &&
    attempts < MAX_CANDIDATE_ATTEMPTS &&
    next <= maxValue
  ) {
    attempts += 1;
    const sku = `${prefix}${next.toString().padStart(width, "0")}`;
    if (!taken.has(sku)) candidates.push(sku);
    next += 1n;
  }
  if (candidates.length === 0) return refuse("namespace_exhausted");

  const variantBasis: CatalogVariantBasis = requestedVariant
    ? "exact_catalog_match"
    : "catalog_default";
  return {
    outcome: "recommended",
    candidate: {
      sku: candidates[0],
      // Same bound as the numeric arm: the prefix is merchant data, so its
      // length is not ours to assume.
      convention: truncateByCodePoints(
        `The closest scoped catalog matches use the ` +
          `${prefix}${"0".repeat(width)} sequence. ${candidates[0]} is the ` +
          `next unused value in that bounded sequence.`,
        MAX_CONVENTION_CHARS,
      ),
      alternates: candidates.slice(1, 4),
      confidence: group.values.length >= 3 ? "high" : "medium",
    },
    candidates,
    assignmentReady: true,
    rule: {
      format: "trailing_sequence",
      supportCount: group.values.length,
      supportingRows: group.values.length,
      skuWidth: prefix.length + width,
      variantBasis,
      sequencePrefix: prefix,
    },
  };
}

/**
 * Derive a reproducible SKU candidate exclusively from the merchant's own
 * catalog. Product categories and suffix meanings are never hardcoded.
 * Unsupported or ambiguous hypotheses fail closed with a named reason, so the
 * caller can tell the merchant what to supply instead of only that nothing
 * came back.
 */
export function recommendSkuFromCatalog(
  context: SkuContextEntry[],
  input: CatalogRecommendationInput,
  decided?: CategoryScopeDecision,
): CatalogRecommendationResult {
  const numeric = numericRecommendation(context, input, decided);
  if (numeric.outcome === "recommended") return numeric;
  // Both arms derive the same scope from the same rows, so an unproven scope is
  // unproven for the trailing arm too and running it would only cost time. That
  // covers a tie the rows could not resolve as well, and returning the numeric
  // arm's refusal keeps the tied labels it named.
  if (isScopeRefusalReason(numeric.reason)) return numeric;
  const trailing = trailingSequenceRecommendation(context, input, decided);
  if (trailing.outcome === "recommended") return trailing;
  return REFUSAL_PRECEDENCE.indexOf(numeric.reason) <=
    REFUSAL_PRECEDENCE.indexOf(trailing.reason)
    ? numeric
    : trailing;
}
