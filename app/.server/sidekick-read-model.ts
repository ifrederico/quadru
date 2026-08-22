import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import {
  catalogRefusalMessage,
  chooseCategoryScope,
  isScopeRefusalReason,
  normalizeCatalogText,
  recommendSkuFromCatalog,
  refuseScope,
  type CatalogRecommendationRefusal,
  type CatalogRecommendationResult,
  type CatalogRecommendationRule,
  type CategoryScopeDecision,
} from "../lib/sku-catalog-recommendation";
import { buildSkuEvidence } from "../lib/sku-evidence";
import type { SkuContextEntry, SkuSuggestion } from "../lib/sku-suggest";
import { estimateTokens, truncateByCodePoints } from "../lib/token-budget";
// Only the ENQUEUE half of the durable rebuild (P2-8.3) is imported here. The
// handler module imports this one back (for replaceSidekickShopifyIndex), so
// reaching for it instead would close an import cycle; catalog-rebuild.ts exists
// separately for exactly this reason.
import { enqueueCatalogRebuild } from "./catalog-rebuild";
import type { SweepVariantRow, VariantSweep } from "./shopify-products";

export const SIDEKICK_DEADLINE_MS = 650;
const SIDEKICK_CONTEXT_LIMIT = 2_500;
const SIDEKICK_MATCH_LIMIT = 20;
/** How many distinct category labels the scope decision will read. A shop with
 *  more labels than this is not a shop whose product type identifies a family,
 *  and the +1 probe makes the overflow DETECTABLE rather than silent: a
 *  decision taken from a truncated label space is a decision taken from
 *  evidence we know is incomplete, so it refuses. */
const CATEGORY_LABEL_LIMIT = 500;
/** How many of the store's own category labels a pure ambiguous_scope refusal
 *  offers back to the merchant. The list is a question the merchant answers by
 *  picking one, not a catalog dump: a dozen labels stay readable in a Sidekick
 *  reply and leave the rest of the response its room, and a shop with hundreds
 *  of labels is not helped by a longer list either. */
const STORE_CATEGORY_OFFER_LIMIT = 12;
/** How many (label, distinct SKU) pairs the tie rule will read for the labels
 *  that tied. Derived from the sample budget rather than invented: each side of
 *  a resolved tie can carry at most a sample's worth of distinct SKUs and still
 *  produce a recommendation, so twice the sample is the widest evidence a tie
 *  could ever be resolved on. Beyond it the overlap would be computed from a
 *  truncated view of the pair, which is a merge on partial evidence, so the tie
 *  stands instead. */
const TIE_EVIDENCE_LIMIT = SIDEKICK_CONTEXT_LIMIT * 2;
/** Product and variant text inside a lookup match. Never the sku itself — a
 *  truncated SKU is not a shorter SKU, it is a different one. */
const MATCH_FIELD_LIMIT = 120;
/** The cheap outer guard on a Sidekick tool response, unchanged. Bytes are not
 *  tokens, which is why the token limit below exists as well; the two are
 *  derived differently on purpose, so a payload has to pass both.
 *
 *  Since estimateTokens became the UTF-8 byte length, this ceiling is no longer
 *  the one that binds: a payload of 8,000 bytes estimates at 8,000 tokens and
 *  the token gate rejects it at 3,600 first. It stays because it is derived
 *  from a different premise — "a huge payload is a problem whatever it is made
 *  of" — and because it is the bound that survives if the token limit is ever
 *  re-derived upward. */
export const SIDEKICK_RESPONSE_BYTE_LIMIT = 8_000;
/** Shopify's app-data limit is 4,000 tokens. This is that with a 10% margin,
 *  measured with a deliberately pessimistic ESTIMATE (app/lib/token-budget.ts).
 *  With that estimate now equal to the UTF-8 byte length, THIS IS THE BINDING
 *  GATE: it sits below SIDEKICK_RESPONSE_BYTE_LIMIT for every payload, so it is
 *  the one a response actually trips. The margin still stands in for the proof
 *  we cannot have, because which tokenizer Shopify counts with is not public —
 *  what the estimate no longer needs is the assumption that our text reads like
 *  English prose. */
export const SIDEKICK_RESPONSE_TOKEN_LIMIT = 3_600;
const WRITE_BATCH_SIZE = 500;
const STAGE_BATCH_SIZE = 500;
// A staged generation is normally freed by discardStage in its build's finally
// block. A crash or deploy restart between staging and that finally orphans the
// generation's rows with no owner left to delete them (nothing reads them, but
// they never free). Every build first sweeps any stage rows of its own source
// older than this TTL — far longer than any legitimate stream+flip — so an
// orphaned generation is reclaimed by the next build for that shop, bounding
// the leak. A live generation's rows are always younger than the cutoff, so a
// concurrent build (its own or another's) is never swept.
const STAGE_TTL_MS = 60 * 60 * 1_000;
/** How long a whole-catalog Shopify sweep counts as fresh enough that queueing
 *  another one would be churn. Exported so the rebuild's failure cooldown can be
 *  asserted against it: a cooldown at or under this would change nothing, since
 *  the shop simply goes stale again and re-crawls on its normal schedule. */
export const SHOPIFY_FRESH_MS = 20 * 60 * 1_000;
const SQUARE_FRESH_MS = 30 * 60 * 1_000;

// -----------------------------------------------------------------------
// Flip transaction budget (to-do.md P2-10.5)
//
// WHY THIS BOUND EXISTS AT ALL, because it is not obvious from the call site.
//
// The flip below does, in one transaction: an advisory lock, a Session lookup, a
// SidekickReadState read, productsPatchedAfter, entriesForProducts, a deleteMany
// of every SHOPIFY entry for the shop, a server-side INSERT...SELECT of the whole
// staged generation, a second conditional deleteMany, createEntryBatches, a
// revision deleteMany, and an upsert. Prisma's default interactive-transaction
// timeout is 5,000 ms, which that list is only comfortable inside on a small
// catalog. It stops being comfortable well before the crawl ceiling does, and it
// is bounded here rather than left to a default so that the number a reader
// finds is one somebody chose.
//
// Blowing that budget does not just fail one rebuild, it starts a PERPETUAL
// CRAWL LOOP that spends Shopify quota forever:
//
//   P2028 → the CATALOG_REBUILD job fails → the durable queue retries it up to
//   QUEUE_MAX_ATTEMPTS times, and EVERY retry re-runs the full crawl and the full
//   multi-MB snapshot write before failing the same way → the job finally
//   dead-letters → but shopifySweptAt never advanced, so shopifySweepIsRecent
//   stays false → the next embedded page load enqueues the whole thing again.
//   Nothing in that cycle ever converges, because the failing step is at the very
//   END of the most expensive work. (CATALOG_REBUILD_FAILURE_COOLDOWN_MS in
//   catalog-rebuild.ts is what breaks the loop STRUCTURALLY; this bound is what
//   keeps the flip from entering it in the first place.)
//
// So the bound is sized to make the flip FIT, not to fail it fast.
//
// THE BINDING CONSTRAINT IS lock_timeout, NOT statement_timeout. This is the
// correction that took the number from 45s to 25s, and it is worth spelling out
// because the earlier derivation enumerated two of the three settings V9.5 put
// on the production DATABASE_URL and quietly missed the one that actually
// governs a lock waiter:
//
//   statement_timeout = 60s, idle_in_transaction_session_timeout = 30s,
//   AND lock_timeout = 30s.
//
// lockSidekickSource takes pg_advisory_xact_lock inside a plain SELECT. Advisory
// locks go through Postgres' normal lock manager, so lock_timeout bounds that
// wait like any other. At a 45s flip the arithmetic came out like this: the flip
// holds sidekick:SHOPIFY:<shop> for 40s and succeeds inside its own budget;
// patchSidekickShopifyProduct arrives a second later, blocks, and Postgres
// cancels it at 30s with 55P03. It never reaches the 55s Prisma budget at all.
// The waiter still died, only with a different SQLSTATE, and the 55s aggregate
// was reachable only on a connection string carrying no lock_timeout (which is
// exactly what a throwaway test database is). Raising lock_timeout on the app
// connection string would have been the other way out, but that is an
// operational change to a production env var that no commit in this repository
// can make take effect, so the bound that lives in the repository is the one
// that moves.
//
// 25s, not the 5s default and not "as long as it takes":
//   - It must stay COMFORTABLY UNDER the production lock_timeout of 30s
//     (DATABASE_LOCK_TIMEOUT_MS in app/db.server.ts), because that, not the
//     Prisma budget, is what cancels the three other writers of this same
//     advisory lock (patchSidekickShopifyProduct, deleteSidekickShopifyProducts,
//     markSidekickShopifyIndexIncomplete) while they block on
//     pg_advisory_xact_lock. A flip allowed to outlast lock_timeout tears its
//     waiters down with 55P03 instead of making them wait, which on the inline
//     products/update path means a swallowed webhook against an in-memory sweep
//     that graftProductIntoSweep has already mutated. 5s of margin covers the
//     gap between "the flip's transaction ends" and "the waiter is granted the
//     lock", which is not instantaneous.
//   - WHAT 25s IS SIZED FOR: a flip of one whole store at the CURRENT
//     SWEEP_VARIANT_CEILING of 5,000 variants. The 45s it replaces was sized for
//     the 25,000-variant ceiling this branch briefly carried and then reverted,
//     so the flip is doing exactly the work it always did: an INSERT...SELECT of
//     up to 5,000 staged rows plus eight small statements around it. If the
//     ceiling is ever raised again, this number is one of the three that has to
//     be re-derived, and flipMs in the rebuild job's telemetry is the evidence
//     to re-derive it from.
//   - It is DELIBERATELY SHORTER than SIDEKICK_WORKER_WRITE_TIMEOUT_MS, the
//     budget the writers that BLOCK on this lock run under, and the two numbers
//     are bounds on different things. This one bounds the HOLDER's work and so
//     must sit under lock_timeout; the waiter's is WAIT-sized (lock_timeout
//     plus its own statements = 35s) and so sits above it, because
//     lock_timeout bounds a waiter's wait per statement rather than the whole
//     transaction. A waiter behind an ordinary flip is therefore granted the
//     lock and commits on its first pass. That relationship is asserted in
//     tests/prisma-transaction-budget.test.ts rather than described.
//   - statement_timeout = 60s bounds a SINGLE statement, and the flip's longest
//     one is the INSERT...SELECT. Staying under it was never the tight
//     constraint; at 25s the aggregate budget is now less than half of it, so a
//     flip cannot quietly grow into a ten-statement, ten-minute transaction
//     either.
//   - idle_in_transaction_session_timeout is 30s, which bounds GAPS between
//     statements, not the total. Every step here issues its next statement
//     immediately, so the flip never sits idle and that limit is not the one
//     doing the work.
export const SIDEKICK_FLIP_TIMEOUT_MS = 25_000;
// How long to wait for a pooled connection before giving up. Prisma's default
// is 2s. The rebuild's flip lands after a multi-minute crawl, on a worker that
// also runs the inbox claim loop and four other drains, so a transient pool
// spike must not throw away all of that work; 10s of waiting is cheap next to
// re-crawling the whole store.
export const SIDEKICK_FLIP_MAX_WAIT_MS = 10_000;

// -----------------------------------------------------------------------
// Which budget a read-model WRITE runs on (to-do.md P2-10.5)
//
// The three writers of the sidekick:SHOPIFY:<shop> advisory lock are each
// reachable from two very different places, and the right budget is not the same
// in both:
//
//   WORKER: the durable inbox drain in webhook-inbox-worker.ts. Nothing is
//   waiting on an HTTP response, the delivery is already persisted, and failing
//   costs one of a bounded number of inbox attempts. It therefore WAITS for the
//   writer lock, and gets the app's longest budget
//   (SIDEKICK_WORKER_WRITE_TIMEOUT_MS), sized for the wait plus its own work so
//   it sits out any flip the production lock_timeout would let it wait out. A
//   wait that outruns lock_timeout is cancelled by Postgres as 55P03, which the
//   inbox routes RETRYABLE and replays on a later attempt. Every caller of this
//   path must be driven by such a durable row; there is no other recovery here.
//   The budget is spelled out at the call site rather than made the
//   process-wide default —
//   see the reversal note at the top of app/db.server.ts: a global raise gave a
//   55s connection hold to every optionless transaction in the app, including
//   two detached per-page-load writers that only ever needed milliseconds, and
//   each of those held one of about five pooled connections with nothing
//   awaiting it.
//
//   INLINE: applyProductUpdateWebhook / applyProductDeleteWebhook awaited before
//   the 200 in webhooks.products.{update,delete}.ts. This one is documented at
//   its call site as a best-effort fast path whose failure is SWALLOWED, because
//   the durable record is what guarantees the event survives and the drain
//   re-applies it. It NEVER waits for the writer lock, so its budget is not
//   about lock contention at all — it bounds everything that is NOT the lock.
//
// The inline path is bounded twice, and the two bounds cover different failure
// shapes:
//
//   - It does not WAIT for the writer lock: acquireSidekickSourceLock takes
//     pg_try_advisory_xact_lock for "inline" and reports false when a flip
//     holds it, so during a flip the inline write declines in milliseconds
//     instead of queueing — no failed deliveries accumulating toward Shopify's
//     removal threshold, no pinned connection, and the durable replay applies
//     the same delivery once the flip commits. This is Shopify's own documented
//     pattern ("delay processing until after you've sent a response") applied
//     to the one write that cannot be deferred cheaply any other way. Letting
//     it BLOCK instead is what the try-lock exists to prevent: DATABASE_URL
//     carries no pool parameters, so Prisma's default pool is
//     num_physical_cpus * 2 + 1, about five connections on the 2-vCPU
//     single-process box (to-do.md V9.6), and a handful of concurrent
//     products/update deliveries queueing through one flip would pin it while
//     every other transaction in the process (page loads, the /readyz database
//     check, the inbox drain itself) failed its own maxWait.
//   - Its transaction runs on a short explicit budget for its own statements, a
//     slow node or a wedged pool. 5s of total budget mirrors what Shopify
//     itself allows: the platform times a webhook delivery out at 5s and
//     redelivers, so an inline patch still running past that is holding a
//     connection open for a request whose response nobody is reading. 2s of
//     maxWait keeps it from queueing for a pooled connection it should be
//     leaving for the paths that actually need one.
export const SIDEKICK_INLINE_WRITE_TIMEOUT_MS = 5_000;
export const SIDEKICK_INLINE_WRITE_MAX_WAIT_MS = 2_000;

/** The longest budget in the app, and the only WAIT-SIZED one: it is the
 *  aggregate bound on a worker-path write that BLOCKS on a sidekick index
 *  writer lock, so it has to cover the wait AND the work that follows it.
 *
 *      lock wait ceiling             DATABASE_LOCK_TIMEOUT_MS         = 30_000
 *      the write's own statements    SIDEKICK_INLINE_WRITE_TIMEOUT_MS =  5_000
 *                                    (the same handful of indexed statements
 *                                     the inline path runs, budgeted the same)
 *                                    ------
 *                                                                       35_000
 *
 *  THE WAIT BOUND IS lock_timeout, NOT THE FLIP'S BUDGET. lock_timeout bounds
 *  how long ONE STATEMENT may wait for a lock; it says nothing about how long
 *  the transaction that already holds the lock may keep it. So a waiter behind
 *  a 25s flip is granted the lock at 25s (under 30s) and proceeds normally —
 *  a wait-sized budget was always reachable. And in the other direction, the
 *  flip's own SIDEKICK_FLIP_TIMEOUT_MS does NOT cap its lock HOLD: one slow
 *  INSERT...SELECT can hold past 25s until statement_timeout, because the
 *  aggregate budget is only enforced at Prisma's next interaction. The waiter's
 *  true worst case is therefore lock_timeout, which is exactly what this budget
 *  is derived from.
 *
 *  WHY THE 15s THIS REPLACES WAS A REGRESSION rather than a tighter bound. It
 *  was derived from "half of lock_timeout", on the belief that no wait-sized
 *  budget could exist. What it actually bought was failure: every write that
 *  waited out a 15-30s flip died with P2028, and — because Postgres cannot
 *  interrupt a waiter already queued in its lock manager — it died AFTER the
 *  full wait, at the moment the lock was granted (measured: 18,008 ms elapsed
 *  on a 15,000 ms budget). It burned an inbox attempt and saved no connection
 *  residency at all, because the blocked pg_advisory_xact_lock holds the pooled
 *  connection until grant or lock_timeout regardless of what Prisma was told.
 *
 *  WHAT FAILING FAST MEANS NOW. A wait that outruns lock_timeout is cancelled
 *  by Postgres at 30s as 55P03 ("canceling statement due to lock timeout").
 *  That is not a DurableQueueTerminalError, so failQueueRow routes it RETRYABLE
 *  exactly like a P2028, and the WebhookInbox replays the delivery on a later
 *  attempt with equal-jitter backoff. Both surfaces are proven rather than
 *  described: the 55P03 rejection in tests/sidekick-read-model.postgres.test.ts,
 *  its RETRYABLE classification in tests/webhook-inbox-worker.test.ts.
 *
 *  So the honest statement of the two ceilings this write lives under:
 *    - Neither P2028 nor 55P03 surfaces mid-wait. Both surface at the moment
 *      the lock is granted, or when lock_timeout fires. Connection residency is
 *      bounded by lock_timeout plus the write's own statements — the same
 *      35s this budget names — not by the budget alone.
 *    - The inbox lease is NOT a bound on this number. runWithLeaseRenewal
 *      (webhook-inbox-worker.ts) renews the lease throughout processing, so a
 *      write outliving DEFAULT_LEASE_MS is not stealable; the renewal is what
 *      guarantees that, not a budget under 30s.
 *  The derivation and the remaining ordering are asserted in
 *  tests/prisma-transaction-budget.test.ts rather than restated as magic
 *  numbers anywhere else. */
export const SIDEKICK_WORKER_WRITE_TIMEOUT_MS = 35_000;
/** maxWait is time spent waiting FOR a pooled connection, before the transaction
 *  opens, so unlike the timeout above it costs no connection residency at all.
 *  Prisma's 2s default is easy to lose on a worker running six drains, and this
 *  caller has already spent a crawl or a durable delivery getting here. */
export const SIDEKICK_WORKER_WRITE_MAX_WAIT_MS = 10_000;

/** The catalog-counts write's own budget (to-do.md retired item: advisory-lock
 *  budgets). It takes a BLOCKING
 *  pg_advisory_xact_lock on sidekick:COUNTS:<shop>, so it needs a number, and
 *  the number has to live next to the lock rather than be inherited from the
 *  Prisma client: the holder of that key is persistSidekickCatalogCounts
 *  itself, whose critical section is four small indexed statements, and that
 *  derivation must not drift the day the client default moves for an unrelated
 *  reason. The same argument already written for
 *  SIDEKICK_INLINE_WRITE_TIMEOUT_MS above.
 *
 *  Equal to today's client default on purpose: the defect this closes is the
 *  implicitness, not the value, and changing the budget and the explicitness in
 *  one commit would make a regression un-bisectable. */
export const SIDEKICK_COUNTS_WRITE_TIMEOUT_MS = 5_000;
export const SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS = 2_000;

/** Which of the two budgets above a read-model write runs on. Defaults to
 *  "worker" everywhere, so a new call site inherits the budget that can sit out
 *  a flip, and only the paths that have explicitly reasoned about being inline
 *  opt down. */
export type SidekickWritePath = "worker" | "inline";

/** The explicit transaction options for a write path. BOTH paths are explicit:
 *  neither inherits the process-wide default, because both of them block (or
 *  decline to block) on a lock whose holder is bounded by a number that lives in
 *  this file, and a budget derived from that number must not drift with a client
 *  default set for unrelated reasons. */
function writeBudget(path: SidekickWritePath): {
  timeout: number;
  maxWait: number;
} {
  if (path === "inline") {
    return {
      timeout: SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_INLINE_WRITE_MAX_WAIT_MS,
    };
  }
  return {
    timeout: SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
    maxWait: SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
  };
}

type Source = "SHOPIFY" | "SQUARE";
type ReadStatus =
  "ok" | "stale" | "insufficient_data" | "temporarily_unavailable";
/** Only the recommendation tool can fail to prove a product's SKU family, so
 * only its status carries the extra value. Advertising it on catalog_overview
 * or lookup_sku would teach the model to expect a state they never emit. */
type RecommendationStatus = ReadStatus | "ambiguous_scope";

interface PersistedSkuEntry {
  shop: string;
  source: Source;
  sourceId: string;
  parentId: string | null;
  sku: string;
  normalizedSku: string;
  name: string | null;
  variant: string | null;
  category: string | null;
  status: string | null;
  inventory: number | null;
  priceCents: number | null;
  currency: string | null;
}

interface ReadState {
  shopifyDataAt: Date | null;
  shopifySweptAt: Date | null;
  shopifyComplete: boolean;
  squareDataAt: Date | null;
  squareVerifiedAt: Date | null;
  squareConnected: boolean;
  squareComplete: boolean;
}

const READ_STATE_SELECT = {
  shopifyDataAt: true,
  shopifySweptAt: true,
  shopifyComplete: true,
  squareDataAt: true,
  squareVerifiedAt: true,
  squareConnected: true,
  squareComplete: true,
} as const;

/** The later of a stored timestamp and an incoming one. Timestamps on
 * SidekickReadState only ever move FORWARD: several writers with different
 * source revisions share the row, so a writer that is authoritative for its
 * own slice must not drag the shop-wide markers backwards. */
function laterOf(stored: Date | null | undefined, incoming: Date): Date {
  return stored && stored > incoming ? stored : incoming;
}

export interface SidekickSkuRecommendationInput {
  productName: string;
  productType: string | null;
  variantName: string | null;
}

/** The stored form of a SKU. NFKC folds the compatibility variants — full-width
 *  Latin, ligatures — that a merchant's catalog export can carry, which is what
 *  the recommendation engine's own normalizer has always done. Before they
 *  agreed, a candidate derived from folded catalog text was collision-checked
 *  against unfolded stored values and a full-width duplicate could be reported
 *  unused. */
export function normalizeSidekickSku(
  sku: string | null | undefined,
): string | null {
  const normalized = sku?.trim().normalize("NFKC").toUpperCase() ?? "";
  return normalized || null;
}

/** The form rows were stored in before the NFKC alignment above.
 *
 *  No backfill migration: every row is rewritten wholesale by the next full
 *  sweep or Square rebuild, so stored values self-heal within one refresh
 *  cycle. That leaves a window in which a legacy-normalized row exists, and a
 *  collision check that only asked for the new form would call an occupied SKU
 *  unused for the length of it. Asking for both forms closes the window
 *  permanently at the cost of at most twice as many IN values in one indexed
 *  query, so the self-heal never has to be raced. */
function legacyNormalizedSku(sku: string | null | undefined): string | null {
  const normalized = sku?.trim().toUpperCase() ?? "";
  return normalized || null;
}

/** Both stored forms of a candidate, deduplicated. */
function skuProbeForms(sku: string): string[] {
  const forms = [normalizeSidekickSku(sku), legacyNormalizedSku(sku)].filter(
    (form): form is string => form !== null,
  );
  return [...new Set(forms)];
}

function shopifyEntry(
  shop: string,
  row: SweepVariantRow,
): PersistedSkuEntry | null {
  const normalizedSku = normalizeSidekickSku(row.sku);
  if (!normalizedSku) return null;
  return {
    shop,
    source: "SHOPIFY",
    sourceId: row.variantId,
    parentId: row.productId,
    sku: row.sku?.trim() || normalizedSku,
    normalizedSku,
    name: row.productTitle || null,
    variant: row.variantTitle,
    category: row.productType,
    status: row.productStatus || null,
    inventory: row.inventoryQuantity,
    priceCents: row.priceCents,
    currency: null,
  };
}

async function createEntryBatches(
  tx: Prisma.TransactionClient,
  entries: PersistedSkuEntry[],
): Promise<void> {
  for (let offset = 0; offset < entries.length; offset += WRITE_BATCH_SIZE) {
    await tx.sidekickSkuEntry.createMany({
      data: entries.slice(offset, offset + WRITE_BATCH_SIZE),
      skipDuplicates: true,
    });
  }
}

// -----------------------------------------------------------------------
// Staged-generation build + atomic flip (to-do.md P2-10.4)
// -----------------------------------------------------------------------
//
// A whole-index replacement (a Shopify sweep or a Square rebuild) used to
// delete every row and re-insert the new generation in one transaction, while
// the per-shop writer lock was held for the entire insert. Two costs followed:
// the lock (and therefore every queued webhook patch) waited out the full
// insert, and the rebuild loaded the whole new generation into memory first.
//
// Instead, the new generation is materialized in SidekickStage in bounded
// batches OUTSIDE the lock, then a short flip transaction copies it into
// SidekickSkuEntry with one server-side INSERT ... SELECT and drops the old
// active rows. The lock is held only for the atomic flip. Because the stage
// `generation` is a per-build id, concurrent builds never see each other's
// rows; each build deletes exactly its own in a finally block. Nothing reads
// the stage table, so a half-staged generation is never observable.

/** Stage `entries` for one build under `generation`, in bounded batches. */
async function stageEntries(
  generation: string,
  entries: PersistedSkuEntry[],
): Promise<void> {
  for (let offset = 0; offset < entries.length; offset += STAGE_BATCH_SIZE) {
    await prisma.sidekickStage.createMany({
      data: entries
        .slice(offset, offset + STAGE_BATCH_SIZE)
        .map((entry) => ({ ...entry, generation })),
      skipDuplicates: true,
    });
  }
}

/** Copy every staged row of `generation` into the live index, server-side —
 * no round-trip through app memory. Callers run this inside the flip
 * transaction after deleting the active rows for `source`. */
async function flipStageIntoEntries(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
  generation: string,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "SidekickSkuEntry"
      (shop, source, "sourceId", "parentId", sku, "normalizedSku", name,
       variant, category, status, inventory, "priceCents", currency,
       "createdAt", "updatedAt")
    SELECT shop, source, "sourceId", "parentId", sku, "normalizedSku", name,
       variant, category, status, inventory, "priceCents", currency,
       now(), now()
    FROM "SidekickStage"
    WHERE shop = ${shop} AND source = ${source} AND generation = ${generation}
  `;
}

/** Drop this build's staged rows. Idempotent; safe to call after a flip that
 * committed, one that no-op'd, or one that threw. */
async function discardStage(
  shop: string,
  source: Source,
  generation: string,
): Promise<void> {
  await prisma.sidekickStage.deleteMany({
    where: { shop, source, generation },
  });
}

/** Reclaim stage rows a crashed build left behind (see STAGE_TTL_MS). Scoped by
 * shop+source so it uses the stage index and only ever touches generations old
 * enough to be certainly dead — never a live build's rows. */
async function sweepOrphanedStages(
  shop: string,
  source: Source,
): Promise<void> {
  await prisma.sidekickStage.deleteMany({
    where: { shop, source, createdAt: { lt: new Date(Date.now() - STAGE_TTL_MS) } },
  });
}

/** The Square flip re-reads each row's inventory LIVE from SquareVariation
 * rather than copying the staged snapshot value. SquareVariation is the
 * inventory source of truth: an inventory webhook (square/inventory.ts) updates
 * inventoryTotal there under a row lock WITHOUT advancing catalogSyncedAt, so
 * the watermark fence around this flip cannot see such a write and would
 * otherwise revert the read model to the (now stale) staged inventory. Reading
 * inventoryTotal here — inside the fenced flip, under the SQUARE writer lock, in
 * one consistent statement — republishes the freshest committed value instead.
 * A staged variation whose SquareVariation row has since vanished keeps its
 * staged inventory (its removal is a catalog mutation that advanced the
 * watermark, so the flip is retried via `generation_moved` anyway). */
async function flipSquareStageIntoEntries(
  tx: Prisma.TransactionClient,
  shop: string,
  generation: string,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "SidekickSkuEntry"
      (shop, source, "sourceId", "parentId", sku, "normalizedSku", name,
       variant, category, status, inventory, "priceCents", currency,
       "createdAt", "updatedAt")
    SELECT s.shop, s.source, s."sourceId", s."parentId", s.sku, s."normalizedSku",
       s.name, s.variant, s.category, s.status,
       CASE WHEN v."squareVariationId" IS NOT NULL
            THEN v."inventoryTotal" ELSE s.inventory END,
       s."priceCents", s.currency, now(), now()
    FROM "SidekickStage" s
    LEFT JOIN "SquareVariation" v
      ON v.shop = s.shop AND v."squareVariationId" = s."sourceId"
    WHERE s.shop = ${shop} AND s.source = 'SQUARE'
      AND s.generation = ${generation}
  `;
}

/** Serialize every writer of one shop's half of the index. Held only for the
 * short flip transaction, so the state comparison, the atomic generation flip,
 * the incremental patches and the state update are one atomic step against each
 * other. The new generation is staged BEFORE the lock is taken, so no reader
 * can observe a half-built generation and a queued webhook patch waits out only
 * the flip, never the whole insert. */
async function lockSidekickSource(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1
    FROM pg_advisory_xact_lock(
      hashtextextended(${`sidekick:${source}:${shop}`}, 0)
    )
  `;
}

/** Non-blocking variant for the INLINE write path. A blocking wait here is
 * bounded by the connection string's lock_timeout (DATABASE_LOCK_TIMEOUT_MS,
 * 30s in production) — or by the inline budget above, whichever fires first —
 * and either way the inline caller is holding an HTTP response Shopify fails
 * after five seconds. Trying and declining costs neither: the durable inbox
 * replays the same delivery through the blocking path once the flip commits. */
async function tryLockSidekickSource(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
): Promise<boolean> {
  const result = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(
      hashtextextended(${`sidekick:${source}:${shop}`}, 0)
    ) AS acquired
  `;
  return result[0]?.acquired === true;
}

/** Returns false only when the "inline" path declined to wait for the writer
 * lock (an index flip holds it). "worker" waits, on a budget sized for
 * lock_timeout plus its own statements (SIDEKICK_WORKER_WRITE_TIMEOUT_MS), so
 * any wait Postgres is willing to grant fits. The wait is still not GUARANTEED
 * to succeed: Postgres cancels a waiter that outruns lock_timeout with 55P03,
 * and either way the error surfaces at the moment the lock is granted rather
 * than mid-wait. That is why every "worker" caller has to be driven by a
 * durable row — the replay is what applies the delivery on a later attempt. */
async function acquireSidekickSourceLock(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
  writePath: SidekickWritePath,
): Promise<boolean> {
  if (writePath === "inline") return tryLockSidekickSource(tx, shop, source);
  await lockSidekickSource(tx, shop, source);
  return true;
}

/** The catalog-count half of the same row, which is shop-wide rather than
 * per-source. Its own key, so it never waits behind a long index rebuild. */
async function lockSidekickCounts(
  tx: Prisma.TransactionClient,
  shop: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1
    FROM pg_advisory_xact_lock(hashtextextended(${`sidekick:COUNTS:${shop}`}, 0))
  `;
}

/** Products whose recorded per-product revision is NEWER than `snapshotAt` —
 * i.e. the ones a sweep taken at that moment is already out of date about. */
async function productsPatchedAfter(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
  snapshotAt: Date,
): Promise<string[]> {
  const revisions = await tx.sidekickProductRevision.findMany({
    where: { shop, source, dataAt: { gt: snapshotAt } },
    select: { parentId: true },
  });
  return revisions.map((revision) => revision.parentId);
}

/** The currently stored entries for the given products, shaped for re-insert. */
async function entriesForProducts(
  tx: Prisma.TransactionClient,
  shop: string,
  source: Source,
  parentIds: string[],
): Promise<PersistedSkuEntry[]> {
  const carried: PersistedSkuEntry[] = [];
  for (let offset = 0; offset < parentIds.length; offset += WRITE_BATCH_SIZE) {
    const rows = await tx.sidekickSkuEntry.findMany({
      where: {
        shop,
        source,
        parentId: { in: parentIds.slice(offset, offset + WRITE_BATCH_SIZE) },
      },
      select: {
        sourceId: true,
        parentId: true,
        sku: true,
        normalizedSku: true,
        name: true,
        variant: true,
        category: true,
        status: true,
        inventory: true,
        priceCents: true,
        currency: true,
      },
    });
    for (const row of rows) carried.push({ shop, source, ...row });
  }
  return carried;
}

/** What the index rebuild cost, split at the boundary that matters. Returned so
 *  the rebuild job can log it: `flipMs` is the number SIDEKICK_FLIP_TIMEOUT_MS
 *  is guessing at, and the only way that constant stops being a guess is if the
 *  real value is in the logs (to-do.md P2-10.5). */
export interface SidekickIndexRebuildTiming {
  /** Materializing the new generation in SidekickStage, OUTSIDE the writer lock
   *  and outside the flip transaction. Bounded only by wall clock. */
  stageMs: number;
  /** The flip transaction itself, which holds the per-shop SHOPIFY writer lock
   *  and is bounded by SIDEKICK_FLIP_TIMEOUT_MS. Measured on the FAILING path
   *  too, where it reads at-least-the-budget: an overrun is the one outcome this
   *  number has to be able to describe. */
  flipMs: number;
}

/** Replace the Shopify half of the index from a complete sweep.
 *
 * Fencing is split by what each writer owns (to-do.md P2-6.2). Only a NEWER
 * FULL SWEEP fences this one — a webhook patch does not, because it covers a
 * single product and dropping the whole sweep for it left a busy shop's index
 * permanently incomplete. Instead, every product patched after this snapshot
 * was taken is carried forward from the stored rows, so the published
 * generation is "this sweep, plus the per-product truth that is newer than
 * it", whichever order the two writers happen to commit in. */
export async function replaceSidekickShopifyIndex(
  shop: string,
  sweep: VariantSweep,
  snapshotAt = new Date(),
  onTiming?: (timing: SidekickIndexRebuildTiming) => void,
): Promise<SidekickIndexRebuildTiming> {
  const entries = sweep.variants
    .map((row) => shopifyEntry(shop, row))
    .filter((row): row is PersistedSkuEntry => row !== null);

  // Stage the whole sweep OUTSIDE the writer lock, in bounded batches, so the
  // flip below holds the lock only for the swap — not for the entire insert of
  // what may be a very large sweep.
  //
  // CONFIRMED OUTSIDE THE TRANSACTION, and it has to stay that way: stageEntries
  // is SWEEP_VARIANT_CEILING / STAGE_BATCH_SIZE sequential createMany round
  // trips at a full sweep, which is ~10 today and would be ~50 at the 25,000
  // ceiling this branch projected. Inside the flip those round trips would count
  // against SIDEKICK_FLIP_TIMEOUT_MS and, worse, hold the per-shop writer lock
  // for all of them. Out here they cost nothing but time, and a half-staged
  // generation is unobservable (nothing reads the stage table) and reclaimed by
  // STAGE_TTL_MS.
  await sweepOrphanedStages(shop, "SHOPIFY");
  const generation = randomUUID();
  const stageStartedAt = performance.now();
  await stageEntries(generation, entries);
  const stageMs = performance.now() - stageStartedAt;
  const flipStartedAt = performance.now();
  // Stamped as the FIRST statement of the finally below, which is what makes it
  // both outcome-independent and discard-free. See that stamp for why each half
  // of that matters.
  let flipMs = 0;
  try {
    await prisma.$transaction(async (tx) => {
      await lockSidekickSource(tx, shop, "SHOPIFY");
      const installed = await tx.session.findFirst({
        where: { shop },
        select: { id: true },
      });
      if (!installed) return;
      const state = await tx.sidekickReadState.findUnique({ where: { shop } });
      if (state?.shopifySweptAt && state.shopifySweptAt > snapshotAt) return;

      // Recomputed HERE, inside the flip — not when staging began. A webhook
      // patch that committed while this sweep was staging bumped its product's
      // per-product revision, so it lands in `patchedIds` now and is carried
      // forward rather than lost to the (older) staged sweep row. This is the
      // wave-2 split fence extended across the stage window (to-do.md P2-6.2).
      const patchedIds = await productsPatchedAfter(
        tx,
        shop,
        "SHOPIFY",
        snapshotAt,
      );
      const carried = await entriesForProducts(tx, shop, "SHOPIFY", patchedIds);

      await tx.sidekickSkuEntry.deleteMany({
        where: { shop, source: "SHOPIFY" },
      });
      await flipStageIntoEntries(tx, shop, "SHOPIFY", generation);
      // Drop the staged sweep rows for products a newer patch owns, then write
      // the patch's truth back on top — net-identical to filtering the insert,
      // but the filter is applied after the server-side flip.
      if (patchedIds.length > 0) {
        await tx.sidekickSkuEntry.deleteMany({
          where: { shop, source: "SHOPIFY", parentId: { in: patchedIds } },
        });
      }
      await createEntryBatches(tx, carried);
      // Revisions at or before this snapshot are absorbed by it; the ones still
      // ahead of it keep fencing until a later sweep catches up.
      await tx.sidekickProductRevision.deleteMany({
        where: { shop, source: "SHOPIFY", dataAt: { lte: snapshotAt } },
      });
      // A change we could not apply (an unmappable payload) is only superseded
      // by a sweep taken after it. An older sweep still publishes its rows, but
      // must not claim the index is complete.
      const stillIncomplete = Boolean(
        state?.shopifyIncompleteAt && state.shopifyIncompleteAt > snapshotAt,
      );
      const shopifyComplete = !sweep.partial && !stillIncomplete;
      await tx.sidekickReadState.upsert({
        where: { shop },
        create: {
          shop,
          shopifyDataAt: snapshotAt,
          shopifySweptAt: snapshotAt,
          shopifyComplete,
        },
        update: {
          shopifyDataAt: laterOf(state?.shopifyDataAt, snapshotAt),
          shopifySweptAt: snapshotAt,
          shopifyComplete,
          ...(stillIncomplete ? {} : { shopifyIncompleteAt: null }),
        },
      });
    }, {
      timeout: SIDEKICK_FLIP_TIMEOUT_MS,
      maxWait: SIDEKICK_FLIP_MAX_WAIT_MS,
    });
  } finally {
    // STAMPED IN THE finally, AND STAMPED FIRST. Two separate decisions.
    //
    // IN THE finally, so an ABORTED flip reports a real number. This used to be
    // an assignment on the success path only, with `let flipMs = 0` above, so the
    // exact case the field exists to detect (the flip exceeding
    // SIDEKICK_FLIP_TIMEOUT_MS, P2028 propagating, the job retrying and
    // dead-lettering, the cooldown parking the shop for an hour) reported
    // flipMs: 0. Zero is not merely missing, it is the most REASSURING value the
    // field can take, so it argued the budget was ample on precisely the rebuild
    // that proved it was not. Stamped here, an overrun reports
    // at-least-the-budget, which is the evidence the next revision of that
    // constant needs (to-do.md P2-10.5).
    //
    // FIRST IN THE BLOCK, before discardStage. That is a whole DELETE of this
    // generation's stage rows (up to SWEEP_VARIANT_CEILING of them) and is
    // emphatically NOT part of the flip: it holds no writer lock and does not
    // count against SIDEKICK_FLIP_TIMEOUT_MS. Measuring after it folded that
    // delete into the number, so `flipMs` reported a span the timeout does not
    // bound. A field that measures the wrong span is worse than no field,
    // because it looks like a measurement.
    flipMs = performance.now() - flipStartedAt;
    // Reported here rather than only returned, because the return below is
    // reachable only on success, and the stores these numbers exist to size are
    // exactly the ones whose rebuild fails. The job logs them on its failure
    // line.
    onTiming?.({ stageMs, flipMs });
    await discardStage(shop, "SHOPIFY", generation);
  }
  return { stageMs, flipMs };
}

/** Apply one authoritative products/update payload without rebuilding the
 * whole index. A webhook alone cannot prove the rest of a new shop's catalog
 * complete, so it preserves (rather than promotes) the completeness flag.
 *
 * `dataAt` is the SOURCE revision (Shopify's `updated_at`), not arrival time:
 * the delivery may have waited in the durable inbox, and Shopify does not
 * guarantee webhook order. The write applies only when no newer revision of
 * this product, and no newer full sweep, has already been published.
 *
 * Returns false only when the "inline" path declined the writer lock because
 * an index flip holds it — the caller logs the deferral and the durable
 * replay applies the delivery. Every other outcome (applied, superseded by a
 * newer revision or sweep, shop not installed) is true. */
export async function patchSidekickShopifyProduct(
  shop: string,
  rows: SweepVariantRow[],
  dataAt = new Date(),
  writePath: SidekickWritePath = "worker",
): Promise<boolean> {
  if (rows.length === 0) return true;
  const productId = rows[0].productId;
  const entries = rows
    .map((row) => shopifyEntry(shop, row))
    .filter((row): row is PersistedSkuEntry => row !== null);
  return prisma.$transaction(async (tx) => {
    if (!(await acquireSidekickSourceLock(tx, shop, "SHOPIFY", writePath))) {
      return false;
    }
    const installed = await tx.session.findFirst({
      where: { shop },
      select: { id: true },
    });
    if (!installed) return true;
    const state = await tx.sidekickReadState.findUnique({ where: { shop } });
    if (state?.shopifySweptAt && state.shopifySweptAt > dataAt) return true;
    const revision = await tx.sidekickProductRevision.findUnique({
      where: {
        shop_source_parentId: { shop, source: "SHOPIFY", parentId: productId },
      },
      select: { dataAt: true },
    });
    if (revision && revision.dataAt > dataAt) return true;
    await tx.sidekickSkuEntry.deleteMany({
      where: { shop, source: "SHOPIFY", parentId: productId },
    });
    await createEntryBatches(tx, entries);
    await tx.sidekickProductRevision.upsert({
      where: {
        shop_source_parentId: { shop, source: "SHOPIFY", parentId: productId },
      },
      create: { shop, source: "SHOPIFY", parentId: productId, dataAt },
      update: { dataAt },
    });
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: { shop, shopifyDataAt: dataAt, shopifyComplete: false },
      update: { shopifyDataAt: laterOf(state?.shopifyDataAt, dataAt) },
    });
    return true;
  }, writeBudget(writePath));
}

export async function deleteSidekickShopifyProduct(
  shop: string,
  productId: string,
  dataAt = new Date(),
  writePath: SidekickWritePath = "worker",
): Promise<boolean> {
  return deleteSidekickShopifyProducts(shop, [productId], dataAt, writePath);
}

/** products/delete carries no source timestamp, so `dataAt` defaults to the
 * moment the deletion is processed. Recording it as this product's revision is
 * what stops an in-flight sweep — whose snapshot still contained the product —
 * from resurrecting it when it commits afterwards. */
export async function deleteSidekickShopifyProducts(
  shop: string,
  productIds: string[],
  dataAt = new Date(),
  writePath: SidekickWritePath = "worker",
): Promise<boolean> {
  if (productIds.length === 0) return true;
  return prisma.$transaction(async (tx) => {
    if (!(await acquireSidekickSourceLock(tx, shop, "SHOPIFY", writePath))) {
      return false;
    }
    const installed = await tx.session.findFirst({
      where: { shop },
      select: { id: true },
    });
    if (!installed) return true;
    const state = await tx.sidekickReadState.findUnique({ where: { shop } });
    if (state?.shopifySweptAt && state.shopifySweptAt > dataAt) return true;
    const newer = await tx.sidekickProductRevision.findMany({
      where: {
        shop,
        source: "SHOPIFY",
        parentId: { in: productIds },
        dataAt: { gt: dataAt },
      },
      select: { parentId: true },
    });
    const superseded = new Set(newer.map((revision) => revision.parentId));
    const deletable = productIds.filter((id) => !superseded.has(id));
    if (deletable.length === 0) return true;
    await tx.sidekickSkuEntry.deleteMany({
      where: { shop, source: "SHOPIFY", parentId: { in: deletable } },
    });
    for (const parentId of deletable) {
      await tx.sidekickProductRevision.upsert({
        where: { shop_source_parentId: { shop, source: "SHOPIFY", parentId } },
        create: { shop, source: "SHOPIFY", parentId, dataAt },
        update: { dataAt },
      });
    }
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: { shop, shopifyDataAt: dataAt, shopifyComplete: false },
      update: { shopifyDataAt: laterOf(state?.shopifyDataAt, dataAt) },
    });
    return true;
  }, writeBudget(writePath));
}

/** Record that something changed in the catalog that could NOT be applied to
 * the index (an unmappable webhook payload), so no tool treats the index as a
 * complete answer until a sweep taken after `dataAt` repairs it. */
export async function markSidekickShopifyIndexIncomplete(
  shop: string,
  dataAt = new Date(),
  writePath: SidekickWritePath = "worker",
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!(await acquireSidekickSourceLock(tx, shop, "SHOPIFY", writePath))) {
      return false;
    }
    const installed = await tx.session.findFirst({
      where: { shop },
      select: { id: true },
    });
    if (!installed) return true;
    const state = await tx.sidekickReadState.findUnique({ where: { shop } });
    // A sweep taken after this event already reflects it; only a sweep, never
    // another patch, can clear the doubt this mark records.
    if (state?.shopifySweptAt && state.shopifySweptAt > dataAt) return true;
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: {
        shop,
        shopifyDataAt: dataAt,
        shopifyIncompleteAt: dataAt,
        shopifyComplete: false,
      },
      update: {
        shopifyDataAt: laterOf(state?.shopifyDataAt, dataAt),
        shopifyIncompleteAt: laterOf(state?.shopifyIncompleteAt, dataAt),
        shopifyComplete: false,
      },
    });
    return true;
  }, writeBudget(writePath));
}

// -----------------------------------------------------------------------
// Square cache generation (to-do.md P2-6.3)
// -----------------------------------------------------------------------

// The Square half of the read model is a projection of the local Square cache.
// A refresh advances the connection watermark (catalogSyncedAt) as it commits a
// new generation of that cache; this rebuild reads the variation rows and then
// STAMPS the read model with a watermark. The pre-P2-6.3 code read the
// watermark and the variation rows in ONE concurrent `Promise.all`, so the two
// could come from different snapshots: it could publish generation-N rows
// stamped with generation-(N+1)'s watermark — a mixed generation that leaves
// Sidekick reporting "complete as of <newer timestamp>" over older rows, with
// nothing to correct it until the next rebuild happened to run.
//
// The fix mirrors the refresh engine's read-your-watermark discipline: capture
// the source watermark BEFORE reading the variations (so the stamp can only be
// older-or-equal to the rows, never newer), then re-read it inside the commit
// transaction and RETRY rather than publish when it moved. A single
// `findMany` is itself a consistent snapshot, so the rows never tear; the only
// mix this has to exclude is rows-vs-watermark, which the ordered capture plus
// commit-time verify does. Connection identity is verified the same way it
// always was, but a change there is a DIFFERENT Square account (a reconnect),
// not a retryable race, so it drops the stale rows outright.
interface SquareCacheGeneration {
  connectionId: string | null;
  catalogSyncedAt: Date | null;
}

// Attempts before giving up. Giving up is safe: whichever refresh kept moving
// the watermark underneath us rebuilds the index itself once its writes land.
const SQUARE_REBUILD_ATTEMPTS = 3;

async function readSquareCacheGeneration(
  client: Prisma.TransactionClient,
  shop: string,
): Promise<SquareCacheGeneration> {
  const connection = await client.squareConnection.findUnique({
    where: { shop },
    select: { id: true, catalogSyncedAt: true },
  });
  return {
    connectionId: connection?.id ?? null,
    catalogSyncedAt: connection?.catalogSyncedAt ?? null,
  };
}

/** Whether the source watermark still matches what the loaded rows were read
 * against. Connection identity is compared by the caller (a reconnect is not a
 * retryable race); this is only "did the catalog generation advance". */
function sameSquareWatermark(
  a: SquareCacheGeneration,
  b: SquareCacheGeneration,
): boolean {
  return (
    (a.catalogSyncedAt?.getTime() ?? null) ===
    (b.catalogSyncedAt?.getTime() ?? null)
  );
}

type SquareRebuildOutcome =
  // Committed, or deliberately dropped (superseded / reconnected) — either way
  // there is nothing left to do.
  | "settled"
  // The watermark advanced between the capture and the commit check. Nothing
  // was written; re-read and try again.
  | "generation_moved";

/** Rebuild the Square half from Quadru's local Square cache. No Square API
 * request occurs here; refresh.ts calls this after its cache transaction.
 * Generation-guarded (P2-6.3): a rebuild whose source watermark advanced while
 * its rows were loading retries rather than publishing a mixed generation.
 *
 * Omitting `dataAt` asks for a pure REPROJECTION: republish whatever the local
 * Square cache holds right now, without claiming a data time of its own. That
 * is the shape the merchant-initiated repairs need (a delete, an archive), all
 * of which change SquareItem/SquareVariation without touching the connection
 * watermark. See attemptSidekickSquareRebuild for the two guards a reprojection
 * skips and why.
 *
 * `verifiedAt` is a SEPARATE assertion from `dataAt`, and a much stronger one:
 * "I have just confirmed the WHOLE catalog against Square, and this instant is
 * when that confirmation held." It is opt-in per caller rather than derived
 * from "a dataAt was supplied", because supplying a dataAt proves nothing of
 * the kind — refresh.ts's helper defaults dataAt to `new Date()`, so the
 * single-item refresh and the post-delete repair both supply one having checked
 * exactly one item. That is the Square equivalent of a Shopify webhook patch
 * covering one product, and shopifySweptAt has always refused to count those as
 * a sweep. Only the full pull and the delta refresh confirm the whole catalog,
 * so only they pass it. See attemptSidekickSquareRebuild's upsert for what it
 * is written to and why the reprojection path still writes nothing. */
export async function rebuildSidekickSquareIndex(
  shop: string,
  dataAt?: Date,
  complete?: boolean,
  verifiedAt?: Date,
): Promise<void> {
  for (let attempt = 1; attempt <= SQUARE_REBUILD_ATTEMPTS; attempt += 1) {
    const outcome = await attemptSidekickSquareRebuild(
      shop,
      dataAt,
      complete,
      verifiedAt,
    );
    if (outcome === "settled") return;
  }
  console.warn(
    `Sidekick Square index rebuild abandoned for ${shop}: the catalog watermark advanced under all ${SQUARE_REBUILD_ATTEMPTS} attempts`,
  );
}

/** Stream the local Square variation cache into a staging generation in
 * bounded keyset batches, so a large catalog is never held whole in memory
 * (to-do.md P2-10.4). Ordered by the unique `squareVariationId` cursor, so each
 * batch resumes exactly where the last ended. Per-batch READ COMMITTED
 * snapshots can tear against a concurrent cache write, and the two kinds of
 * write are fenced differently: a CATALOG mutation advances the connection
 * watermark (catalogSyncedAt), so a stage torn against one is caught by the
 * flip's watermark re-check and retried via `generation_moved`; but an
 * INVENTORY webhook updates SquareVariation.inventoryTotal WITHOUT advancing
 * catalogSyncedAt, so a staged inventory value can silently go stale during
 * this (per-500-row, seconds-long) stream. That gap is closed at flip time, not
 * here: flipSquareStageIntoEntries re-reads inventory live from SquareVariation,
 * so the stale staged value is never republished. */
async function stageSquareVariations(
  shop: string,
  generation: string,
): Promise<void> {
  let cursor: string | null = null;
  for (;;) {
    const where: Prisma.SquareVariationWhereInput = {
      shop,
      ...(cursor ? { squareVariationId: { gt: cursor } } : {}),
    };
    const rows = await prisma.squareVariation.findMany({
      where,
      orderBy: { squareVariationId: "asc" },
      take: STAGE_BATCH_SIZE,
      select: {
        squareVariationId: true,
        squareItemId: true,
        sku: true,
        name: true,
        inventoryTotal: true,
        priceCents: true,
        currency: true,
        item: {
          select: { name: true, categoryName: true, status: true },
        },
      },
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].squareVariationId;
    const staged = rows.flatMap((variation) => {
      const normalizedSku = normalizeSidekickSku(variation.sku);
      return normalizedSku
        ? [
            {
              shop,
              source: "SQUARE" as const,
              generation,
              sourceId: variation.squareVariationId,
              parentId: variation.squareItemId,
              sku: variation.sku?.trim() || normalizedSku,
              normalizedSku,
              name: variation.item.name,
              variant: variation.name,
              category: variation.item.categoryName,
              status: variation.item.status,
              inventory: variation.inventoryTotal,
              priceCents: variation.priceCents,
              currency: variation.currency,
            },
          ]
        : [];
    });
    if (staged.length > 0) {
      await prisma.sidekickStage.createMany({
        data: staged,
        skipDuplicates: true,
      });
    }
    if (rows.length < STAGE_BATCH_SIZE) break;
  }
}

async function attemptSidekickSquareRebuild(
  shop: string,
  dataAt: Date | undefined,
  complete: boolean | undefined,
  verifiedAt: Date | undefined,
): Promise<SquareRebuildOutcome> {
  // BEFORE the variation read, never alongside it: a watermark captured
  // concurrently with the rows it is supposed to stamp proves nothing, and one
  // captured AFTER could stamp older rows with a newer generation's watermark.
  const generation = await readSquareCacheGeneration(prisma, shop);
  const stageId = randomUUID();
  await sweepOrphanedStages(shop, "SQUARE");
  // Stream the cache into staging (bounded memory) before taking the writer
  // lock; the flip below verifies the watermark still matches and swaps
  // atomically, retrying if a concurrent refresh moved it under the stream.
  await stageSquareVariations(shop, stageId);
  const connected = generation.connectionId !== null;
  // No dataAt means "reproject the local cache", not "stamp this with the
  // connection watermark". Falling back to catalogSyncedAt for the FENCE is
  // what made every merchant-initiated repair a silent no-op (to-do.md P1-4.2):
  // deleteSquareItem's tombstone cascades the cache rows away WITHOUT advancing
  // catalogSyncedAt, so the stored squareDataAt (set by the last refresh) was
  // already strictly ahead of it, the recency guard below bailed, and the
  // rebuild reported "settled" having deleted nothing and republished nothing.
  const reprojection = dataAt === undefined;
  const effectiveDataAt = dataAt ?? generation.catalogSyncedAt ?? null;
  const inferredComplete =
    connected && (complete ?? Boolean(generation.catalogSyncedAt));
  const canSetCompleteness =
    complete !== undefined || Boolean(generation.catalogSyncedAt);

  let outcome: SquareRebuildOutcome = "settled";
  try {
    await prisma.$transaction(async (tx) => {
      await lockSidekickSource(tx, shop, "SQUARE");
      const current = await readSquareCacheGeneration(tx, shop);
      // A different Square account owns this shop now: the rows in hand describe
      // a merchant that is no longer connected. Not retryable — drop them.
      if (current.connectionId !== generation.connectionId) return;
      if (!sameSquareWatermark(current, generation)) {
        outcome = "generation_moved";
        return;
      }
      const state = await tx.sidekickReadState.findUnique({ where: { shop } });
      // The recency guard stops an OLDER generation's rows from overwriting a
      // NEWER generation's. A reprojection is not a generation: it asserts no
      // data time, it just republishes the cache as it stands, so it has
      // nothing to lose the comparison with and is always safe to apply.
      if (
        !reprojection &&
        effectiveDataAt &&
        state?.squareDataAt &&
        state.squareDataAt > effectiveDataAt
      ) {
        // The guard protects the ROWS and the data clock from an older
        // generation; it must not discard the VERIFICATION instant with them.
        // The clocks it compares are differently sourced — the single-item
        // refresh stamps squareDataAt with the server's now, a delta carries
        // Square's own latest_time, which lags it — so the common
        // single-item-then-delta flow lands here on every delta over a quiet
        // catalog, and dropping verifiedAt too reported the shop stale forever
        // despite successful whole-catalog confirmations (PR review P1). The
        // verification statement survives the row race on its own merits: the
        // losing delta still read the WHOLE catalog at its start instant, a
        // window that includes the very change the newer published rows carry.
        if (connected && verifiedAt) {
          // updateMany, not update, for the same reason markAuthFailed uses
          // it: a concurrent disconnect deleting the row must make this stamp
          // a no-op, never a throw inside the flip transaction.
          await tx.sidekickReadState.updateMany({
            where: { shop },
            data: {
              squareVerifiedAt: laterOf(state.squareVerifiedAt, verifiedAt),
            },
          });
        }
        return;
      }
      await tx.sidekickSkuEntry.deleteMany({
        where: { shop, source: "SQUARE" },
      });
      await flipSquareStageIntoEntries(tx, shop, stageId);
      // The VERIFICATION instant, which is a DIFFERENT question from the data
      // stamp below and needs its own column because the two answers came apart
      // in production. squareDataAt says "how old is the data behind this
      // index"; it carries Square's own latest_time, the newest catalog CHANGE,
      // so a catalog nobody edits freezes it, and freshness() measuring from it
      // reported a shop with daily successful refreshes as permanently stale.
      // squareVerifiedAt says "when did a refresh last CONFIRM this index
      // against Square", which is what staleness actually asks, and it is what
      // freshness() measures from now.
      //
      // Written only when the CALLER asserts it, never derived from dataAt.
      // That is what stops this from recreating the very bug the stamp comment
      // below guards against: a reprojection republishes the LOCAL cache and
      // passes no verifiedAt, so it still moves neither clock and still cannot
      // suppress the staleness signal the read path shows the merchant. The
      // single-item refresh passes none either, even though refresh.ts's helper
      // defaults it a dataAt: it confirmed ONE item, the same way a Shopify
      // webhook patch covers one product, and shopifySweptAt has always refused
      // to count those as a sweep. Only the full pull and the delta refresh
      // (whose begin_time window Square answers in full, deletions included)
      // confirm the whole catalog, and they pass the instant they STARTED
      // reading Square rather than the instant this commits, exactly as
      // replaceSidekickShopifyIndex stamps shopifySweptAt from a snapshotAt
      // taken before its crawl.
      const verified = connected && verifiedAt ? verifiedAt : null;
      await tx.sidekickReadState.upsert({
        where: { shop },
        create: {
          shop,
          squareConnected: connected,
          squareComplete: inferredComplete,
          squareDataAt: connected ? effectiveDataAt : null,
          squareVerifiedAt: verified,
        },
        update: {
          squareConnected: connected,
          ...(!connected
            ? { squareComplete: false }
            : !canSetCompleteness
              ? {}
              : { squareComplete: inferredComplete }),
          // A reprojection republishes rows; it does NOT move the stamp. The
          // stamp answers "how old is the data behind this index", and the
          // answer is still the last real Square refresh, so writing anything
          // newer here (including new Date() from a route) would report a stale
          // index as fresh and suppress the staleness signal the read path shows
          // the merchant. Disconnecting clears both clocks.
          ...(!connected
            ? { squareDataAt: null, squareVerifiedAt: null }
            : {
                ...(reprojection ? {} : { squareDataAt: effectiveDataAt }),
                // laterOf for the reason every timestamp on this row uses it:
                // several writers share the row, and a slower run must not drag
                // a shop-wide marker backwards behind a faster later one. The
                // recency guard above cannot cover this on its own — two runs
                // over an unedited catalog carry the SAME effectiveDataAt, so
                // it lets both through and only the order they commit in
                // decides which verification instant lands last.
                ...(verified
                  ? {
                      squareVerifiedAt: laterOf(
                        state?.squareVerifiedAt,
                        verified,
                      ),
                    }
                  : {}),
              }),
        },
      });
    }, {
      // EXPLICIT for the same reason the Shopify flip is, and stated here rather
      // than inherited because inverting the client default (app/db.server.ts)
      // would otherwise have silently dropped this transaction onto five
      // seconds. This is the SQUARE half's flip and it is the same shape as the
      // Shopify one: a deleteMany of every SQUARE entry for the shop followed by
      // a server-side INSERT...SELECT of the whole staged generation. It is the
      // HOLDER of sidekick:SQUARE:<shop>, so it takes the HOLDER's budget: under
      // lock_timeout, so clearSidekickSquareIndex (which blocks on the same key
      // on the longer waiter budget) is granted the lock rather than cancelled
      // with 55P03.
      timeout: SIDEKICK_FLIP_TIMEOUT_MS,
      maxWait: SIDEKICK_FLIP_MAX_WAIT_MS,
    });
  } finally {
    await discardStage(shop, "SQUARE", stageId);
  }
  return outcome;
}

/** Drop the Square half of the index (the merchant disconnected Square).
 *
 *  Runs on the WORKER budget because it BLOCKS on sidekick:SQUARE:<shop>, which
 *  the Square flip above can hold for a full SIDEKICK_FLIP_TIMEOUT_MS. That
 *  budget is sized for the wait (lock_timeout) plus its own statements, so an
 *  ordinary flip is waited out — but a hold that outruns lock_timeout still
 *  ends this transaction, as a Postgres 55P03 at the 30s mark, and failing
 *  leaves the index claiming a Square connection that is gone.
 *
 *  IT HAS NO PRODUCTION CALLER, and the first one has to pick a recovery story
 *  before adding itself, because "nothing awaits an HTTP response" is not one:
 *  either call it from something holding a durable queue row (WebhookInbox or a
 *  SyncJob, which replay a 55P03 or a P2028 on a later attempt), or give it a
 *  write path
 *  of its own with a documented fallback the way the Catalog eviction did. That
 *  constraint is enforced at test time in tests/prisma-transaction-budget.test.ts
 *  rather than left to this comment. */
export async function clearSidekickSquareIndex(shop: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockSidekickSource(tx, shop, "SQUARE");
    await tx.sidekickSkuEntry.deleteMany({
      where: { shop, source: "SQUARE" },
    });
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: { shop, squareConnected: false, squareComplete: false },
      update: {
        squareConnected: false,
        squareComplete: false,
        // Both clocks, together: the data behind the index is gone, and so is
        // any claim that it was ever confirmed against this Square account.
        squareDataAt: null,
        squareVerifiedAt: null,
      },
    });
  }, writeBudget("worker"));
}

/** Publish the Catalog page's counts into the Sidekick read model.
 *
 *  DELIBERATELY ON A SHORT EXPLICIT BUDGET, and that is load-bearing (to-do.md
 *  P2-10.5, and the retired advisory-lock-budgets item). This is fired
 *  DETACHED (void) from getComparisonContext on
 *  EVERY Catalog page load, and it takes a BLOCKING pg_advisory_xact_lock, so two
 *  loads for the same shop serialize against each other. While the global budget
 *  was 55s the loser held one of about five pooled connections for up to 55
 *  seconds with nothing awaiting it: invisible at this call site, and paid for by
 *  page loads, the /readyz database check and the inbox drain failing their own
 *  maxWait somewhere else. The work under the lock is four small statements, so
 *  SIDEKICK_COUNTS_WRITE_TIMEOUT_MS is not a compromise here, it is the correct
 *  budget: a merchant who never gets their counts written is strictly better off
 *  than a process that cannot open a transaction. Stated rather than inherited
 *  so a client-default change made for an unrelated reason cannot move the bound
 *  on a blocking advisory lock. */
export async function persistSidekickCatalogCounts(
  shop: string,
  counts: Record<string, number>,
  dataAt = new Date(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Same per-shop serialization as the index writers: without it the
    // compare-then-upsert below is a read-modify-write two page loads can
    // interleave, and the loser's UPDATE (built from the older snapshot) still
    // lands. The counts are shop-wide rather than per-source, so they take
    // their own lock key — each transaction holds exactly one, so no writer can
    // deadlock against the SHOPIFY/SQUARE holders.
    await lockSidekickCounts(tx, shop);
    const installed = await tx.session.findFirst({
      where: { shop },
      select: { id: true },
    });
    if (!installed) return;
    // Counts come from a comparison snapshot and are written detached, so two
    // page loads can finish out of order and the write that ARRIVES second can
    // be the one built from the OLDER snapshot. Apply only when the stored
    // snapshot time is at or behind this one — the same rule the Shopify and
    // Square halves above already use (to-do.md P2-6.1).
    const state = await tx.sidekickReadState.findUnique({
      where: { shop },
      select: { catalogCountsDataAt: true },
    });
    if (state?.catalogCountsDataAt && state.catalogCountsDataAt > dataAt) return;
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: { shop, catalogCounts: counts, catalogCountsDataAt: dataAt },
      update: { catalogCounts: counts, catalogCountsDataAt: dataAt },
    });
  }, {
    timeout: SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
    maxWait: SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS,
  });
}

const backgroundSquareRefreshes = new Map<string, Promise<void>>();
// Shops whose index was invalidated again while their rebuild was already
// running. Both structures are keyed by shop and both are cleared when the
// rebuild settles, so neither can outlive the work it describes.
const backgroundSquareRefreshesDirty = new Set<string>();

/** When the index last saw the WHOLE catalog. Webhook patches are per product,
 * so they cannot stand in for a sweep: a shop with steady product traffic would
 * otherwise look perpetually fresh while products created outside the patched
 * set (Shopify sends no products/update for them) stayed missing. `sweptAt`
 * falls back to `dataAt` for rows written before sweeps were tracked
 * separately. */
function shopifySweptAt(
  state: {
    shopifyDataAt: Date | null;
    shopifySweptAt?: Date | null;
  } | null,
): Date | null {
  return state?.shopifySweptAt ?? state?.shopifyDataAt ?? null;
}

/** Whether a WHOLE-CATALOG sweep finished recently enough that queueing
 * another one right now would be pure churn.
 *
 * Age only. Deliberately NOT gated on `shopifyComplete`, which is a different
 * question with a different answer: sweepShopifyVariants stops at
 * SWEEP_MAX_PAGES x SWEEP_PAGE_SIZE variants (SWEEP_VARIANT_CEILING) and reports
 * `partial: true` past that, and replaceSidekickShopifyIndex turns that
 * straight into `shopifyComplete: false`. So for any shop above the cap the
 * flag is false FOREVER. A completeness-gated cooldown could never be satisfied
 * there, so every single page load would enqueue a rebuild: the exact flooding
 * the durable CATALOG_REBUILD job exists to prevent, and re-running the crawl
 * instantly would not have made the index any less partial anyway.
 * Completeness belongs to the READ path (freshness() below uses it to tell the
 * caller the index is not authoritative), not to the re-crawl decision. */
function shopifySweepIsRecent(
  state: {
    shopifyDataAt: Date | null;
    shopifySweptAt?: Date | null;
  } | null,
): boolean {
  const sweptAt = shopifySweptAt(state);
  return Boolean(sweptAt && Date.now() - sweptAt.getTime() <= SHOPIFY_FRESH_MS);
}

/**
 * Hand a cold or stale Sidekick Shopify index to the durable CATALOG_REBUILD
 * job instead of crawling Shopify from the request that noticed it
 * (to-do.md P2-8.3).
 *
 * This is reached after paid authentication and from Sidekick repair paths.
 * These paths must not spend the interactive Shopify budget on a multi-page
 * catalog sweep. Webhook ingestion and inventory sync share that budget. A
 * detached crawl uses the same budget as an awaited crawl. The worker rebuilds
 * the persisted index with its larger, resumable budget.
 *
 * THREE layers stop a per-page-load caller from queuing a crawl per page load,
 * and the third is the one that makes the set complete rather than merely
 * usually sufficient:
 *
 *  1. One indexed state read short-circuits below while the last whole sweep is
 *     still recent. This is the SUCCEEDED half of the cooldown, and it carries
 *     the healthy case at the cost of a single lookup.
 *  2. enqueueCatalogRebuild's (type, shop) admission gate collapses everything
 *     else onto the rebuild already queued or running.
 *  3. That same gate refuses admission for CATALOG_REBUILD_FAILURE_COOLDOWN_MS
 *     after the shop's last rebuild DIED. This is the ATTEMPTED half, and
 *     without it layers 1 and 2 are both satisfied forever by a shop whose
 *     rebuild keeps failing: `shopifySweptAt` is written only inside the flip
 *     transaction, so a failed rebuild leaves layer 1 permanently unsatisfied,
 *     and a dead-lettered job holds no admission slot, so layer 2 waves the next
 *     one through. See the long comment on CATALOG_REBUILD_FAILURE_COOLDOWN_MS
 *     for the full cycle and why the cooldown reads the durable job row rather
 *     than a second attempted-at column here.
 *
 * The read path is untouched: callers keep serving the last persisted snapshot
 * with its existing stale/syncing metadata while the job runs (or while a failed
 * one is cooling down), and never block on it.
 */
export async function queueSidekickShopifyIndexRebuild(
  shop: string,
): Promise<void> {
  try {
    const state = await prisma.sidekickReadState.findUnique({
      where: { shop },
      select: { shopifyDataAt: true, shopifySweptAt: true },
    });
    if (shopifySweepIsRecent(state)) return;
    const queued = await enqueueCatalogRebuild(shop);
    // The deferral is otherwise completely silent. This path runs from the
    // `/app` layout loader, so it is the FIRST place a wedged shop shows up, and
    // without this line the only observable symptom is "no rebuild ever runs"
    // with nothing naming the dead job that caused it. Warn, not error: a
    // deferral is the gate working as designed.
    if (queued.deferredByRecentFailure) {
      console.warn(
        `Sidekick Shopify index rebuild for ${shop} deferred by the failure ` +
          `cooldown; the last rebuild dead-lettered as job ${queued.id}`,
      );
    }
  } catch (error) {
    // A page load must never fail, or even slow down, because the queue write
    // did. The next load re-evaluates the same staleness and tries again.
    console.error(
      `Failed to queue a Sidekick Shopify index rebuild for ${shop}`,
      error,
    );
  }
}

/** Coalesce request-triggered Square read-model repairs per process/shop.
 *
 * A COALESCING LATCH, not a drop. Dropping the second of two overlapping calls
 * reproduces the bug this path exists to fix: delete A starts rebuild R1, then
 * delete B commits its tombstone while R1 is still streaming, so R1 may already
 * have staged B's rows. The generation fence cannot catch that, because a
 * tombstone removes cache rows WITHOUT advancing
 * SquareConnection.catalogSyncedAt, so R1's watermark re-check still matches and
 * it publishes an index that still contains the item B just deleted. A call
 * arriving mid-flight therefore sets a dirty flag, and the settled rebuild
 * re-runs exactly once. That also bounds a bulk delete of N items to one
 * trailing restage rather than N rebuilds. The rebuild itself is
 * generation-fenced in PostgreSQL, so the re-run cannot lose to a concurrent
 * refresh. */
export function refreshSidekickSquareIndexInBackground(shop: string): void {
  if (backgroundSquareRefreshes.has(shop)) {
    backgroundSquareRefreshesDirty.add(shop);
    return;
  }
  startBackgroundSquareRefresh(shop);
}

function startBackgroundSquareRefresh(shop: string): void {
  const refresh = rebuildSidekickSquareIndex(shop)
    .catch((error) => {
      console.error(`Sidekick Square index repair failed for ${shop}`, error);
    })
    .finally(() => {
      // Cleared BEFORE the re-run, so the trailing rebuild registers itself as
      // the new in-flight entry and can in turn latch a call that lands during
      // it. `delete` returning true is the "someone asked while we were busy"
      // signal, which also clears the flag in the same step.
      backgroundSquareRefreshes.delete(shop);
      if (backgroundSquareRefreshesDirty.delete(shop)) {
        startBackgroundSquareRefresh(shop);
      }
    });
  backgroundSquareRefreshes.set(shop, refresh);
}

/** When a refresh last CONFIRMED the Square half against Square.
 *
 * Falls back to `squareDataAt` when null, which is exactly what a row written
 * before the two clocks were split reports: those rows degrade to the old
 * behaviour rather than flipping to "fresh" on a verification that was never
 * recorded, and self-heal on the shop's next refresh. */
function squareVerifiedAt(
  state: {
    squareDataAt: Date | null;
    squareVerifiedAt?: Date | null;
  } | null,
): Date | null {
  return state?.squareVerifiedAt ?? state?.squareDataAt ?? null;
}

function freshness(state: ReadState | null, now = new Date()) {
  // Age is measured from the last FULL sweep, not from the last per-product
  // patch: only a sweep bounds how stale the parts of the catalog nobody sent
  // a webhook about can be.
  const sweptAt = shopifySweptAt(state);
  const shopifyAge = sweptAt ? now.getTime() - sweptAt.getTime() : null;
  // The Square half is measured from its VERIFICATION clock for the same
  // reason. It used to be measured from squareDataAt, which cannot answer the
  // question: that stamp carries SquareConnection.catalogSyncedAt, Square's own
  // latest_time, so it dates the newest catalog CHANGE and not the last
  // successful sync. A merchant who had not edited their Square catalog for
  // half an hour was told "Square: stale" and stayed told it forever, however
  // many deltas and full refreshes succeeded afterwards.
  const verifiedAt = squareVerifiedAt(state);
  const squareAge = verifiedAt ? now.getTime() - verifiedAt.getTime() : null;
  const shopifyFresh =
    state?.shopifyComplete === true &&
    shopifyAge !== null &&
    shopifyAge <= SHOPIFY_FRESH_MS;
  const squareFresh =
    state?.squareConnected !== true ||
    (state.squareComplete === true &&
      squareAge !== null &&
      squareAge <= SQUARE_FRESH_MS);
  const hasRequiredData =
    Boolean(state?.shopifyDataAt) &&
    (state?.squareConnected !== true ||
      (state.squareComplete === true && Boolean(state.squareDataAt)));
  const status: ReadStatus = !hasRequiredData
    ? "insufficient_data"
    : shopifyFresh && squareFresh
      ? "ok"
      : "stale";
  return {
    status,
    complete: shopifyFresh && squareFresh,
    metadata: {
      checked_at: now.toISOString(),
      shopify: {
        connected: true,
        complete: state?.shopifyComplete === true,
        fresh: shopifyFresh,
        ...(state?.shopifyDataAt
          ? { as_of: state.shopifyDataAt.toISOString() }
          : {}),
      },
      square: {
        connected: state?.squareConnected === true,
        complete:
          state?.squareConnected !== true || state?.squareComplete === true,
        fresh: squareFresh,
        // `as_of` stays the DATA clock, unchanged: it is how old the Square
        // data behind the index is, and that is what a model reasoning about
        // "when was this true" needs. `verified_at` is added ALONGSIDE it
        // rather than replacing it, because `fresh` is now derived from a
        // different clock and a response that reported one timestamp while
        // deciding on another would be unreadable. Additive: both are optional
        // here and in extensions/sidekick-tools/tools.json, so a legacy row
        // (no verification recorded yet) emits exactly the shape it always did.
        ...(state?.squareDataAt
          ? { as_of: state.squareDataAt.toISOString() }
          : {}),
        ...(state?.squareVerifiedAt
          ? { verified_at: state.squareVerifiedAt.toISOString() }
          : {}),
      },
    },
  };
}

/** One aggregated row of the deduplicated sample. */
interface SkuEntryGroup {
  normalizedSku: string;
  _min: {
    sku: string | null;
    name: string | null;
    variant: string | null;
    category: string | null;
  };
  _max: {
    name: string | null;
    variant: string | null;
    category: string | null;
  };
}

/** A field the sources agree on, or null.
 *
 *  Shopify and Square can both carry the same SKU with different metadata, and
 *  min = max is exactly "every row that has this field says the same thing".
 *  Disagreement collapses to null so the scope and variant rules fail closed
 *  instead of silently preferring whichever source sorted first. SQL min()/max()
 *  ignore NULLs, so one source having the field and the other not still yields
 *  the value that exists — the same rule the in-memory merge used.
 *
 *  Compared NORMALIZED, not raw. Raw comparison made "Loose Leaf" (Shopify) and
 *  "loose leaf" (Square) a disagreement, which nulled the category — and since
 *  the scope filter selects on category, the row then fell out of the scope
 *  entirely and the tool refused where a recommendation existed. The consumer
 *  of this value folds it with exactly this function before doing anything with
 *  it, so two spellings it cannot tell apart were never a disagreement to begin
 *  with. The min raw value is returned, deterministically, as the display
 *  spelling.
 *
 *  What this does NOT prove: min and max are the lexicographic extremes, so a
 *  third spelling sorting between two that agree is not seen here. That is the
 *  price of deciding in SQL, and it fails in the safe direction for the case
 *  that matters — a genuinely different category still sorts outside a pair of
 *  case variants far more often than not, and the scope rule refuses on
 *  ambiguity rather than guessing. */
function agreedText(
  minimum: string | null,
  maximum: string | null,
): string | null {
  if (minimum === null) return null;
  return normalizeCatalogText(minimum) === normalizeCatalogText(maximum)
    ? minimum
    : null;
}

function contextEntry(
  group: SkuEntryGroup,
  scopeSelected: boolean,
): SkuContextEntry {
  const category = agreedText(group._min.category, group._max.category);
  return {
    // A display spelling, deterministically chosen. Never null: the SKU is the
    // one field the whole engine keys off.
    sku: group._min.sku ?? group.normalizedSku,
    name: agreedText(group._min.name, group._max.name),
    variant: agreedText(group._min.variant, group._max.variant),
    // Two spellings of a family the scope decision already PROVED are one are
    // not a disagreement. When a scope was selected the sample was filtered to
    // its labels in SQL, so every row behind this group carries one of them and
    // the group belongs to the scope whatever each source called it; nulling
    // the field here would drop it back out of the scope it was fetched for,
    // which is how the dual-platform case lost exactly the rows that proved
    // itself. The min spelling stands in, deterministically. Unscoped samples
    // keep failing closed: nothing there proves anything about the labels.
    category: category ?? (scopeSelected ? group._min.category : null),
  };
}

/** The words of one label or request, folded the way the scope rule folds
 *  catalog text. It mirrors the engine's own tokenization: split on anything
 *  that is neither a letter nor a digit, then drop single characters. A label
 *  ranked below as "shares a word with the request" therefore shares it by the
 *  same definition the scope decision worked from.
 *
 *  The engine's stop-word list is deliberately NOT applied here. That list
 *  exists to stop a common word from DECIDING a scope; this function only
 *  ORDERS labels a merchant will read, and the worst a match on a common word
 *  can do is move one label up one place. */
function categoryTokens(value: string | null | undefined): Set<string> {
  return new Set(
    normalizeCatalogText(value)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length > 1),
  );
}

/**
 * The store's own category labels, ordered for a merchant who has to pick one.
 *
 * An ambiguous_scope refusal says the product type named none of the store's
 * categories, and then leaves the merchant to guess what those categories are.
 * The labels are already in hand, because the scope decision reads the whole
 * label space ordered by how many rows carry each label, so answering that
 * question costs no query.
 *
 * Labels that share a word with the requested product type come first, and more
 * shared words rank higher: those are the near misses the merchant most likely
 * meant. Every other label keeps the row-count order it arrived in, so the
 * biggest shelves lead. Ties break on that same arrival order, which makes the
 * list a function of the catalog rather than of sort internals.
 */
function rankStoreCategories(
  labels: string[],
  productType: string | null | undefined,
): string[] {
  const requested = categoryTokens(productType);
  // No product type, nothing to rank against: row count is the whole order.
  if (requested.size === 0) return labels;
  return labels
    .map((label, position) => {
      let shared = 0;
      for (const token of categoryTokens(label)) {
        if (requested.has(token)) shared += 1;
      }
      return { label, position, shared };
    })
    .sort(
      (left, right) =>
        right.shared - left.shared || left.position - right.position,
    )
    .map((entry) => entry.label);
}

export async function getSidekickSkuRecommendation(
  shop: string,
  input: SidekickSkuRecommendationInput,
) {
  // Phase 1: the shop's WHOLE category label space, in parallel with the read
  // state. The scope rule weighs a category token by how many labels carry it,
  // so it has to see every label — filtering first and deciding second would
  // judge the deciding token against a set that no longer contains its rivals.
  // This is cheap: one grouped read of an indexed column.
  const [state, labelGroups] = await Promise.all([
    prisma.sidekickReadState.findUnique({
      where: { shop },
      select: READ_STATE_SELECT,
    }),
    prisma.sidekickSkuEntry.groupBy({
      by: ["category"],
      // NULL is not a label, and it must not spend one of the 501 slots. It did:
      // a shop with 500 real labels and a single unlabelled row produced 501
      // groups, the +1 probe fired, and every recommendation for that shop
      // refused as ambiguous_scope over a label space that was never truncated.
      where: { shop, category: { not: null } },
      _count: { category: true },
      orderBy: { _count: { category: "desc" } },
      // The extra label detects a label space bigger than the decision can
      // read, the same +1 probe the row sample uses.
      take: CATEGORY_LABEL_LIMIT + 1,
    }),
  ]);
  const labelSpaceTruncated = labelGroups.length > CATEGORY_LABEL_LIMIT;
  const labelSpace = labelGroups.map((group) => group.category);
  // Rows with no category never enter the label space (they name no family).
  // They are still fetched in the unscoped sample below, because a shop that
  // labels nothing still has a catalog worth reading; once a scope IS selected
  // they are excluded, since an unlabelled row cannot be shown to belong to it.
  let scope: CategoryScopeDecision = labelSpaceTruncated
    ? { outcome: "ambiguous", labels: [] }
    : chooseCategoryScope(labelSpace, input.productType);

  // Phase 1b, only when labels TIED: the one refusal the shop's own rows can
  // overturn. Two labels that carry the same products are two spellings of one
  // family, which is what a dual-platform shop produces whenever Shopify and
  // Square word a shelf differently. The label space alone cannot show that, so
  // the pairs are read here, for the tied labels only, and the same decision is
  // taken again with the evidence in hand. Untied requests pay nothing.
  if (scope.tiedLabels?.length) {
    const tieRows = await prisma.sidekickSkuEntry.groupBy({
      by: ["category", "normalizedSku"],
      where: { shop, category: { in: scope.tiedLabels } },
      // Deterministic, so the +1 probe below means the same thing on every run.
      orderBy: [{ category: "asc" }, { normalizedSku: "asc" }],
      take: TIE_EVIDENCE_LIMIT + 1,
    });
    // A tie decided from a truncated view of the pairs is decided from evidence
    // we know is incomplete, exactly like the truncated label space above, so it
    // keeps refusing rather than merging on a partial overlap.
    if (tieRows.length <= TIE_EVIDENCE_LIMIT) {
      scope = chooseCategoryScope(
        labelSpace,
        input.productType,
        tieRows.map((row) => ({
          category: row.category,
          sku: row.normalizedSku,
        })),
      );
    }
  }

  // Phase 2: the targeted, SQL-deduplicated sample. GROUP BY "normalizedSku"
  // means the same SKU carried by both Shopify and Square costs ONE slot of the
  // budget instead of two, which is what the budget was quietly being spent on
  // for every synced shop.
  const grouped = await prisma.sidekickSkuEntry.groupBy({
    by: ["normalizedSku"],
    where: {
      shop,
      ...(scope.outcome === "selected"
        ? { category: { in: scope.labels } }
        : {}),
    },
    _min: { sku: true, name: true, variant: true, category: true },
    _max: { name: true, variant: true, category: true },
    // Descending, as before: when the sample IS truncated the highest codes are
    // the ones a numeric scheme continues from, so they are the ones to keep.
    orderBy: { normalizedSku: "desc" },
    take: SIDEKICK_CONTEXT_LIMIT + 1,
  });

  const snapshot = freshness(state);
  // Truncation now means "the SELECTED SCOPE holds more distinct SKUs than the
  // sample can carry", not "the shop does". `sample_scope` below is what makes
  // that readable rather than a silently changed meaning.
  const sampleTruncated = grouped.length > SIDEKICK_CONTEXT_LIMIT;
  const sampledRows = grouped.slice(0, SIDEKICK_CONTEXT_LIMIT);
  const context = sampledRows.map((group) =>
    contextEntry(group, scope.outcome === "selected"),
  );
  const resultStatus: ReadStatus = sampleTruncated
    ? "insufficient_data"
    : snapshot.status;
  const generated: CatalogRecommendationResult | null =
    // "stale" runs the engine too: the index still holds the merchant's real
    // rows, and the owner's call is that an unverified snapshot recommends
    // with the best of its availability rather than refusing. The one thing
    // staleness genuinely weakens is the uniqueness check, and the warning
    // below says exactly that next to the candidate. insufficient_data still
    // refuses — there is nothing to pattern-match — and a truncated sample
    // already folded into it above.
    resultStatus !== "ok" && resultStatus !== "stale"
      ? null
      : scope.outcome === "ambiguous"
        ? // The scope is already known to be unprovable, and the engine would
          // only rediscover that at the cost of a pass over the whole sample.
          // The sample is still fetched (unfiltered) because the evidence below
          // is returned on refusals too — a merchant reads it to work out which
          // product type to supply. The decision carries the tied labels when
          // that is WHY it is unprovable, so the refusal can name them.
          refuseScope(scope)
        : recommendSkuFromCatalog(
            context,
            {
              name: input.productName,
              productType: input.productType,
              variant: input.variantName,
            },
            scope,
          );
  const refusal: CatalogRecommendationRefusal | null =
    generated?.outcome === "refused" ? generated : null;
  // An unproven scope is not a snapshot problem, so it must not be reported as
  // one: it overrides the freshness-derived status, while the other reasons
  // leave the snapshot's own status alone. A tie is an unproven scope too, and
  // it reports the SAME status: the reason says which kind it was, and the
  // status stays the one thing the model was taught to branch on.
  const status: RecommendationStatus =
    refusal && isScopeRefusalReason(refusal.reason)
      ? "ambiguous_scope"
      : resultStatus;
  // The pure no-match refusal is the one refusal that names nothing the
  // merchant can act on. It reports that the product type matched none of the
  // store's categories and stops there, so Sidekick asks a question the
  // merchant cannot answer without going to look. The labels come back with the
  // refusal instead, and the merchant picks one.
  //
  // tied_scope_labels is excluded on purpose: its warning already names the two
  // labels that tied, and those two ARE the choice. A dozen more labels next to
  // them would only bury the answer.
  const offeredCategories =
    refusal?.reason === "ambiguous_scope"
      ? rankStoreCategories(
          labelSpace.filter((label): label is string => label !== null),
          input.productType,
        )
      : [];
  const storeCategories = offeredCategories.slice(0, STORE_CATEGORY_OFFER_LIMIT);
  // Cut either by the offer cap or by the label read itself. The second case is
  // the one that makes this worth saying: an overflowed label space is WHY the
  // refusal happened, and it is exactly when the merchant most needs to be told
  // the list is partial. Partial options still beat none, so the top labels go
  // out either way.
  const storeCategoriesTruncated =
    labelSpaceTruncated || offeredCategories.length > storeCategories.length;
  let recommendation:
    | (SkuSuggestion & {
        rule: CatalogRecommendationRule;
        assignment_ready: boolean;
      })
    | null = null;
  if (generated?.outcome === "recommended") {
    // Both stored normalizations of every candidate, so a row written before
    // the NFKC alignment cannot make an occupied SKU look free.
    const probeForms = [
      ...new Set(generated.candidates.flatMap(skuProbeForms)),
    ];
    const collisions = await prisma.sidekickSkuEntry.findMany({
      where: { shop, normalizedSku: { in: probeForms } },
      select: { normalizedSku: true },
    });
    const occupied = new Set(collisions.map((row) => row.normalizedSku));
    const unused = generated.candidates.filter(
      (candidate) => !skuProbeForms(candidate).some((form) => occupied.has(form)),
    );
    const sku = unused[0];
    if (sku) {
      recommendation = {
        ...generated.candidate,
        sku,
        alternates: unused.slice(1, 4),
        convention:
          sku === generated.candidate.sku
            ? generated.candidate.convention
            : `${generated.candidate.convention} Occupied candidates were skipped before selecting ${sku}.`,
        rule: generated.rule,
        assignment_ready: generated.assignmentReady,
      };
    }
  }
  // Equal to catalog_rows_considered by construction now that the dedup happens
  // in SQL — the sample is already one entry per distinct normalized SKU. It
  // was an independent count back when the sample was rows. The field stays on
  // the wire because the published Sidekick contract has it, and it is computed
  // rather than aliased so that it stays true if the sample ever stops being
  // deduplicated.
  const distinctSkusConsidered = new Set(
    context
      .map((entry) => normalizeSidekickSku(entry.sku))
      .filter((sku): sku is string => sku !== null),
  ).size;
  // A stale snapshot qualifies the answer instead of withholding it. The
  // status on the wire stays "stale" and the freshness block still carries
  // both clocks, so nothing about the state is hidden; this sentence rides
  // along with whatever else the response has to say.
  const staleSources = [
    { name: "Shopify", ...snapshot.metadata.shopify },
    ...(snapshot.metadata.square.connected
      ? [{ name: "Square", ...snapshot.metadata.square }]
      : []),
  ].filter((source) => !source.complete || !source.fresh);
  const staleSourceSummary =
    staleSources.length === 2 &&
    staleSources[0].complete === staleSources[1].complete
      ? `${staleSources[0].name} and ${staleSources[1].name} indexes are ${
          staleSources[0].complete ? "stale" : "incomplete"
        }`
      : staleSources
          .map(
            (source) =>
              `${source.name} index is ${
                source.complete ? "stale" : "incomplete"
              }`,
          )
          .join(" and the ");
  const verificationTargets = staleSources
    .map((source) => source.name)
    .join(" and ");
  const staleCaveat =
    snapshot.status === "stale"
      ? `The ${staleSourceSummary}, so the uniqueness check covers the snapshot, not changes made since. Verify in ${verificationTargets} before assigning, or retry after the next refresh.`
      : null;
  const withCaveat = (text: string) =>
    staleCaveat ? `${text} ${staleCaveat}` : text;
  const warning = sampleTruncated
    ? "The catalog exceeds Quadru's bounded recommendation sample. No SKU was recommended because the relevant family might be outside it."
    : snapshot.status === "insufficient_data"
      ? "Quadru is still building the catalog index. Retry after it completes."
      : refusal
        ? // Composed, not indexed: a tie names the store's own labels, and
          // this warning is the only place the merchant sees them.
          withCaveat(catalogRefusalMessage(refusal))
        : !recommendation
          ? // The residual case: the engine DID infer a pattern and derived
            // candidates, but the persisted index already holds every one of
            // them. There is no engine reason to report, so the warning has
            // to name that outcome rather than blame the pattern.
            withCaveat(
              "Quadru's inferred pattern produced only candidates that are already used in the indexed catalog.",
            )
          : staleCaveat;
  return fitRecommendationResponse({
    status,
    ...(refusal ? { reason: refusal.reason } : {}),
    catalog_rows_considered: sampledRows.length,
    distinct_skus_considered: distinctSkusConsidered,
    sample_limit: SIDEKICK_CONTEXT_LIMIT,
    sample_truncated: sampleTruncated,
    // Which population `catalog_rows_considered` counted, so the model is never
    // told a single category's sample is the whole catalog's.
    sample_scope: scope.outcome === "selected" ? "category" : "catalog",
    // Only on the refusal that has nothing else to offer. An empty list is not
    // a choice, so a shop with no labels at all keeps both fields off the wire.
    ...(storeCategories.length
      ? {
          store_categories: storeCategories,
          store_categories_truncated: storeCategoriesTruncated,
        }
      : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(recommendation
      ? {
          availability: {
            result: snapshot.complete
              ? "not_found_as_of"
              : "not_found_in_snapshot",
            reservation: false,
            ...snapshot.metadata,
          },
        }
      : {}),
    evidence: buildSkuEvidence(context, input.productName, input.productType),
    freshness: snapshot.metadata,
    ...(warning ? { warning } : {}),
  });
}

/** What the estimator charges for a response as it would go on the wire. */
function responseTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value));
}

/**
 * Shrink a recommendation response until it fits the token limit, in order of
 * what the merchant can most afford to lose.
 *
 * The producers are bounded individually, so this should never fire; it is here
 * because "should never" is not a guarantee for merchant data, and the
 * alternative when the route's gate trips is `temporarily_unavailable` — a
 * useful answer trimmed beats a correct answer replaced by an error.
 */
const EVIDENCE_EXAMPLE_KEYS = [
  "other_examples",
  "neighboring_code_examples",
  "similar_name_examples",
  "category_examples",
] as const;

/**
 * The single reduction step: the cheapest thing left to give up, or null when
 * there is nothing. Returning a NEW value each time is what lets the caller
 * loop — the step is only ever applied to a response that is still too big, and
 * every branch returns something strictly smaller, so the loop terminates.
 */
function reduceRecommendationResponse<
  T extends {
    evidence?: unknown;
    recommendation?: { alternates?: string[] };
    store_categories?: string[];
    store_categories_truncated?: boolean;
  },
>(response: T): T | null {
  const evidence = response.evidence as Record<string, unknown> | undefined;
  if (evidence) {
    // The example arrays first: they are calibration, and the counts and the
    // rule that were derived from them stay.
    const emptied: Record<string, unknown> = { ...evidence };
    let dropped = false;
    for (const key of EVIDENCE_EXAMPLE_KEYS) {
      const value = emptied[key];
      if (Array.isArray(value) && value.length > 0) {
        emptied[key] = [];
        dropped = true;
      }
    }
    if (dropped) {
      return { ...response, evidence: { ...emptied, truncated: true } };
    }
    // Nothing left inside it, so the whole digest goes.
    const withoutEvidence = { ...response };
    delete withoutEvidence.evidence;
    return withoutEvidence;
  }
  // The offered labels go AFTER the evidence, because they are worth more than
  // it: the evidence is calibration a merchant reads, while these labels are the
  // choice the refusal is asking them to make. They still go before the route's
  // gate turns the whole answer into temporarily_unavailable, so a list too long
  // to send shortens rather than taking the answer with it. Trailing entries pop
  // first, since the ranking already put the likeliest labels in front, and the
  // truncation flag says the list is now partial whatever it was before.
  const categories = response.store_categories;
  if (Array.isArray(categories) && categories.length > 0) {
    const shortened = categories.slice(0, -1);
    if (shortened.length > 0) {
      return {
        ...response,
        store_categories: shortened,
        store_categories_truncated: true,
      };
    }
    // One label left and still too big: a single option is not a choice, so the
    // field goes rather than pretending the store has exactly one category.
    const withoutCategories = { ...response };
    delete withoutCategories.store_categories;
    delete withoutCategories.store_categories_truncated;
    return withoutCategories;
  }
  const alternates = response.recommendation?.alternates;
  if (response.recommendation && Array.isArray(alternates) && alternates.length) {
    return {
      ...response,
      recommendation: { ...response.recommendation, alternates: [] },
    };
  }
  return null;
}

/**
 * Shrink until it fits or until there is nothing left to shrink.
 *
 * A LOOP rather than a fixed sequence of checks, because the previous shape —
 * try a thing, check, try the next thing, return — silently depended on the
 * last stage always being enough. It is the route's gate
 * (`responseWithinBudget` in app/routes/api.sidekick.ts) that is the terminal
 * backstop when nothing here is: a response this cannot fit becomes
 * `temporarily_unavailable` rather than something over Shopify's limit.
 *
 * Exported for its own tests. Reaching it through the read model would mean
 * building a catalog that produces an oversized response, and every producer
 * upstream is bounded precisely so that no catalog does — the two facts cannot
 * both be tested through the same door.
 */
export function fitRecommendationResponse<
  T extends {
    evidence?: unknown;
    recommendation?: { alternates?: string[] };
    store_categories?: string[];
    store_categories_truncated?: boolean;
  },
>(response: T): T {
  let fitted = response;
  while (responseTokens(fitted) >= SIDEKICK_RESPONSE_TOKEN_LIMIT) {
    const smaller = reduceRecommendationResponse(fitted);
    if (!smaller) break;
    fitted = smaller;
  }
  return fitted;
}

/** Drop trailing matches until a lookup response fits, and say that it was.
 *  The last match is never dropped: a lookup that answers with nothing is not a
 *  smaller answer, it is a different one. When even that does not fit, the
 *  route's gate is what refuses. */
export function fitLookupResponse<
  T extends { matches: unknown[]; truncated: boolean },
>(response: T): T {
  if (responseTokens(response) < SIDEKICK_RESPONSE_TOKEN_LIMIT) return response;
  const matches = [...response.matches];
  while (
    matches.length > 1 &&
    responseTokens({ ...response, matches }) >= SIDEKICK_RESPONSE_TOKEN_LIMIT
  ) {
    matches.pop();
  }
  // Only when something was actually dropped. A single oversized match is not a
  // truncated list, and saying so would tell the model to ask for the rest of
  // something it already has all of.
  return matches.length < response.matches.length
    ? { ...response, matches, truncated: true }
    : response;
}

export async function getSidekickSkuLookup(shop: string, sku: string) {
  const normalizedSku = normalizeSidekickSku(sku);
  if (!normalizedSku) throw new Error("Provide a sku to look up.");
  const [state, matches] = await Promise.all([
    prisma.sidekickReadState.findUnique({
      where: { shop },
      select: READ_STATE_SELECT,
    }),
    prisma.sidekickSkuEntry.findMany({
      where: { shop, normalizedSku },
      orderBy: [{ source: "asc" }, { sourceId: "asc" }],
      take: SIDEKICK_MATCH_LIMIT + 1,
      select: {
        source: true,
        sku: true,
        name: true,
        variant: true,
        status: true,
        inventory: true,
        priceCents: true,
        currency: true,
      },
    }),
  ]);
  const snapshot = freshness(state);
  const truncated = matches.length > SIDEKICK_MATCH_LIMIT;
  const shopifyMatches = matches.filter(
    (match) => match.source === "SHOPIFY",
  ).length;
  const squareMatches = matches.filter(
    (match) => match.source === "SQUARE",
  ).length;
  const matchStatus =
    shopifyMatches > 1 || squareMatches > 1
      ? "duplicate"
      : shopifyMatches > 0 && squareMatches > 0
        ? "matched"
        : shopifyMatches > 0
          ? "shopify_only"
          : "square_only";
  return fitLookupResponse({
    status: snapshot.status,
    ...(matches.length > 0
      ? { found: true }
      : snapshot.complete
        ? { found: false }
        : {}),
    matches: matches.slice(0, SIDEKICK_MATCH_LIMIT).map((match) => ({
      status: matchStatus,
      source: match.source.toLowerCase(),
      // The sku is NEVER truncated: a shortened SKU is a different SKU, and
      // this tool exists to answer questions about that exact string.
      sku: match.sku,
      ...(match.name
        ? { product: truncateByCodePoints(match.name, MATCH_FIELD_LIMIT) }
        : {}),
      ...(match.variant
        ? { variant: truncateByCodePoints(match.variant, MATCH_FIELD_LIMIT) }
        : {}),
      ...(match.status ? { product_status: match.status } : {}),
      ...(match.inventory !== null ? { inventory: match.inventory } : {}),
      ...(match.priceCents !== null ? { price_cents: match.priceCents } : {}),
      ...(match.currency ? { currency: match.currency } : {}),
    })),
    truncated,
    availability: {
      result:
        matches.length > 0
          ? "found"
          : snapshot.complete
            ? "not_found_as_of"
            : "not_found_in_snapshot",
      ...snapshot.metadata,
    },
  });
}

function catalogCounts(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = ["all", "synced", "needs_review", "shopify_only", "square_only"];
  if (!keys.every((key) => Number.isInteger(record[key]))) return null;
  return Object.fromEntries(keys.map((key) => [key, record[key] as number]));
}

export async function getSidekickCatalogOverview(shop: string) {
  const state = await prisma.sidekickReadState.findUnique({ where: { shop } });
  const counts = catalogCounts(state?.catalogCounts);
  const snapshot = freshness(state);
  const countsFresh =
    state?.catalogCountsDataAt != null &&
    Date.now() - state.catalogCountsDataAt.getTime() <= SHOPIFY_FRESH_MS;
  return {
    status: !counts
      ? "insufficient_data"
      : snapshot.status === "ok" && countsFresh
        ? "ok"
        : "stale",
    ...(counts ? { counts } : {}),
    as_of: state?.catalogCountsDataAt?.toISOString(),
    freshness: snapshot.metadata,
    ...(!counts
      ? {
          warning:
            "Quadru is still building the catalog overview. Try again shortly.",
        }
      : {}),
  };
}

export function temporarilyUnavailable(tool: string) {
  return {
    status: "temporarily_unavailable" as const,
    error: `Quadru's ${tool} data is temporarily unavailable. Please try again.`,
  };
}

export async function withinSidekickDeadline<T, F>(
  operation: () => Promise<T>,
  fallback: F,
  deadlineMs = SIDEKICK_DEADLINE_MS,
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), deadlineMs);
  });
  try {
    return await Promise.race([
      operation().catch((error): F => {
        console.error("Sidekick read-model request failed", error);
        return fallback;
      }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
