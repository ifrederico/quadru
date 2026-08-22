// -----------------------------------------------------------------------
// One constant, deliberately in a module of its own.
//
// Two places have to agree on when a SyncLock is stale: the reconciliation
// path that STEALS such a lock (shopify/inventory-sync.ts) and the operational
// counter that reports how many exist right now (operational-metrics.ts, alert
// L9, which feeds step 3 of the containment procedure in docs/deployment.md).
// A gauge whose definition of "stale" differs from the code that acts on it
// would page for locks the app was about to steal by itself.
//
// It cannot simply be exported from inventory-sync.ts: that module imports
// shopify.server, and the counters are read by /readyz — a readiness probe
// must not drag the Shopify app object (and its environment requirements) in
// behind it.
// -----------------------------------------------------------------------

/** Same staleness discipline as RefreshLock/STALE_LOCK_MS in
 *  app/.server/square/refresh.ts — a lock older than this is presumed to
 *  belong to a dead process (crash, restart) rather than a real long-running
 *  reconciliation, and is safe to steal. */
export const STALE_SYNC_LOCK_MS = 20 * 60 * 1000;
