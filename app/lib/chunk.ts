/**
 * Split a list into fixed-size batches, preserving order.
 *
 * Four modules had a byte-identical private copy of this (the two read-only
 * audit adapters, the idempotency-repair verifier and the inventory sync
 * engine), which is three copies too many for eight lines with no policy in
 * them: the batch SIZE is the interesting decision and it stays at each call
 * site, where the reason for that particular number is written down.
 *
 * A size of zero or less would loop forever, so it is clamped to one.
 */
export function chunk<T>(items: T[], size: number): T[][] {
  const step = Math.max(1, Math.floor(size));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += step) {
    chunks.push(items.slice(i, i + step));
  }
  return chunks;
}
