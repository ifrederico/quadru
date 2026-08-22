// -----------------------------------------------------------------------
// The merchant-confirmed baseline reconcile, as a DURABLE JOB (to-do.md
// P2-8.2).
//
// Confirming "Review and sync" used to run the whole reconcile inside the POST:
// the merchant's browser held a connection open through a multi-minute sweep of
// every linked variant, a deploy or a proxy timeout mid-run lost the outcome
// (the writes had partly landed, with nothing recording how far they got), and
// the baseline stamp — the thing that unlocks automatic sync — was decided in
// that same request. Now the route validates consent, enqueues a SyncJob and
// returns a job id immediately; this handler executes it and the UI polls.
//
// CONSENT IS NOT WEAKENED BY THE ASYNC GAP:
//  - The route still consumes the one-shot preview token and still refuses a
//    confirm whose regime drifted; nothing is enqueued without a live review.
//  - What was reviewed is FROZEN on the row (authority + mapped location pair +
//    the Square connection generation and catalog snapshot), and the worker
//    re-checks it via assertReviewedContextUnchanged BEFORE this handler runs.
//    A job whose shop changed authority/locations or reconnected Square is
//    dead-lettered, never applied. It does NOT check the merchant's
//    inventorySyncEnabled toggle, and must not: see allowUnenabled below.
//  - The Shopify write grant is re-read from the persisted copy before the
//    reconcile runs (P1-3.3), for the writes this run will actually issue:
//    only a SQUARE-authoritative reconcile pushes stock into Shopify.
//    Permission can be revoked in the admin while the job waits in the queue,
//    and a confirmation only authorizes a write under the conditions that held
//    when it was given.
//  - The baseline is stamped HERE, only after a run that actually completed
//    with zero errors. Accepting the job stamps nothing.
//
// NO WRITE PATH OF ITS OWN: this module adds none. reconcileInventory itself
// re-checks the mapped location pair (returning "not_configured"), the operator
// suspension (returning "suspended"), the App Pricing entitlement (returning
// "billing_denied") and the per-shop gate, so a mapping pulled, a hold placed,
// or a subscription cancelled between confirm and execution stops the job, and,
// because all of those are treated as terminal below, it stops it without ever
// stamping a baseline.
//
// The suspension is the STOP BUTTON for this path (docs/deployment.md): it is
// the only gate here that an operator can throw, because the merchant's toggle
// is deliberately bypassed by allowUnenabled below.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import { clearComparisonContextCache } from "./catalog-compare";
import {
  resolveInventoryAuthority,
  setBaselineConfirmed,
  type ReviewedSyncRegime,
} from "./shop-settings";
import {
  getShopifyGrantedScopes,
  hasShopifyScopes,
  shopifyInventoryWriteScopesFor,
} from "./shopify/access-scopes";
import {
  reconcileInventory,
  type ReconcileOutcome,
} from "./shopify/inventory-sync";
import {
  LOCATION_PAIRING_CHANGED_MESSAGE,
  SyncJobTerminalError,
  enqueueExclusiveSyncJob,
  registerSyncJobHandler,
  type EnqueueExclusiveSyncJobResult,
  type SyncJobContext,
} from "./sync-jobs";

export const RECONCILE_INVENTORY_JOB = "RECONCILE_INVENTORY" as const;

/**
 * What a merchant reads when an operator hold stopped their baseline.
 *
 * Exported because it has two writers. This handler throws it, and an operator
 * running the containment runbook (docs/deployment.md step 2) pastes it into
 * SyncJob.lastError when cancelling queued jobs by hand. Both land in the same
 * critical banner in the Review-and-sync modal, so a merchant must not be able
 * to tell which one cancelled their job. tests/containment-runbook.test.ts
 * holds the runbook to this exact string.
 *
 * It is deliberately the same opening sentence confirm-sync uses when it
 * refuses a suspended shop before consuming the preview token
 * (app/routes/app.settings.tsx): one hold, one voice, whichever gate caught it.
 *
 * "didn't finish", never "nothing was changed": a job lands in RETRYABLE
 * through the errors>0 throw below, AFTER a sweep that committed its
 * successful batches — so a suspended retry (and the runbook stamping
 * PENDING and RETRYABLE alike) reaches merchants whose stock partially
 * moved. A terminal message may not claim more than any attempt of the job
 * can guarantee.
 */
export const SUSPENDED_BASELINE_MESSAGE =
  "Inventory sync is paused for this store while we look into a problem, so this sync didn't finish. Review and sync again once it resumes, or contact support.";

/**
 * What a merchant reads when their own settings moved under a baseline that was
 * already running.
 *
 * Deliberately NOT LOCATION_PAIRING_CHANGED_MESSAGE: the stamp is a
 * compare-and-set over the WHOLE reviewed regime (setBaselineConfirmed in
 * ./shop-settings.ts), so a refusal knows only that something the merchant
 * reviewed changed — the primary source or either location — and a message that
 * named the location pair would be wrong whenever it was the authority that
 * moved.
 *
 * Merchant-facing like every terminal message in this file, for the same
 * reason: failQueueRow copies it into SyncJob.lastError and Settings renders it
 * verbatim. And "wasn't confirmed" rather than "nothing changed" — the run
 * itself completed and its writes stand, it is the BASELINE that was refused.
 */
export const BASELINE_REGIME_CHANGED_MESSAGE =
  "Your sync settings changed while this sync was running, so the baseline wasn't confirmed. Check your primary source and locations in Settings, then review again.";

/**
 * What a merchant reads when the entitlement gate stopped their baseline: the
 * App Pricing check resolved to "no active subscription" before this job could
 * write (see reconcileInventory's allowUnenabled billing check).
 *
 * Merchant-facing for the same reason as the message above — the queue copies
 * it into SyncJob.lastError and Settings renders that verbatim — and terminal
 * for the same reason too: a retry that merely waits for a plan would resume
 * writing a diff nobody re-reviewed, so the merchant chooses a plan and reviews
 * again. "didn't finish", never "nothing changed": an earlier attempt of this
 * job may already have committed successful batches.
 */
export const BILLING_DENIED_BASELINE_MESSAGE =
  "An active subscription is required to sync inventory, so this sync didn't finish. Choose a plan, then run Review and sync again.";

// -----------------------------------------------------------------------
// Enqueue (called by the confirm-sync action)
// -----------------------------------------------------------------------

export interface EnqueueReconcileJobInput {
  shop: string;
  /** The regime the merchant reviewed, straight off the consumed preview
   *  token — never re-derived from live settings, which is the whole point. */
  authority: "SQUARE" | "SHOPIFY";
  squareLocationId: string;
  shopifyLocationGid: string;
  /** The one-shot preview token that was just consumed. It identifies exactly
   *  one review, so it is the natural dedupe key: a retried enqueue whose
   *  response was lost lands on the SAME job instead of syncing twice. */
  reviewToken: string;
  /** SquareConnection.connectedAt / .catalogSyncedAt at confirm time. */
  squareConnectionGeneration: Date | null;
  catalogSnapshotAt: Date | null;
  /** Linked variants the run will consider, for the progress bar. */
  progressTotal?: number;
  reviewedAt?: Date;
}

export async function enqueueReconcileJob(
  input: EnqueueReconcileJobInput,
  db = prisma,
): Promise<EnqueueExclusiveSyncJobResult> {
  return enqueueExclusiveSyncJob(
    {
      type: RECONCILE_INVENTORY_JOB,
      shop: input.shop,
      idempotencyKey: `reconcile:${input.reviewToken}`,
      reviewedAuthority: input.authority,
      reviewedSquareLocationId: input.squareLocationId,
      reviewedShopifyLocationGid: input.shopifyLocationGid,
      reviewedAt: input.reviewedAt ?? new Date(),
      squareConnectionGeneration: input.squareConnectionGeneration,
      catalogSnapshotAt: input.catalogSnapshotAt,
      progressTotal: input.progressTotal ?? 0,
    },
    db,
  );
}

// -----------------------------------------------------------------------
// Handler
// -----------------------------------------------------------------------

export interface ReconcileJobDeps {
  reconcile?: typeof reconcileInventory;
  /** Compare-and-set: stamps the baseline only while the shop still sits in the
   *  regime that was reviewed, and answers with the number of rows it stamped.
   *  Zero is the race this handler must not paper over — see the call site. */
  stampBaseline?: (
    shop: string,
    reviewed: ReviewedSyncRegime,
  ) => Promise<number>;
  clearComparisonCache?: (shop: string) => void;
  /** The shop's persisted Shopify grant. Injected so the scope decision can be
   *  driven in tests without standing up the cache, and defaulted to the
   *  no-API-call reader so the worker never depends on Shopify being reachable
   *  to decide whether it is allowed to write. */
  readGrantedScopes?: (shop: string) => Promise<string[]>;
}

function pluralProducts(count: number): string {
  return `${count} ${count === 1 ? "product" : "products"}`;
}

/**
 * Run one confirmed baseline reconcile.
 *
 * Outcome handling is deliberately asymmetric, because the two failure kinds
 * mean different things:
 *
 *  - "not_configured" / "suspended" / "billing_denied": the world changed under
 *    the confirmation (the mapped location pair was pulled, an operator
 *    suspended this shop's inventory writes, or the subscription that entitles
 *    the store to sync ended). Terminal: retrying cannot help and the merchant
 *    must review again under the new regime. "suspended" and "billing_denied"
 *    are terminal rather than retryable ON PURPOSE. A hold is thrown to stop
 *    writes during an incident, and a job that merely waits out the hold — or
 *    waits for a plan — would resume writing a diff nobody re-reviewed the
 *    moment it is cleared.
 *  - "busy" or a run that reported errors — transient. Thrown as an ordinary
 *    error so the durable queue retries with backoff and dead-letters only
 *    after the attempt budget; re-asserting the authoritative side's truth is
 *    idempotent by value, so a retry is safe.
 *
 * Only the zero-error completion stamps the baseline.
 */
export async function runReconcileInventoryJob(
  context: SyncJobContext,
  deps: ReconcileJobDeps = {},
): Promise<void> {
  const reconcile = deps.reconcile ?? reconcileInventory;
  const stampBaseline = deps.stampBaseline ?? setBaselineConfirmed;
  const clearCache = deps.clearComparisonCache ?? clearComparisonContextCache;
  const readGrantedScopes = deps.readGrantedScopes ?? getShopifyGrantedScopes;
  const { job, log } = context;

  // Scopes can be revoked between confirming a review and executing it — the
  // merchant can pull the app's permissions in the Shopify admin while this
  // job sits in the queue (to-do.md P1-3.3). Re-checked HERE, from the
  // persisted grant, for the same reason the reviewed regime is re-checked:
  // a confirmation authorizes a write under the conditions that held when it
  // was given, and this one no longer holds.
  //
  // Scoped to what this run will ACTUALLY write, which is decided by the
  // reviewed authority (assertReviewedContextUnchanged has already proved it
  // still matches the shop's live setting, and null resolves to SQUARE in the
  // engine, so it resolves the same way here). Under SHOPIFY authority
  // reconcileInventory takes the runShopifyAuthorityReconciliation branch:
  // it reads Shopify levels, writes SQUARE, and skips ensureItemsTracked, so
  // it issues no Shopify inventory mutation at all. Demanding write_inventory
  // there would dead-letter a merchant's baseline over a permission the run
  // never uses.
  //
  // Terminal when it does apply, so the job dead-letters instead of retrying
  // into the same wall, and, critically, the baseline is never stamped. A
  // stamped baseline is what unlocks automatic sync, and unlocking it off a
  // run that was refused permission would leave the shop "enabled" with a
  // sync that cannot write.
  const reviewedAuthority =
    job.reviewedAuthority === "SHOPIFY" ? "SHOPIFY" : "SQUARE";
  const requiredWriteScopes = shopifyInventoryWriteScopesFor(reviewedAuthority);
  if (requiredWriteScopes.length > 0) {
    const grantedScopes = await readGrantedScopes(job.shop);
    if (!hasShopifyScopes(grantedScopes, requiredWriteScopes)) {
      // Merchant-facing wording, matching what confirm-sync says when it
      // catches the same missing grant before the review is consumed. See the
      // note on the "suspended" throw below for why every SyncJobTerminalError
      // message in this file is written for the merchant: the queue copies it
      // into SyncJob.lastError and Settings renders it verbatim.
      log({
        event: "reconcile-job-write-scope-missing",
        jobId: job.id,
        shop: job.shop,
        requiredWriteScopes,
        detail:
          "The persisted Shopify grant no longer covers the writes this baseline would issue; dead-lettered without applying it.",
      });
      throw new SyncJobTerminalError(
        "Quadru doesn't have permission to update inventory in Shopify, so this sync was stopped. Open Quadru from the Shopify admin, approve the updated permissions, then review again.",
      );
    }
  }

  await context.reportProgress({
    message: "Reading current inventory from both platforms…",
  });

  const outcome: ReconcileOutcome = await reconcile(job.shop, {
    // The baseline runs BEFORE the enable toggle unlocks — confirming it is
    // what unlocks it. Every other gate (the operator suspension, the mapped
    // location pair, the Square write scope) still applies inside
    // reconcileInventory. Only the MERCHANT's toggle is bypassed, and only
    // because this run is what turns it on.
    allowUnenabled: true,
    onProgress: async ({ done, total }) => {
      const held = await context.reportProgress({
        done,
        total,
        message: `Syncing ${done} of ${pluralProducts(total)}…`,
      });
      if (!held) {
        // The lease was stolen (this process stalled past it). Progress is not
        // a control path, so the run continues; the new owner owns the outcome.
        log({
          event: "reconcile-progress-fenced",
          jobId: job.id,
          shop: job.shop,
        });
      }
    },
  });

  if (outcome.status === "suspended") {
    // The operator detail lives in the log, not the message. A
    // SyncJobTerminalError's text is written to SyncJob.lastError by
    // failQueueRow (./durable-queue.ts) and Settings renders lastError verbatim
    // in a critical banner in the Review-and-sync modal, so this string is read
    // by the MERCHANT. Naming a database column at them, or referring to them
    // in the third person, gives them a sentence they can neither act on nor
    // recognize as being about their own store. The wording deliberately
    // matches what confirm-sync shows for this same condition
    // (app/routes/app.settings.tsx), so one hold speaks in one voice whether it
    // is caught before the review or after.
    log({
      event: "reconcile-job-suspended",
      jobId: job.id,
      shop: job.shop,
      detail:
        "ShopSettings.inventorySyncSuspendedAt was set before this job ran; dead-lettered without applying the baseline. Clearing the column does not resume it, the merchant reviews and confirms again.",
    });
    throw new SyncJobTerminalError(SUSPENDED_BASELINE_MESSAGE);
  }
  if (outcome.status === "billing_denied") {
    // The subscription ended (or never started) between confirming the review
    // and running it — a durable job can wait, and retry, right across a
    // cancellation. Terminal for the same reason "suspended" is: the write is
    // not authorized now, and a job that resumed the moment a plan appeared
    // would apply a diff nobody re-reviewed. And no baseline stamp, which is
    // what unlocks automatic sync.
    log({
      event: "reconcile-job-billing-denied",
      jobId: job.id,
      shop: job.shop,
      detail:
        "The App Pricing check returned a CONFIRMED denial before this job ran; dead-lettered without applying the baseline. Subscribing does not resume it, the merchant reviews and confirms again.",
    });
    throw new SyncJobTerminalError(BILLING_DENIED_BASELINE_MESSAGE);
  }
  if (outcome.status === "not_configured") {
    // Merchant-facing for the same reason as above: this is what the modal
    // shows. The location pair moved between confirming and running, which the
    // merchant can see and fix in Settings.
    log({
      event: "reconcile-job-not-configured",
      jobId: job.id,
      shop: job.shop,
      detail:
        "The mapped location pair changed between confirm and execution; dead-lettered without applying the baseline.",
    });
    throw new SyncJobTerminalError(LOCATION_PAIRING_CHANGED_MESSAGE);
  }
  if (outcome.status === "busy") {
    throw new Error(
      "Another sync was already running for this store; the baseline will retry shortly.",
    );
  }
  if (outcome.errors > 0) {
    // NO baseline stamp: a partial run must never unlock automatic sync. The
    // per-link failures are already SyncEvents; this message is what the modal
    // shows once the attempt budget is spent.
    throw new Error(
      `The sync finished with ${outcome.errors} ${
        outcome.errors === 1 ? "error" : "errors"
      }. See the activity log in Settings → Resources.`,
    );
  }

  // Earned, not assumed: a completed run with zero errors, and nothing else —
  // and only while the shop is STILL in the regime that was reviewed.
  //
  // The pre-flight consent check (assertReviewedContextUnchanged) ran before
  // this handler started, and the reconcile above takes minutes. A merchant who
  // switched their primary source or their location pair in that window already
  // had this stamp cleared and sync forced off by those setters; re-stamping it
  // unconditionally would hand the enable gate — which only asks whether
  // baselineConfirmedAt is non-null — a confirmed baseline for a regime nobody
  // reviewed. So the setter is a compare-and-set on the FROZEN reviewed regime,
  // resolved the same way the pre-flight check resolves the live column.
  //
  // Zero rows is terminal, like every other consent drift here and for the same
  // reason: a retry cannot put the old regime back, and the merchant has to
  // review again under the new one. The run's writes stand — they were
  // authorized when they were issued — but the toggle stays locked.
  const stamped = await stampBaseline(job.shop, {
    inventoryAuthority: resolveInventoryAuthority(job.reviewedAuthority),
    squareSyncLocationId: job.reviewedSquareLocationId,
    shopifyLocationGid: job.reviewedShopifyLocationGid,
  });
  if (stamped === 0) {
    log({
      event: "reconcile-job-regime-changed-before-stamp",
      jobId: job.id,
      shop: job.shop,
      reviewedAuthority: job.reviewedAuthority,
      reviewedSquareLocationId: job.reviewedSquareLocationId,
      reviewedShopifyLocationGid: job.reviewedShopifyLocationGid,
      detail:
        "ShopSettings no longer matches the reviewed authority + location pair, so the baseline stamp matched no row; the run's writes stand, the baseline is NOT confirmed, and the enable toggle stays locked.",
    });
    throw new SyncJobTerminalError(BASELINE_REGIME_CHANGED_MESSAGE);
  }
  // The baseline just rewrote the secondary side's counts; drop the cached
  // comparison so the discrepancy banner doesn't keep reporting pre-baseline
  // drift.
  clearCache(job.shop);
  await context.reportProgress({
    message: `${pluralProducts(outcome.pushed)} updated.`,
  });
  log({
    event: "reconcile-job-baseline-confirmed",
    jobId: job.id,
    shop: job.shop,
    pushed: outcome.pushed,
    attempts: job.attempts,
  });
}

registerSyncJobHandler(RECONCILE_INVENTORY_JOB, (context) =>
  runReconcileInventoryJob(context),
);
