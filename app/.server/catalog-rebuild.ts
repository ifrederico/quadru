// -----------------------------------------------------------------------
// Enqueue side of the durable cold-catalog rebuild (to-do.md P2-8.3).
//
// Kept separate from the handler (catalog-rebuild-job.ts) and from
// catalog-compare.ts so the read path (catalog-compare → enqueueCatalogRebuild)
// does not form an import cycle with the handler (which imports catalog-compare
// to store the fresh sweep). This module only touches the queue.
//
// A rebuild refreshes the LOCAL Shopify snapshot. It performs no inventory
// write, so it is not consent-gated. The worker applies the billing gate before
// it reads Shopify.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import { enqueueExclusiveSyncJob } from "./sync-jobs";

export const CATALOG_REBUILD_JOB = "CATALOG_REBUILD" as const;

// -----------------------------------------------------------------------
// Failure cooldown (to-do.md P2-10.5)
//
// THIS CONSTANT EXISTS TO MAKE A PERPETUAL CRAWL LOOP IMPOSSIBLE, not unlikely.
//
// The loop, traced end to end, because none of the individual steps look wrong:
//
//   1. A rebuild is enqueued after paid authentication and from the Catalog
//      page. It runs when the local snapshot or Sidekick index looks stale.
//   2. The job crawls up to SWEEP_MAX_PAGES throttled Admin pages (minutes, and
//      directly proportional to that constant), writes a multi-MB snapshot, and
//      finishes by flipping the Sidekick index.
//   3. If ANY of that fails, the durable queue retries it DEFAULT_MAX_ATTEMPTS
//      times (each retry re-running the whole crawl) and then dead-letters.
//   4. A DEAD_LETTER row does not hold the admission slot, and the idempotency
//      key is timestamped, so nothing about that row stops the next enqueue.
//   5. Meanwhile the staleness signals that triggered step 1 are written by the
//      work that just failed: SidekickReadState.shopifySweptAt is only advanced
//      inside the flip transaction, and ShopifyCatalogSnapshot is only written by
//      a completed crawl. A failure therefore leaves the trigger PERMANENTLY
//      armed.
//   6. So the next page load goes back to step 1. Forever, for that shop,
//      spending the merchant's Admin API budget on work that cannot converge.
//
// The structural property that breaks it: the re-crawl decision must consult
// when the rebuild was last ATTEMPTED, not only when it last SUCCEEDED. The
// durable job row already IS that attempt record: it is written by the queue, on
// every outcome, for every failure mode, so the gate reads it rather than
// adding a second copy of the same timestamp to SidekickReadState that would
// then have to be kept in agreement with it.
//
// One hour, and the two bounds that pick it:
//   - It must exceed the staleness TTLs that arm the trigger, or it changes
//     nothing: SHOPIFY_FRESH_MS (the Sidekick sweep cooldown) is 20 minutes and
//     SWEEP_TTL_MS (the catalog snapshot's) is in the same range. A cooldown at
//     or under those would still let a wedged shop re-crawl on its normal TTL.
//   - It must stay short enough that a shop whose failure was transient (a
//     provider outage, a deploy that restarted the worker mid-flip) heals with
//     no operator involved. An hour bounds a permanently broken shop to roughly
//     one crawl cycle per hour instead of one per page load, which is the whole
//     point, while still self-repairing within an hour of the cause going away.
//
// What it deliberately does NOT do: gate on shopifyComplete or on any other
// "did the last run produce good data" flag. That flag is false FOREVER for any
// shop above SWEEP_VARIANT_CEILING, and gating on it is what produced an
// enqueue-per-page-load bug once already. This gate only ever asks the queue
// whether the last attempt failed and how long ago.
// -----------------------------------------------------------------------
export const CATALOG_REBUILD_FAILURE_COOLDOWN_MS = 60 * 60 * 1_000;

export interface CatalogRebuildEnqueueResult {
  id: string;
  /** True when a rebuild was already queued/running and this call reused it
   *  rather than queuing a second crawl. */
  isDuplicate: boolean;
  /** True when nothing was queued because this shop's last rebuild DIED within
   *  CATALOG_REBUILD_FAILURE_COOLDOWN_MS. `id` is that dead-lettered job. */
  deferredByRecentFailure: boolean;
}

/**
 * Queue a durable rebuild of the shop's Shopify catalog snapshot, deduplicated
 * against any rebuild already in flight. A completed rebuild leaves a terminal
 * row behind, so the idempotency key is timestamped (a constant key would make
 * the SECOND-ever rebuild collide with the first completed row and never run);
 * the active-job guard is what actually prevents concurrent crawls.
 *
 * Each caller fires after billing or from a paid page. No caller awaits the
 * outcome. This function is the one choke point for each rebuild request.
 * That is why the failure cooldown lives here rather than in either caller: it
 * covers the Sidekick refresh path and the Catalog page path with a single rule,
 * and it covers a crawl that never reached the flip exactly as well as a flip
 * that timed out.
 */
export async function enqueueCatalogRebuild(
  shop: string,
  now: () => Date = () => new Date(),
  db = prisma,
): Promise<CatalogRebuildEnqueueResult> {
  const { job, isDuplicate, blockedByFailureCooldown } =
    await enqueueExclusiveSyncJob(
      {
        type: CATALOG_REBUILD_JOB,
        shop,
        idempotencyKey: `catalog-rebuild:${now().getTime()}`,
      },
      db,
      {
        failureCooldownMs: CATALOG_REBUILD_FAILURE_COOLDOWN_MS,
        now,
      },
    );
  return {
    id: job.id,
    isDuplicate,
    deferredByRecentFailure: blockedByFailureCooldown,
  };
}
