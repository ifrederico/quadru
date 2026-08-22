// -----------------------------------------------------------------------
// Handler for the durable cold-catalog rebuild (to-do.md P2-8.3).
//
// A cold Catalog/Home page load used to crawl the whole Shopify catalog INSIDE
// the request (getVariantSweep → sweepShopifyVariants). That crawl now runs
// HERE, on the worker, off the interactive process's provider budget:
//
//   1. re-crawl the whole variant sweep with the worker's admin client,
//   2. PERSIST it as the shop's durable ShopifyCatalogSnapshot (so the next cold
//      request serves it without any Admin API call), and
//   3. push it into the shared in-memory sweep cache and rebuild the Sidekick
//      Shopify index off the same crawl (one sweep feeds all three).
//
// A rebuild only refreshes the LOCAL snapshot. It writes nothing to Shopify or
// Square. It is not consent-gated, but it requires confirmed billing. Failures
// use the durable queue retry policy. Cold requests keep serving the last
// snapshot.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import { storeFreshSweep, sweepCacheRetention } from "./catalog-compare";
import { CATALOG_REBUILD_JOB } from "./catalog-rebuild";
import { persistShopifyCatalogSnapshot } from "./catalog-snapshot";
import {
  replaceSidekickShopifyIndex,
  type SidekickIndexRebuildTiming,
} from "./sidekick-read-model";
import {
  sweepShopifyVariants,
  type SweepShopifyVariantsOptions,
  type VariantSweep,
} from "./shopify-products";
import { registerSyncJobHandler, type SyncJobContext } from "./sync-jobs";
import {
  backgroundBillingDecision,
  type BackgroundBillingDecision,
} from "./shopify/background-billing";
import {
  SYNC_JOB_DRAIN_LOOP,
  markWorkerLoopProgress,
} from "./worker-heartbeat";

/**
 * The `type` tag the three capacity lines below carry.
 *
 * They travel through the sync-job worker's sink, which stamps every record
 * `sync-job-worker` — so without this they are indistinguishable from queue
 * plumbing, and pulling the ceiling telemetry back out means matching on three
 * event names across a month of drain chatter. The sink spreads the record
 * AFTER its own defaults, so naming `type` here overrides it cleanly and the
 * ceiling-decision runbook's query becomes one field.
 */
const CATALOG_REBUILD_LOG_TYPE = "catalog-rebuild";

export interface CatalogRebuildJobDeps {
  /** Automatic provider reads require a confirmed Shopify plan. */
  billingDecision?: (shop: string) => Promise<BackgroundBillingDecision>;
  /** Crawl the whole variant sweep. Injected in tests; defaults to the real
   *  authenticated Admin crawl. */
  sweep?: (
    shop: string,
    options?: SweepShopifyVariantsOptions,
  ) => Promise<VariantSweep>;
  /** Is the shop still installed? Injected in tests; defaults to the same
   *  Session-row probe the Sidekick index flip uses. */
  isShopInstalled?: (shop: string) => Promise<boolean>;
  persistSnapshot?: typeof persistShopifyCatalogSnapshot;
  storeSweep?: typeof storeFreshSweep;
  rebuildSidekickIndex?: typeof replaceSidekickShopifyIndex;
  now?: () => Date;
  /** Monotonic milliseconds for DURATIONS, separate from `now` on purpose: a
   *  wall clock can step backwards under NTP and would then report a negative
   *  crawl. Injected in tests so a duration can be asserted without sleeping. */
  monotonicMs?: () => number;
  /** Resident set size in bytes. Injected in tests; a real process's RSS is not
   *  a number an assertion can pin. */
  rssBytes?: () => number;
  /** What the in-memory sweep cache is retaining right now. Injected in tests;
   *  defaults to the real module-level map in catalog-compare.ts. */
  cacheRetention?: () => { shops: number; variants: number };
  /** Stamp the worker loop's progress heartbeat. Injected in tests. */
  markLoopProgress?: (loop: string, nowMs: number) => void;
}

async function defaultSweep(
  shop: string,
  options?: SweepShopifyVariantsOptions,
): Promise<VariantSweep> {
  const { admin } = await unauthenticated.admin(shop);
  return sweepShopifyVariants(admin, options);
}

/**
 * Is this shop still installed? The Session row is the predicate, because that
 * is the row app/uninstalled's teardown deletes and the one
 * replaceSidekickShopifyIndex's flip already reads (sidekick-read-model.ts).
 */
async function defaultIsShopInstalled(shop: string): Promise<boolean> {
  const installed = await prisma.session.findFirst({
    where: { shop },
    select: { id: true },
  });
  return installed !== null;
}

/**
 * How many variants this rebuild covered, said honestly.
 *
 * A complete sweep is just its own count. A partial one needs the denominator
 * Shopify reported for the whole store ("5,000 of 41,320"), because a bare
 * count that stopped at the cap reads as if it were the whole catalog. When the
 * store did not answer with a count, or answered with a lower bound rather than
 * an exact total, say partial without inventing a number.
 */
function describeSweepSize(sweep: VariantSweep): string {
  const crawled = sweep.variants.length;
  const noun = crawled === 1 ? "variant" : "variants";
  if (!sweep.partial) return `${crawled} ${noun}`;

  const expected = sweep.expectedVariants ?? null;
  const exact = sweep.expectedVariantsPrecision === "EXACT";
  if (expected === null || !exact) return `${crawled} ${noun}, partial`;
  return `${crawled} of ${expected} ${noun}`;
}

/**
 * Run one catalog rebuild: crawl, persist the durable snapshot, then refresh the
 * in-memory cache and the Sidekick index off the same crawl.
 *
 * `snapshotAt` is stamped BEFORE the crawl — snapshot semantics: it dates when
 * the data was read, and the persist is monotonic on it, so a slower older
 * rebuild can never clobber a newer snapshot.
 */
export async function runCatalogRebuildJob(
  context: SyncJobContext,
  deps: CatalogRebuildJobDeps = {},
): Promise<void> {
  const sweep = deps.sweep ?? defaultSweep;
  const isShopInstalled = deps.isShopInstalled ?? defaultIsShopInstalled;
  const persistSnapshot = deps.persistSnapshot ?? persistShopifyCatalogSnapshot;
  const storeSweep = deps.storeSweep ?? storeFreshSweep;
  const rebuildSidekickIndex =
    deps.rebuildSidekickIndex ?? replaceSidekickShopifyIndex;
  const now = deps.now ?? (() => new Date());
  const monotonicMs = deps.monotonicMs ?? (() => performance.now());
  const rssBytes = deps.rssBytes ?? (() => process.memoryUsage.rss());
  const cacheRetention = deps.cacheRetention ?? sweepCacheRetention;
  const markLoopProgress = deps.markLoopProgress ?? markWorkerLoopProgress;
  const checkBilling = deps.billingDecision ?? backgroundBillingDecision;
  const { job, log } = context;

  const billing = await checkBilling(job.shop);
  if (billing !== "allowed") {
    log({
      type: CATALOG_REBUILD_LOG_TYPE,
      event: "catalog-rebuild-billing-paused",
      jobId: job.id,
      shop: job.shop,
      billing,
    });
    return;
  }

  // Sampled, not continuous: four points around the phases that allocate (after
  // the crawl builds the row array, after the snapshot serializes it, after the
  // index rebuild stages it). A sampling profiler would be more accurate and is
  // not worth a dependency; what this has to answer is "did a full-ceiling
  // rebuild come near the box's memory", and four samples answer that.
  let peakRssBytes = rssBytes();
  const sampleRss = () => {
    const rss = rssBytes();
    if (rss > peakRssBytes) peakRssBytes = rss;
  };

  await context.reportProgress({
    message: "Rebuilding the Shopify catalog snapshot…",
  });

  // -------------------------------------------------------------------
  // WHY THE MEASUREMENTS ARE ACCUMULATED IN OUTER `let`s AND EMITTED FROM A
  // catch (to-do.md P2-10.5).
  //
  // crawlMs, persistMs, stageMs, flipMs, snapshotBytes and peakRssBytes used to
  // exist only as arguments to the catalog-rebuild-completed line at the bottom
  // of this function, so a rebuild that THREW produced no measurement at all.
  // That is exactly backwards, and this branch already fixed the same shape once
  // by moving expectedVariants onto the page-0 callback: the stores these numbers
  // exist to size are the ones whose rebuild is most likely to fail, so holding a
  // measurement until the end loses it on precisely the runs that would have
  // moved the constant.
  //
  // The concrete case: the flip exceeds SIDEKICK_FLIP_TIMEOUT_MS, P2028
  // propagates out of replaceSidekickShopifyIndex, the job retries and
  // dead-letters, CATALOG_REBUILD_FAILURE_COOLDOWN_MS parks the shop for an hour,
  // and NOTHING is logged. flipMs, documented as the answer to "does the flip
  // fit its budget, whose overrun is a perpetual crawl loop rather than one
  // failure", was unobservable in the overrun case, which is the only case it
  // was written for.
  //
  // So: every phase records into these before the next one starts, and the catch
  // emits whatever was reached plus the phase that failed, then rethrows so the
  // durable queue's retry/dead-letter behaviour is completely unchanged.
  let phase: "crawl" | "persist" | "flip" = "crawl";
  let crawlMs: number | null = null;
  let persistMs: number | null = null;
  let indexTiming: SidekickIndexRebuildTiming | null = null;
  let snapshotBytes: number | null = null;
  let variantsCrawled: number | null = null;

  /** The capacity block, identical on the success and failure lines so one query
   *  can read both. Kept as a function rather than duplicated, because a failure
   *  line that drifted from the completed line would be worse than no failure
   *  line: it would look comparable and not be. */
  const measurements = () => ({
    crawlMs: crawlMs === null ? null : Math.round(crawlMs),
    persistMs: persistMs === null ? null : Math.round(persistMs),
    // stageMs/flipMs come back through replaceSidekickShopifyIndex's onTiming
    // callback, which it invokes from its own finally, so they are present even
    // when the flip is the thing that threw. Both null means the index step never
    // got as far as opening the flip transaction (it threw while staging).
    stageMs:
      indexTiming === null ? null : Math.round(indexTiming.stageMs),
    flipMs: indexTiming === null ? null : Math.round(indexTiming.flipMs),
    snapshotBytes,
    peakRssBytes,
    variants: variantsCrawled,
  });

  try {
    const snapshotAt = now();
    const crawlStartedAt = monotonicMs();
    const result = await sweep(job.shop, {
      onPage: (progress) => {
        // A SWEEP_MAX_PAGES crawl is minutes long, paced by Shopify's cost-bucket
        // restore, and grows directly with that constant. Without this stamp the
        // sync-job drain looks like ONE in-flight pass for the whole crawl, which
        // trips WORKER_MAX_IN_FLIGHT_MS, marks the loop stale, turns /readyz red,
        // and can fail a deploy, for a crawl that is succeeding. Stamping per page
        // makes it read as progress instead, at any ceiling.
        markLoopProgress(SYNC_JOB_DRAIN_LOOP, now().getTime());
        // Reported the moment page 0 answers, NOT after the crawl finishes. The
        // stores this measurement exists to size are exactly the ones whose crawl
        // is most likely to fail or be truncated, and holding the number until the
        // end loses it on precisely those (to-do.md P2-10.5).
        if (progress.pageIndex !== 0) return;
        log({
          type: CATALOG_REBUILD_LOG_TYPE,
          event: "catalog-rebuild-measured",
          jobId: job.id,
          shop: job.shop,
          expectedVariants: progress.expectedVariants,
          expectedVariantsPrecision: progress.expectedVariantsPrecision,
        });
      },
    });
    crawlMs = monotonicMs() - crawlStartedAt;
    variantsCrawled = result.variants.length;
    sampleRss();

    // -------------------------------------------------------------------
    // THE SHOP CAN UNINSTALL WHILE THE CRAWL IS RUNNING.
    //
    // A full crawl is minutes long, and app/uninstalled's teardown deletes the
    // Session row but cannot cancel a handler already in flight. Without this
    // re-check the three writes below would land for a shop that no longer
    // exists: a fresh ShopifyCatalogSnapshot row recreated after teardown
    // deleted it (persistShopifyCatalogSnapshot is a raw upsert fenced only by
    // snapshotAt — it has no notion of installation), plus a warm in-process
    // sweep cache holding that shop's catalog until the TTL expires.
    //
    // The index flip is ALREADY guarded exactly this way — replaceSidekick-
    // ShopifyIndex opens its transaction with the same Session probe and
    // no-ops when the row is gone. Re-checking here makes all three side
    // effects agree on ONE liveness predicate (session presence) instead of
    // two out of three, and the probe is injectable so a test can drive the
    // uninstall without racing a real crawl.
    //
    // RETURN, do not throw: an uninstall is not a retryable failure. Throwing
    // would burn the attempt budget and dead-letter the job, which then holds
    // the shop in CATALOG_REBUILD_FAILURE_COOLDOWN_MS if it ever reinstalls.
    // A clean return completes the job with the abandonment on the record.
    if (!(await isShopInstalled(job.shop))) {
      log({
        type: CATALOG_REBUILD_LOG_TYPE,
        event: "catalog-rebuild-abandoned-uninstalled",
        jobId: job.id,
        shop: job.shop,
        attempts: job.attempts,
        // What the crawl cost before it was discarded: an uninstall mid-crawl
        // still spent the Admin API budget, and this is the only line that says so.
        variants: variantsCrawled,
        crawlMs: crawlMs === null ? null : Math.round(crawlMs),
      });
      return;
    }

    phase = "persist";
    const persistStartedAt = monotonicMs();
    const won = await persistSnapshot(job.shop, result, snapshotAt, {
      onPayloadBytes: (bytes) => {
        snapshotBytes = bytes;
      },
    });
    persistMs = monotonicMs() - persistStartedAt;
    sampleRss();
    // A slower crawl can finish after a later-started crawl. Only the winner of
    // the durable snapshotAt fence may warm this process's cache; otherwise the
    // loser would serve stale rows as fresh until the cache TTL expires.
    if (won) storeSweep(job.shop, result, snapshotAt);
    // The Sidekick index has its own generation fence keyed on snapshotAt, so it
    // is safe (and useful after a partial prior failure) to attempt this write
    // even when the durable catalog-snapshot guard rejected the crawl.
    phase = "flip";
    // The callback is the FAILURE path's copy: replaceSidekickShopifyIndex
    // invokes it from its own finally, so the numbers survive a flip that threw,
    // which is the case flipMs was added to describe and the one the return value
    // below cannot reach.
    indexTiming = await rebuildSidekickIndex(
      job.shop,
      result,
      snapshotAt,
      (timing) => {
        indexTiming = timing;
      },
    );
    sampleRss();

    await context.reportProgress({
      total: result.variants.length,
      done: result.variants.length,
      message: `Catalog snapshot refreshed (${describeSweepSize(result)}).`,
    });
    // Sampled AFTER storeSweep, so the sweep this rebuild just published is
    // counted. peakRssBytes says how much memory the process used; this says how
    // much of it the sweep cache is still holding when the rebuild ends, which is
    // the part that does not go away.
    const retained = cacheRetention();
    log({
      type: CATALOG_REBUILD_LOG_TYPE,
      event: "catalog-rebuild-completed",
      jobId: job.id,
      shop: job.shop,
      // The store's OWN variant total, which is what sizes the ceiling decision
      // (to-do.md P2-10.5). `variants` alone cannot: it saturates at the crawl cap,
      // so it reports THAT a shop is over the ceiling and never HOW FAR over.
      expectedVariants: result.expectedVariants ?? null,
      expectedVariantsPrecision: result.expectedVariantsPrecision ?? null,
      partial: result.partial,
      persisted: won,
      attempts: job.attempts,
      // The four numbers that actually decide how high SWEEP_MAX_PAGES can go
      // (to-do.md P2-10.5). Every one of them is currently an ESTIMATE in
      // app/lib/catalog-limits.ts; these lines are what turn the next revision of
      // that constant into a measurement:
      //   crawlMs:        is the crawl still inside the worker's patience, and
      //                    does it still fit the head-of-line cost it imposes on
      //                    every other SyncJob (webhook-inbox-worker.ts)?
      //   snapshotBytes:  the single-jsonb ceiling, the real binding constraint.
      //   peakRssBytes:   does one rebuild's row array plus its serialization fit?
      //   flipMs:         does the flip fit SIDEKICK_FLIP_TIMEOUT_MS, whose
      //                    overrun is a perpetual crawl loop, not one failure?
      ...measurements(),
      // What the process is RETAINING between rebuilds, on the same line as the
      // peak it contributes to. peakRssBytes alone cannot separate "this one
      // rebuild was expensive" from "eight shops' sweeps are permanently resident"
      // (app/.server/catalog-compare.ts, SWEEP_CACHE_MAX_SHOPS), and those two
      // argue for opposite next moves. cachedVariants, not just cachedShops,
      // because one shop at the ceiling costs more than seven small ones.
      cachedShops: retained.shops,
      cachedVariants: retained.variants,
    });
  } catch (error) {
    // CATCH AND RETHROW, never swallow. The durable queue's retry, backoff,
    // dead-letter and cooldown behaviour is driven entirely by this function
    // throwing, and all of it must stay exactly as it was; the only thing added
    // here is that the run leaves a measurement behind on the way out.
    const retainedOnFailure = cacheRetention();
    log({
      type: CATALOG_REBUILD_LOG_TYPE,
      // A rebuild that threw is the alert-relevant one (L11), so it says so
      // rather than inheriting the sink's info default.
      level: "error",
      event: "catalog-rebuild-failed",
      jobId: job.id,
      shop: job.shop,
      // WHICH PHASE, because the same four numbers mean different things
      // depending on where they stopped. "crawl" with a large crawlMs is a store
      // over SWEEP_MAX_PAGES' patience; "flip" with flipMs at the budget is the
      // P2028 that starts the perpetual crawl loop; "flip" with both stage and
      // flip null is a failure while staging, before the writer lock was taken.
      failedPhase: phase,
      attempts: job.attempts,
      error: error instanceof Error ? error.message : String(error),
      ...measurements(),
      cachedShops: retainedOnFailure.shops,
      cachedVariants: retainedOnFailure.variants,
    });
    throw error;
  }
}

registerSyncJobHandler(CATALOG_REBUILD_JOB, (context) =>
  runCatalogRebuildJob(context),
);
