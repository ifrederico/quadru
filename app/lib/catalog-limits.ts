// How much of a Shopify catalog one whole-store crawl can cover.
//
// These live OUTSIDE app/.server on purpose. The ceiling is merchant-facing:
// the Catalog and rule-impact pages tell the merchant which number their view
// was truncated at, and they render that in component code, which cannot import
// from a server-only module. Keeping the constants here is what stops those
// banners from going back to a hardcoded number that silently drifts from the
// real cap the next time it moves. app/.server/shopify-products.ts re-exports
// them, so server callers keep importing from where the crawl lives.

export const SWEEP_PAGE_SIZE = 250;

/** 20 pages × 250 variants = 5,000. Stores past this get `partial: true`, and
 *  the Compare page says so rather than presenting truncated counts as complete.
 *
 *  THE CEILING IS DELIBERATELY UNCHANGED, and this branch is the reason the
 *  wording is that blunt. It raised the cap to 100 pages (25,000 variants) and
 *  then spent three review rounds discovering that every serious problem the
 *  raise produced was a consequence of the 5x itself, not of any one fix: the
 *  flip transaction outran Prisma's 5s default, its lock waiters then outran
 *  THEIRS, a 20-30 minute crawl head-of-line-blocked every other shop's
 *  SyncJob, and the per-shop sweep cache turned into an unbounded multi-MB
 *  retention under MemoryMax=512M. Each fix revealed the next bound that had
 *  been sized for 5,000. So the fixes stayed and the constant went back: they
 *  are all improvements at 5,000 too, and none of them is evidence that 25,000
 *  is safe.
 *
 *  WHAT WILL MOVE IT: four fields that runCatalogRebuildJob emits on every
 *  rebuild (app/.server/catalog-rebuild-job.ts), on `catalog-rebuild-completed`
 *  when it succeeds and on `catalog-rebuild-failed`, with the phase that failed,
 *  when it does not. Read BOTH events: a store big enough to be evidence for
 *  raising this constant is a store whose rebuild is more likely to fail, so the
 *  most informative lines are on the failure event. Set the next value of this
 *  constant from real numbers in those fields, not from any paragraph here:
 *    crawlMs        : wall clock of the crawl, which is also the head-of-line
 *                     cost it imposes on every other shop's SyncJob.
 *    snapshotBytes  : the serialized jsonb payload, the real binding constraint,
 *                     because ShopifyCatalogSnapshot stores the whole sweep in
 *                     ONE column that every cold Compare read deserializes whole
 *                     (app/.server/catalog-snapshot.ts).
 *    peakRssBytes   : whether one rebuild's row array plus its serialization
 *                     plus the retained sweep cache fits the box.
 *    flipMs         : whether the flip fits SIDEKICK_FLIP_TIMEOUT_MS, whose
 *                     overrun is a perpetual crawl loop, not one failure.
 *
 *  THE 25,000 PROJECTION, KEPT BECAUSE IT IS THE ARITHMETIC THE NEXT ATTEMPT
 *  STARTS FROM, AND MARKED AS WHAT IT IS: A PROJECTION FOR A CEILING THAT HAS
 *  NOT BEEN ADOPTED. A SweepVariantRow carries two Shopify GIDs, a product
 *  title, a variant title, a SKU, a productType and TWO CDN image URLs that
 *  routinely run 150-250 characters each, which puts a serialized row at roughly
 *  500-700 bytes: about 2-3 MB at today's 5,000, and therefore about 12-18 MB at
 *  25,000, since 5x the rows is 5x the bytes. Nobody has watched a real store
 *  produce either figure. That is precisely why the constant did not move.
 *
 *  The request-latency reason for a tight cap IS genuinely gone, and that has
 *  not been un-learned: runCatalogRebuildJob is the crawl's ONE caller, on the
 *  resumable WORKER budget (to-do.md P2-8.3), and nothing crawls inside a page
 *  request any more. The Sidekick index refresh and the Catalog page reach a
 *  sweep by ENQUEUEING that same durable job and reading what it persisted. So
 *  the argument for raising this is not wrong, it is just unmeasured, and the
 *  telemetry above is what closes that gap.
 *
 *  DEMAND IS NOT CAPACITY, and conflating them is how the last raise was
 *  justified. productVariantsCount, logged as `expectedVariants`, measures
 *  DEMAND: how many variants a store actually has, so a partial sweep can say
 *  "5,000 of 41,320" instead of pretending 5,000 is the whole catalog. It says
 *  NOTHING about CAPACITY: how many variants this shape can carry. Only the four
 *  fields above answer that. A store that demands 40,000 is an argument for
 *  reading the capacity numbers, never on its own an argument for raising this.
 */
export const SWEEP_MAX_PAGES = 20;

/** How many variants one crawl can cover. The number the merchant is told when
 *  a sweep comes back partial, so the UI can never drift from the real cap. */
export const SWEEP_VARIANT_CEILING = SWEEP_PAGE_SIZE * SWEEP_MAX_PAGES;
