/**
 * A CONSERVATIVE ESTIMATE of what a tokenizer can charge for a string, plus the
 * code-point-safe truncation the producers need to stay under it (to-do.md
 * retired item: Sidekick scale and response limits).
 *
 * Still called an ESTIMATE, because the exact tokenizer behind Shopify's
 * 4,000-token app-data limit is not public and nothing here can name it. What
 * the number itself is, though, is no longer a guess: it is the UTF-8 byte
 * length, which is a PROVABLE upper bound for every byte-level BPE tokenizer in
 * use (GPT / Claude / Llama family). Those tokenizers tokenize the UTF-8 bytes,
 * every token covers at least one byte, so a string of N bytes can never encode
 * to more than N tokens. The direction is the one a hard platform limit needs.
 *
 * It replaces a per-character heuristic that charged ASCII alphanumerics half a
 * token each on the theory that "two characters per token is the densest a BPE
 * merge table gets on ordinary English text". That is true of ordinary English
 * text and false of the data this app actually ships: high-entropy SKU strings
 * have no merges to find, so cl100k_base charges them a token per character and
 * the old estimate came in at HALF the real count ('a0z9A0Z9' repeated: 16
 * estimated, 32 real). A bound that is only a bound on prose is not a bound.
 *
 * The independent byte ceiling (`SIDEKICK_RESPONSE_BYTE_LIMIT`) stays. The two
 * numbers are now within a constant factor of each other on ASCII, but they are
 * still derived differently — one from the tokenizer's mechanics, one from
 * "a huge payload is a problem whatever it is made of" — and a payload has to
 * pass both. tests/token-budget.test.ts holds the bound to real tokenizers
 * (cl100k_base and o200k_base) rather than to this comment.
 */

const UTF8 = new TextEncoder();

/**
 * An upper bound on the tokens `text` can cost: its UTF-8 byte length.
 *
 * Every token a byte-level BPE tokenizer emits covers at least one byte of the
 * input, so the byte count bounds the token count from above with no
 * assumptions about the merge table, the vocabulary size, or the language.
 * Tight for high-entropy ASCII (where real tokenizers do charge ~1 token per
 * character) and loose for prose and CJK, which is the correct direction to be
 * wrong in.
 */
export function estimateTokens(text: string): number {
  return UTF8.encode(text).length;
}

/**
 * Truncate to at most `limit` CODE POINTS. `String.prototype.slice` counts
 * UTF-16 units, so it can cut an astral character in half and leave a lone
 * surrogate — which is not valid UTF-8 and reaches the caller as U+FFFD after a
 * JSON round trip.
 *
 * Code points, not grapheme clusters: a ZWJ emoji sequence can still be cut
 * into valid-but-different emoji. `Intl.Segmenter` is the fix if that ever
 * matters; nothing here depends on it.
 */
export function truncateByCodePoints(text: string, limit: number): string {
  if (limit <= 0) return "";
  const points = [...text];
  return points.length <= limit ? text : points.slice(0, limit).join("");
}

/** How many code points `text` has, for callers comparing against a limit. */
export function countCodePoints(text: string): number {
  return [...text].length;
}
