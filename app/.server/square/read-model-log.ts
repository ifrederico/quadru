// -----------------------------------------------------------------------
// The Square read model's structured log sink, in one place.
//
// Every write into the cached Square catalog is ordered against what is already
// stored (to-do.md P2-6.1), and a write this process refuses because a NEWER
// revision is cached is reported here: stale ITEM and stale CATEGORY skips from
// the refresh engine (refresh.ts), stale per-location INVENTORY skips from BOTH
// the refresh and the webhook merge (inventory.ts). A skip is the ordering
// guard working, but a shop producing them constantly means two writers are
// fighting and that is worth seeing.
//
// Both writers emit through this module rather than each typing the payload
// out, which is how the two stale-inventory lines stay the SAME line: same
// `type`, same `outcome`, same fields, and (through createLogSink) the `level`
// every alert query in docs/monitoring.md selects on.
//
// Its own module, not an export of either writer: refresh.ts imports
// inventory.ts, and the test suites that mock one of those modules must not
// have to know that the other one gets its logger from it.
// -----------------------------------------------------------------------

import { createLogSink } from "../log-sink";

/** Structured sink for every `type: "square-read-model"` line. */
export const logSquareReadModel = createLogSink("square-read-model");

/**
 * A per-location inventory write this process refused because a NEWER
 * calculated_at for the same location is already cached (to-do.md P2-6.1).
 * Deliberately noisy-by-default.
 */
export function logStaleInventorySkip(params: {
  shop: string;
  squareVariationId: string;
  locationIds: string[];
}): void {
  logSquareReadModel({ outcome: "stale-inventory-skipped", ...params });
}
