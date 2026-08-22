export interface SidekickRepairStatus {
  status: string;
  sample_truncated?: boolean;
  freshness?: {
    shopify?: {
      complete?: boolean;
      fresh?: boolean;
    };
    square?: {
      connected?: boolean;
      complete?: boolean;
      fresh?: boolean;
    };
  };
}

/** Stale or incomplete source data can be repaired by refreshing the
 * persisted index. A complete catalog that exceeds the bounded recommendation
 * sample cannot, so repeatedly rebuilding it would only create a repair loop. */
export function sidekickResultNeedsRepair(
  result: SidekickRepairStatus,
): boolean {
  if (result.status !== "stale" && result.status !== "insufficient_data") {
    return false;
  }
  if (result.sample_truncated !== true) return true;

  // Truncation overwrites the public result status with insufficient_data.
  // Inspect the underlying source metadata so a simultaneously stale or
  // incomplete large catalog still repairs. Missing metadata also fails safe
  // toward repair instead of leaving the index stuck.
  const shopify = result.freshness?.shopify;
  if (!shopify || shopify.complete !== true || shopify.fresh !== true) {
    return true;
  }
  const square = result.freshness?.square;
  if (!square) return true;
  return (
    square.connected === true &&
    (square.complete !== true || square.fresh !== true)
  );
}
