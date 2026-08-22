// -----------------------------------------------------------------------
// Durable background jobs (to-do.md P2-8.1).
//
// The general model + worker contract behind "move long work out of HTTP
// requests": a merchant-confirmed reconcile (P2-8.2) or a cold catalog rebuild
// (P2-8.3) is PERSISTED as a SyncJob row and executed later by the worker, so
//
//   - a request returns a job id immediately instead of holding a connection
//     open through a multi-minute provider sweep,
//   - a restart mid-run RESUMES the job instead of losing it (or leaving it
//     half-applied with nothing recording how far it got), and
//   - the UI can read real progress off the row.
//
// This queue does NOT re-implement the webhook inbox's coordination. Claiming,
// fencing, lease renewal, completion, retry backoff and dead-lettering all come
// from the shared primitives in durable-queue.ts, which were generalized OUT of
// the P1-2.3 inbox worker; SyncJob merely carries the same lease columns. The
// drain runs on its own supervised timer loop next to the refresh and
// reconciliation drains (startWebhookInboxWorker), so a long job never blocks
// inbox claiming.
//
// CONSENT IS NOT WEAKENED BY MOVING EXECUTION. Two rules keep the merchant's
// explicit confirmation meaningful across the async gap:
//
//  1. What was reviewed is FROZEN on the job (authority + the mapped location
//     pair + the Square connection generation and catalog snapshot the diff was
//     computed against).
//  2. Before dispatch the worker re-reads live settings and the connection and
//     DEAD-LETTERS the job if any of it drifted — a confirmation is only valid
//     for the regime it was given under, the same rule that nulls
//     ShopSettings.baselineConfirmedAt whenever a setter changes authority or
//     locations.
//
// Handlers (registered by P2-8.2/8.3) do the actual work and stay responsible
// for their own gating: the per-shop toggle, the mapped location pair and the
// granted write scopes live in the sync engine they call, and this module adds
// no write path of its own.
// -----------------------------------------------------------------------

import {
  Prisma,
  type PrismaClient,
  type SyncJobStatus,
  type SyncJobType,
} from "@prisma/client";

import prisma from "../db.server";
import {
  DEFAULT_LEASE_RENEW_INTERVAL_MS,
  DurableQueueTerminalError,
  claimQueueRow,
  completeQueueRow,
  failQueueRow,
  queueErrorMessage,
  relinquishQueueRow,
  resolveQueuePolicy,
  runWithLeaseRenewal,
  updateLeasedRow,
  type DurableQueueDelegate,
  type DurableQueuePolicy,
  type LeasedRow,
  type QueueFailureOutcome,
  type QueueLog,
} from "./durable-queue";
import { createLogSink } from "./log-sink";
import { resolveInventoryAuthority } from "./shop-settings";

// -----------------------------------------------------------------------
// Tunables
// -----------------------------------------------------------------------

/** How often the durable-job drain loop runs. Matches the refresh-trigger
 *  drain: a queued job should start within about a second of being enqueued,
 *  and the due scan is a single indexed query. */
export const SYNC_JOB_DRAIN_INTERVAL_MS = 1_000;
/** How many jobs one drain pass will run back-to-back before yielding. Bounds a
 *  single pass; the loop comes straight back for the rest. */
const SYNC_JOB_DRAIN_MAX_PER_PASS = 5;
/** Maximum number of different shops whose jobs may run at once. Jobs for one
 *  shop remain a serial lane, while an unrelated shop is no longer trapped
 *  behind a multi-minute rebuild. */
export const SYNC_JOB_DRAIN_CONCURRENCY = 3;

// -----------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------

/**
 * A job failure no retry can fix: an unregistered job type (a deployment
 * mismatch), or reviewed context that no longer matches the shop's live
 * settings/connection. Dead-lettered immediately rather than burning the
 * attempt budget — and, for the consent case, rather than ever being applied.
 */
export class SyncJobTerminalError extends DurableQueueTerminalError {
  constructor(message: string) {
    super(message);
    this.name = "SyncJobTerminalError";
  }
}

// -----------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------

/** The subset of a SyncJob row the worker reads. */
export interface SyncJobRow {
  id: string;
  type: SyncJobType;
  shop: string;
  idempotencyKey: string;
  reviewedAuthority: string | null;
  reviewedSquareLocationId: string | null;
  reviewedShopifyLocationGid: string | null;
  reviewedAt: Date | null;
  squareConnectionGeneration: Date | null;
  catalogSnapshotAt: Date | null;
  sourceSnapshotId: string | null;
  status: SyncJobStatus;
  attempts: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
  progressTotal: number;
  progressDone: number;
  progressCursor: string | null;
  progressMessage: string | null;
  lastError: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
}

export type LeasedSyncJob = LeasedRow<SyncJobRow>;

/** Accepts the base client or an interactive-transaction client, mirroring
 *  enqueueWebhookDelivery, so a caller can enqueue inside its own transaction
 *  (P2-8.2 consumes a consent token and enqueues in one commit). */
export type SyncJobDb = PrismaClient | Prisma.TransactionClient;

export interface SyncJobLinkResultInput {
  variantLinkId: string;
  /** applied | in_sync | skipped | unsupported_fractional | error */
  outcome: string;
  fromQty?: number | null;
  toQty?: number | null;
  error?: string | null;
}

/** What a handler is given. Everything that writes to the job row is FENCED:
 *  a false return means the lease was stolen (this process stalled past its
 *  lease) and the handler MUST stop — the new owner owns the outcome. */
export interface SyncJobContext {
  job: LeasedSyncJob;
  db: PrismaClient;
  /** Publish progress for the UI. Returns false when the lease was lost. */
  reportProgress: (update: SyncJobProgressUpdate) => Promise<boolean>;
  /** Record per-link outcomes idempotently (upsert on (jobId, variantLinkId)),
   *  so a resumed attempt overwrites its own partial rows instead of
   *  duplicating them. */
  recordLinkResults: (results: SyncJobLinkResultInput[]) => Promise<void>;
  /** Links an earlier attempt already recorded — a resumed job skips these
   *  instead of re-applying them. */
  alreadyRecordedLinkIds: () => Promise<Set<string>>;
  log: QueueLog;
}

export interface SyncJobProgressUpdate {
  done?: number;
  total?: number;
  /** Resume anchor (last applied link id, page cursor, …). */
  cursor?: string | null;
  message?: string | null;
}

export type SyncJobHandler = (context: SyncJobContext) => Promise<void>;

export interface SyncJobWorkerDeps {
  db?: PrismaClient;
  now?: () => Date;
  ownerId?: string;
  leaseMs?: number;
  leaseRenewIntervalMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  claimBatch?: number;
  random?: () => number;
  /** Handler lookup; defaults to the module registry. Injected in tests. */
  resolveHandler?: (type: SyncJobType) => SyncJobHandler | undefined;
  /** Consent/context re-validation; defaults to assertReviewedContextUnchanged.
   *  Injected in tests. */
  assertContext?: (
    job: SyncJobRow,
    db: PrismaClient,
    log?: QueueLog,
  ) => Promise<void>;
  log?: QueueLog;
}

interface ResolvedSyncJobDeps {
  db: PrismaClient;
  policy: DurableQueuePolicy;
  leaseRenewIntervalMs: number;
  resolveHandler: (type: SyncJobType) => SyncJobHandler | undefined;
  assertContext: (
    job: SyncJobRow,
    db: PrismaClient,
    log?: QueueLog,
  ) => Promise<void>;
  log: QueueLog;
}

// `level` is seeded, not fixed — the spread inside createLogSink lets a call
// site say otherwise. See the note on the shared sink in log-sink.ts.
const defaultLog = createLogSink("sync-job-worker");

function resolveDeps(deps: SyncJobWorkerDeps): ResolvedSyncJobDeps {
  return {
    db: deps.db ?? prisma,
    policy: resolveQueuePolicy({
      now: deps.now,
      ownerId: deps.ownerId,
      leaseMs: deps.leaseMs,
      maxAttempts: deps.maxAttempts,
      backoffBaseMs: deps.backoffBaseMs,
      backoffMaxMs: deps.backoffMaxMs,
      claimBatch: deps.claimBatch,
      random: deps.random,
    }),
    leaseRenewIntervalMs:
      deps.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS,
    resolveHandler: deps.resolveHandler ?? ((type) => handlers.get(type)),
    assertContext: deps.assertContext ?? assertReviewedContextUnchanged,
    log: deps.log ?? defaultLog,
  };
}

/** Adapt the Prisma delegate to the queue-agnostic shape. One cast, here —
 *  exactly as webhook-inbox-worker.ts does for its own table. */
function jobDelegate(db: PrismaClient): DurableQueueDelegate<SyncJobRow> {
  return db.syncJob as unknown as DurableQueueDelegate<SyncJobRow>;
}

// -----------------------------------------------------------------------
// Handler registry
// -----------------------------------------------------------------------

const handlers = new Map<SyncJobType, SyncJobHandler>();

/** Register the handler for a job type. Called once at module load by the
 *  feature that owns the job type (P2-8.2 / P2-8.3). */
export function registerSyncJobHandler(
  type: SyncJobType,
  handler: SyncJobHandler,
): void {
  handlers.set(type, handler);
}

/** Test/teardown helper: drop a registration. */
export function unregisterSyncJobHandler(type: SyncJobType): void {
  handlers.delete(type);
}

// -----------------------------------------------------------------------
// Enqueue
// -----------------------------------------------------------------------

export interface EnqueueSyncJobInput {
  type: SyncJobType;
  shop: string;
  /** Dedupe identity, unique per shop. A double-submitted confirm, or a retried
   *  enqueue whose response was lost, must reuse the SAME key so it lands on the
   *  original job instead of queuing the work twice. */
  idempotencyKey: string;
  reviewedAuthority?: string | null;
  reviewedSquareLocationId?: string | null;
  reviewedShopifyLocationGid?: string | null;
  reviewedAt?: Date | null;
  squareConnectionGeneration?: Date | null;
  catalogSnapshotAt?: Date | null;
  sourceSnapshotId?: string | null;
  /** Known unit count up front (e.g. reviewed links), for the progress bar. */
  progressTotal?: number;
}

export interface EnqueueSyncJobResult {
  job: SyncJobRow;
  /** True when this (shop, idempotencyKey) was already enqueued — the caller
   *  should return the SAME job id rather than reporting an error. */
  isDuplicate: boolean;
}

export interface EnqueueExclusiveSyncJobResult extends EnqueueSyncJobResult {
  /** True when another active job of this type already owns the shop's
   * admission slot under a different idempotency key. */
  blockedByActive: boolean;
  /** True when admission was refused because this (type, shop) FAILED
   *  terminally within `failureCooldownMs`. `job` is that dead-lettered row, and
   *  nothing was enqueued. Always false for a caller that passed no cooldown. */
  blockedByFailureCooldown: boolean;
}

export interface EnqueueExclusiveSyncJobOptions {
  /**
   * How long a TERMINAL FAILURE of this (type, shop) keeps the admission slot
   * closed. Omit (the default) for job types where a failed run should be
   * re-admissible immediately.
   *
   * WHY THIS EXISTS, because "the active-job guard already dedupes" is the
   * intuition it exists to correct. PENDING / PROCESSING / RETRYABLE are the
   * only statuses that hold the slot, so a DEAD_LETTER row holds nothing: the
   * very next caller is admitted, and the idempotency key is timestamped, so it
   * does not collide either. For a job whose caller fires on EVERY page load and
   * whose retry decision is derived from state the job itself writes, that is a
   * perpetual work loop, not a retry. See CATALOG_REBUILD_FAILURE_COOLDOWN_MS
   * in catalog-rebuild.ts for the concrete cycle this closes.
   *
   * Deliberately keyed on the JOB's own outcome rather than on any per-feature
   * "did it work" flag. That is what makes it structural: it does not care WHY
   * the run failed (provider throttle, a transaction timeout, an unmappable
   * payload, an unregistered handler), so no individual failure mode has to be
   * anticipated and prevented on its own.
   */
  failureCooldownMs?: number;
  /** Clock for the cooldown comparison. Injected in tests. */
  now?: () => Date;
}

/** Statuses that hold a shop's admission slot for a job type. Terminal rows
 *  (COMPLETED, DEAD_LETTER) do not, by design: a finished rebuild must not block
 *  the next one. `failureCooldownMs` is the separate, time-bounded exception. */
const ADMISSION_HOLDING_STATUSES: SyncJobStatus[] = [
  "PENDING",
  "PROCESSING",
  "RETRYABLE",
];

/** The admission transaction's own budget. It takes a BLOCKING
 *  pg_advisory_xact_lock on sync-job-admission:<type>:<shop>, and the only
 *  holder of that key is this same function, whose critical section is a lock
 *  plus two indexed findFirsts plus one insert. Explicit rather than inherited
 *  for the reason every other blocking-lock budget in the app is (to-do.md
 *  retired item: advisory-lock budgets): a bound derived from a holder that lives in this repo must not move when the
 *  Prisma client default moves for an unrelated reason. Equal to that default
 *  today on purpose — the defect being closed is the implicitness, not the
 *  number. */
export const SYNC_JOB_ADMISSION_TIMEOUT_MS = 5_000;
export const SYNC_JOB_ADMISSION_MAX_WAIT_MS = 2_000;

/**
 * Durably enqueue — and commit — one job before any work begins, deduplicating
 * on the unique (shop, idempotencyKey) identity. Same create-then-read-back
 * shape as enqueueWebhookDelivery: only a genuine P2002 on this job's own
 * unique constraint is treated as a duplicate; any other failure propagates so
 * a caller never reports "queued" for work that was not persisted.
 */
export async function enqueueSyncJob(
  input: EnqueueSyncJobInput,
  db: SyncJobDb = prisma,
): Promise<EnqueueSyncJobResult> {
  const data = {
    type: input.type,
    shop: input.shop,
    idempotencyKey: input.idempotencyKey,
    reviewedAuthority: input.reviewedAuthority ?? null,
    reviewedSquareLocationId: input.reviewedSquareLocationId ?? null,
    reviewedShopifyLocationGid: input.reviewedShopifyLocationGid ?? null,
    reviewedAt: input.reviewedAt ?? null,
    squareConnectionGeneration: input.squareConnectionGeneration ?? null,
    catalogSnapshotAt: input.catalogSnapshotAt ?? null,
    sourceSnapshotId: input.sourceSnapshotId ?? null,
    progressTotal: input.progressTotal ?? 0,
  };

  try {
    const created = await db.syncJob.create({ data });
    return { job: created as SyncJobRow, isDuplicate: false };
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      throw error;
    }
  }

  const existing = await db.syncJob.findUnique({
    where: {
      shop_idempotencyKey: {
        shop: input.shop,
        idempotencyKey: input.idempotencyKey,
      },
    },
  });
  if (!existing) {
    // The conflicting row vanished between the failed create and this read.
    // Propagate rather than silently re-creating, so a genuinely lost job
    // surfaces instead of masking a bug.
    throw new Error(
      `Sync job ${input.shop}:${input.idempotencyKey} conflicted on insert but no row was found on read-back.`,
    );
  }
  return { job: existing as SyncJobRow, isDuplicate: true };
}

/**
 * Atomically admit at most one active job of a type for a shop.
 *
 * The transaction-scoped advisory lock closes the read-then-create race across
 * every app process. It is deliberately keyed by (type, shop), so unrelated
 * job types and merchants never block each other. Terminal rows do not occupy
 * the slot, allowing a later rebuild/baseline to be queued normally.
 *
 * `options.failureCooldownMs` is the one bounded exception to that last rule:
 * it keeps the slot closed for a while after a TERMINAL FAILURE, so a caller
 * that fires on every page load cannot turn a repeatably failing job into an
 * endless work loop. Both checks run inside the same advisory-lock transaction,
 * so neither can be raced by a concurrent enqueue.
 *
 * THE TRANSACTION BELOW PASSES AN EXPLICIT SHORT BUDGET (to-do.md P2-10.5, and
 * the retired advisory-lock-budgets item). It is fired DETACHED (void) from queueSidekickShopifyIndexRebuild on EVERY
 * embedded page load and on every Sidekick lookup_sku /
 * get_sku_recommendation miss, and the advisory lock above is BLOCKING and keyed
 * per shop, so a merchant switching tabs serializes these against each other.
 * Under the 55s global budget this file briefly inherited, the loser held one of
 * roughly five pooled connections for up to 55 seconds with nothing awaiting it;
 * the symptom never surfaced here, it surfaced as page loads and the /readyz
 * check failing their own maxWait. The critical section is a lock plus two
 * indexed findFirsts plus one insert, so SYNC_JOB_ADMISSION_TIMEOUT_MS is not a
 * compromise, it is more than this needs — and it is stated rather than
 * inherited because the bound on a BLOCKING advisory lock must not move the day
 * the Prisma client default moves for an unrelated reason.
 *
 * `db` is a parameter, so a caller can pass a client with different defaults;
 * the options below travel with the call site either way.
 */
export async function enqueueExclusiveSyncJob(
  input: EnqueueSyncJobInput,
  db: PrismaClient = prisma,
  options: EnqueueExclusiveSyncJobOptions = {},
): Promise<EnqueueExclusiveSyncJobResult> {
  const now = options.now ?? (() => new Date());
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`
      SELECT 1
      FROM pg_advisory_xact_lock(
        hashtextextended(${`sync-job-admission:${input.type}:${input.shop}`}, 0)
      )
    `;

      const active = await tx.syncJob.findFirst({
        where: {
          shop: input.shop,
          type: input.type,
          status: { in: ADMISSION_HOLDING_STATUSES },
        },
        orderBy: { createdAt: "desc" },
      });
      if (active) {
        return {
          job: active as SyncJobRow,
          isDuplicate: true,
          blockedByActive: active.idempotencyKey !== input.idempotencyKey,
          blockedByFailureCooldown: false,
        };
      }

      const cooldownMs = options.failureCooldownMs ?? 0;
      if (cooldownMs > 0) {
        // DEAD_LETTER only. COMPLETED is deliberately not consulted: a job that
        // SUCCEEDED must leave the slot open so its feature keeps refreshing on
        // its normal TTL. And a shop with no rows at all falls straight through,
        // so a first-ever run is never delayed by this.
        const failed = await tx.syncJob.findFirst({
          where: {
            shop: input.shop,
            type: input.type,
            status: "DEAD_LETTER",
          },
          orderBy: { createdAt: "desc" },
        });
        // `finishedAt` is stamped by the worker's terminal transition; `updatedAt`
        // is the fallback for any row that reached DEAD_LETTER without it. If
        // neither is set we ADMIT rather than block: failing open on a missing
        // timestamp costs one crawl, failing closed would park the shop forever.
        const failedAt = failed?.finishedAt ?? failed?.updatedAt ?? null;
        if (failedAt && now().getTime() - failedAt.getTime() < cooldownMs) {
          return {
            job: failed as SyncJobRow,
            isDuplicate: true,
            blockedByActive: false,
            blockedByFailureCooldown: true,
          };
        }
      }

      const enqueued = await enqueueSyncJob(input, tx);
      return {
        ...enqueued,
        blockedByActive: false,
        blockedByFailureCooldown: false,
      };
    },
    {
      timeout: SYNC_JOB_ADMISSION_TIMEOUT_MS,
      maxWait: SYNC_JOB_ADMISSION_MAX_WAIT_MS,
    },
  );
}

/** True while a job of this type holds the shop's admission slot — the same
 *  PENDING/PROCESSING/RETRYABLE definition enqueueExclusiveSyncJob uses to
 *  refuse a second copy, so a UI that reads this can never show idle while
 *  a click would come back as a duplicate. */
export async function hasActiveSyncJob(
  shop: string,
  type: SyncJobType,
  db: PrismaClient = prisma,
): Promise<boolean> {
  const active = await db.syncJob.findFirst({
    where: { shop, type, status: { in: ADMISSION_HOLDING_STATUSES } },
    select: { id: true },
  });
  return active !== null;
}

// -----------------------------------------------------------------------
// Consent / source-snapshot revalidation
// -----------------------------------------------------------------------

/** One drift, one voice: the same location-pair drift can be caught here
 *  before the handler runs, or inside the handler as a "not_configured"
 *  outcome (reconcile-job.ts). Both surfaces show the merchant this sentence.
 *
 *  "was stopped", never "nothing was synced": this check refuses before the
 *  CURRENT attempt writes, but a PRIOR attempt of the same job may have
 *  partially pushed before landing in RETRYABLE (reconcile-job.ts commits per
 *  batch), and the banner speaks for the job, not the attempt. Same rule as
 *  SUSPENDED_BASELINE_MESSAGE. */
export const LOCATION_PAIRING_CHANGED_MESSAGE =
  "Your location pairing changed after you confirmed, so this sync was stopped. Check the locations in Settings, then review again.";

/**
 * Re-check, at execution time, that the world the merchant reviewed still
 * holds. Throws SyncJobTerminalError (→ DEAD_LETTER, no writes) when:
 *
 *  - the authority or either mapped location changed,
 *  - the Square connection is gone, or is a NEWER generation than the one the
 *    reviewed diff was computed against (a reconnect already pulled fresher
 *    truth — the same reasoning as the webhook fan-out's connectedAt filter).
 *
 * It deliberately does NOT gate on inventorySyncEnabled: the baseline reconcile
 * legitimately runs with sync still disabled — a clean baseline is what UNLOCKS
 * the toggle (reconcile-job passes allowUnenabled:true for exactly this reason),
 * so gating here would deadlock every first-baseline job. Write-time enforcement
 * (the mapped location pair, the per-shop gate, the granted write scopes) still
 * lives inside reconcileInventory and is unaffected.
 *
 * Which is why turning that toggle off is NOT a way to stop a queued baseline,
 * and why an operator who needs to stop one reaches for
 * ShopSettings.inventorySyncSuspendedAt instead (docs/deployment.md). That
 * column is checked at the top of reconcileInventory, ahead of allowUnenabled,
 * and comes back here as a "suspended" outcome the handler dead-letters. The
 * App Pricing entitlement is checked in the same place and for the same reason
 * (a queued baseline can outlive a cancellation), coming back as
 * "billing_denied"; unlike the merchant's toggle, entitlement is not theirs to
 * set, so allowUnenabled does not skip it.
 *
 * A job that froze none of the reviewed context (a local-cache rebuild, say) is
 * not consent-gated and passes through.
 *
 * Every message thrown here is MERCHANT-FACING: failQueueRow copies a
 * SyncJobTerminalError's text into SyncJob.lastError, and the Review-and-sync
 * modal renders lastError verbatim in a critical banner
 * (app/routes/app.settings.tsx). So no job ids, shop domains, or reviewed-vs-
 * live values in the thrown string — those go to the structured log, the same
 * split reconcile-job.ts makes for its own terminal outcomes.
 */
export async function assertReviewedContextUnchanged(
  job: SyncJobRow,
  db: PrismaClient = prisma,
  logFn: QueueLog = defaultLog,
): Promise<void> {
  const refuse = (
    event: string,
    detail: Record<string, unknown>,
    merchantMessage: string,
  ): never => {
    logFn({ event, jobId: job.id, shop: job.shop, ...detail });
    throw new SyncJobTerminalError(merchantMessage);
  };

  const reviewsInventory =
    job.reviewedAuthority !== null ||
    job.reviewedSquareLocationId !== null ||
    job.reviewedShopifyLocationGid !== null;

  if (reviewsInventory) {
    const settings = await db.shopSettings.findUnique({
      where: { shop: job.shop },
      select: {
        inventoryAuthority: true,
        squareSyncLocationId: true,
        shopifyLocationGid: true,
      },
    });

    // Compare the RESOLVED value, exactly as the engine resolves it
    // (getSyncConfig) — a shop with no settings row at all would otherwise read
    // as drift against a job that recorded the resolved default.
    const liveAuthority = resolveInventoryAuthority(
      settings?.inventoryAuthority,
    );
    if (
      job.reviewedAuthority !== null &&
      job.reviewedAuthority !== liveAuthority
    ) {
      refuse(
        "sync-job-reviewed-authority-drift",
        { reviewedAuthority: job.reviewedAuthority, liveAuthority },
        "Your primary source changed after you confirmed, so this sync was stopped. Check the primary source in Settings, then review again.",
      );
    }
    if (
      job.reviewedSquareLocationId !== null &&
      job.reviewedSquareLocationId !== settings?.squareSyncLocationId
    ) {
      refuse(
        "sync-job-reviewed-location-drift",
        {
          side: "SQUARE",
          reviewedLocation: job.reviewedSquareLocationId,
          liveLocation: settings?.squareSyncLocationId ?? null,
        },
        LOCATION_PAIRING_CHANGED_MESSAGE,
      );
    }
    if (
      job.reviewedShopifyLocationGid !== null &&
      job.reviewedShopifyLocationGid !== settings?.shopifyLocationGid
    ) {
      refuse(
        "sync-job-reviewed-location-drift",
        {
          side: "SHOPIFY",
          reviewedLocation: job.reviewedShopifyLocationGid,
          liveLocation: settings?.shopifyLocationGid ?? null,
        },
        LOCATION_PAIRING_CHANGED_MESSAGE,
      );
    }
  }

  if (job.squareConnectionGeneration !== null) {
    const connection = await db.squareConnection.findUnique({
      where: { shop: job.shop },
      select: { connectedAt: true },
    });
    if (!connection) {
      refuse(
        "sync-job-square-disconnected",
        {},
        "Square was disconnected after you confirmed, so this sync was stopped. Reconnect Square, then review again.",
      );
    } else if (
      connection.connectedAt.getTime() !==
      job.squareConnectionGeneration.getTime()
    ) {
      // The reconnect already pulled newer truth than the reviewed diff, so
      // the only merchant action is a fresh review.
      refuse(
        "sync-job-connection-generation-drift",
        {
          reviewedGeneration: job.squareConnectionGeneration.toISOString(),
          liveGeneration: connection.connectedAt.toISOString(),
        },
        "Square was reconnected after you confirmed, so this sync was stopped. Review and sync again.",
      );
    }
  }
}

// -----------------------------------------------------------------------
// Progress + per-link results
// -----------------------------------------------------------------------

/** Fenced progress write. False means the lease was lost — stop working. */
export async function recordSyncJobProgress(
  job: LeasedSyncJob,
  update: SyncJobProgressUpdate,
  deps: SyncJobWorkerDeps = {},
): Promise<boolean> {
  const d = resolveDeps(deps);
  const data: Record<string, unknown> = {};
  if (update.done !== undefined) data.progressDone = update.done;
  if (update.total !== undefined) data.progressTotal = update.total;
  if (update.cursor !== undefined) data.progressCursor = update.cursor;
  if (update.message !== undefined) data.progressMessage = update.message;
  if (Object.keys(data).length === 0) return true;
  return updateLeasedRow(jobDelegate(d.db), job, data);
}

/**
 * Record per-link outcomes. Upserted on (jobId, variantLinkId) so a resumed
 * attempt refreshes its own rows instead of duplicating them, and so the set of
 * recorded links is a reliable "already done" set for the resume path.
 */
export async function recordSyncJobLinkResults(
  job: SyncJobRow,
  results: SyncJobLinkResultInput[],
  deps: SyncJobWorkerDeps = {},
): Promise<void> {
  const d = resolveDeps(deps);
  for (const result of results) {
    const row = {
      shop: job.shop,
      variantLinkId: result.variantLinkId,
      outcome: result.outcome,
      fromQty: result.fromQty ?? null,
      toQty: result.toQty ?? null,
      error: result.error ?? null,
      attempt: job.attempts,
    };
    await d.db.syncJobLinkResult.upsert({
      where: {
        jobId_variantLinkId: {
          jobId: job.id,
          variantLinkId: result.variantLinkId,
        },
      },
      create: { jobId: job.id, ...row },
      update: row,
    });
  }
}

/** The links an earlier attempt already recorded, so a resumed run skips them. */
export async function recordedSyncJobLinkIds(
  job: SyncJobRow,
  deps: SyncJobWorkerDeps = {},
): Promise<Set<string>> {
  const d = resolveDeps(deps);
  const rows = await d.db.syncJobLinkResult.findMany({
    where: { jobId: job.id, shop: job.shop },
    select: { variantLinkId: true },
  });
  return new Set(rows.map((row) => row.variantLinkId));
}

// -----------------------------------------------------------------------
// Claim / dispatch / finish
// -----------------------------------------------------------------------

/**
 * Atomically claim the oldest claimable job (PENDING, a due RETRYABLE, or a
 * PROCESSING job whose lease expired — a crashed worker's in-flight job), using
 * the shared durable-queue primitives. startedAt is re-stamped on every claim so
 * the UI shows "running since" for the CURRENT attempt.
 */
export interface ClaimSyncJobOptions {
  /** Shops with a job already running in this drain pass. Excluding them at
   *  claim time is what preserves one serial lane per shop. */
  excludeShops?: readonly string[];
}

export async function claimSyncJob(
  deps: SyncJobWorkerDeps = {},
  options: ClaimSyncJobOptions = {},
): Promise<LeasedSyncJob | null> {
  const d = resolveDeps(deps);
  return claimQueueRow(jobDelegate(d.db), d.policy, {
    scope:
      options.excludeShops && options.excludeShops.length > 0
        ? { shop: { notIn: [...options.excludeShops] } }
        : undefined,
    claimData: { startedAt: d.policy.now(), lastError: null },
    // Mirrors the failure path's terminalData: a job dead-lettered at claim
    // (attempts exhausted via crash-lost leases) must still read as finished.
    exhaustedData: { finishedAt: d.policy.now() },
  });
}

type SyncJobStepStatus =
  "IDLE" | "COMPLETED" | "RETRYABLE" | "DEAD_LETTER" | "LOST";

export interface SyncJobStepResult {
  status: SyncJobStepStatus;
  job?: LeasedSyncJob;
  error?: unknown;
}

/**
 * Claim and run at most one job. Returns IDLE when nothing was claimable. A
 * processing failure is recorded ON THE JOB (retry or dead-letter) and never
 * thrown; a DB failure in the lease machinery itself still propagates so the
 * drain can back off.
 */
export async function runSyncJobOnce(
  deps: SyncJobWorkerDeps = {},
): Promise<SyncJobStepResult> {
  const claimed = await claimSyncJob(deps);
  if (!claimed) return { status: "IDLE" };
  return runClaimedSyncJob(claimed, deps);
}

/** Execute a job that the fair drain already claimed. Split from
 *  runSyncJobOnce so claims remain sequential while different shop lanes run
 *  concurrently. */
async function runClaimedSyncJob(
  claimed: LeasedSyncJob,
  deps: SyncJobWorkerDeps,
): Promise<SyncJobStepResult> {
  const d = resolveDeps(deps);
  let leaseLost = false;
  try {
    ({ leaseLost } = await runWithLeaseRenewal(
      jobDelegate(d.db),
      claimed,
      d.policy,
      d.leaseRenewIntervalMs,
      () => dispatchSyncJob(claimed, d, deps),
      d.log,
    ));
  } catch (error) {
    const outcome: QueueFailureOutcome = await failQueueRow(
      jobDelegate(d.db),
      claimed,
      error,
      d.policy,
      { terminalData: { finishedAt: d.policy.now() } },
    );
    d.log({
      event: "job-failed",
      outcome,
      jobId: claimed.id,
      jobType: claimed.type,
      shop: claimed.shop,
      attempts: claimed.attempts,
      message: queueErrorMessage(error),
    });
    return {
      status: outcome === "LOST" ? "LOST" : outcome,
      job: claimed,
      error,
    };
  }

  if (leaseLost) {
    // A renewal was fenced out mid-run: the lease expired and another worker
    // (or this process after a restart) stole the job. Skip our own terminal
    // transition — the new owner resumes and owns the outcome.
    d.log({ event: "job-lease-lost", jobId: claimed.id, shop: claimed.shop });
    return { status: "LOST", job: claimed };
  }

  const done = await completeQueueRow(jobDelegate(d.db), claimed, {
    finishedAt: d.policy.now(),
  });
  if (!done) {
    d.log({ event: "job-lease-lost", jobId: claimed.id, shop: claimed.shop });
    return { status: "LOST", job: claimed };
  }
  d.log({
    event: "job-completed",
    jobId: claimed.id,
    jobType: claimed.type,
    shop: claimed.shop,
    attempts: claimed.attempts,
  });
  return { status: "COMPLETED", job: claimed };
}

/** Re-validate consent/source context, then run the registered handler. */
async function dispatchSyncJob(
  job: LeasedSyncJob,
  d: ResolvedSyncJobDeps,
  deps: SyncJobWorkerDeps,
): Promise<void> {
  await d.assertContext(job, d.db, d.log);

  const handler = d.resolveHandler(job.type);
  if (!handler) {
    // The job types are declared in this repo, so a type with no handler in
    // this build is a real deployment mismatch — dead-letter it so it surfaces
    // instead of retrying forever.
    throw new SyncJobTerminalError(
      `No handler registered for sync job type ${job.type}`,
    );
  }

  await handler({
    job,
    db: d.db,
    reportProgress: (update) => recordSyncJobProgress(job, update, deps),
    recordLinkResults: (results) =>
      recordSyncJobLinkResults(job, results, deps),
    alreadyRecordedLinkIds: () => recordedSyncJobLinkIds(job, deps),
    log: d.log,
  });
}

// -----------------------------------------------------------------------
// Drain (runs on its own supervised loop — see startWebhookInboxWorker)
// -----------------------------------------------------------------------

export interface DrainSyncJobsSummary {
  ran: number;
  completed: number;
  retried: number;
  deadLettered: number;
  lost: number;
}

export interface DrainSyncJobsOptions extends SyncJobWorkerDeps {
  maxPerPass?: number;
  maxConcurrency?: number;
  /** Leadership predicate checked before every claim and before a newly
   *  claimed handler starts. False stops filling lanes while already-entered
   *  work settles. */
  shouldContinue?: () => boolean;
  /** Test seam for deterministic scheduling. Production uses claimSyncJob with
   *  a database scope that excludes every active shop. */
  claim?: (excludedShops: ReadonlySet<string>) => Promise<LeasedSyncJob | null>;
  /** Test seam for a claimed job. Production uses the fully fenced worker
   *  path above. */
  runClaimed?: (job: LeasedSyncJob) => Promise<SyncJobStepResult>;
}

type SettledJob =
  | {
      task: Promise<SettledJob>;
      ok: true;
      step: SyncJobStepResult;
    }
  | {
      task: Promise<SettledJob>;
      ok: false;
      error: unknown;
    };

function recordDrainStep(
  summary: DrainSyncJobsSummary,
  step: SyncJobStepResult,
): void {
  if (step.status === "IDLE") return;
  summary.ran += 1;
  if (step.status === "COMPLETED") summary.completed += 1;
  else if (step.status === "RETRYABLE") summary.retried += 1;
  else if (step.status === "DEAD_LETTER") summary.deadLettered += 1;
  else summary.lost += 1;
}

/**
 * Run up to maxPerPass claimable jobs with bounded cross-shop concurrency.
 *
 * Claims are issued sequentially, each excluding the shops whose jobs are
 * currently in flight. That gives every shop one serial lane while allowing a
 * slow catalog rebuild for shop A and a ready job for shop B to make progress
 * together. The started count, not merely completed jobs, enforces maxPerPass.
 */
export async function drainDueSyncJobs(
  deps: DrainSyncJobsOptions = {},
): Promise<DrainSyncJobsSummary> {
  const db = deps.db ?? prisma;
  const maxPerPass = Math.max(
    0,
    deps.maxPerPass ?? SYNC_JOB_DRAIN_MAX_PER_PASS,
  );
  const maxConcurrency = Math.max(
    1,
    Math.min(
      deps.maxConcurrency ?? SYNC_JOB_DRAIN_CONCURRENCY,
      Math.max(1, maxPerPass),
    ),
  );
  const claim =
    deps.claim ??
    ((excludedShops: ReadonlySet<string>) =>
      claimSyncJob(deps, { excludeShops: [...excludedShops] }));
  const runClaimed =
    deps.runClaimed ?? ((job: LeasedSyncJob) => runClaimedSyncJob(job, deps));
  const shouldContinue = deps.shouldContinue ?? (() => true);

  const summary: DrainSyncJobsSummary = {
    ran: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    lost: 0,
  };
  const active = new Map<Promise<SettledJob>, string>();
  let started = 0;
  let noEligibleJob = false;
  let fatal: { error: unknown } | null = null;

  while (
    active.size > 0 ||
    (shouldContinue() && !fatal && !noEligibleJob && started < maxPerPass)
  ) {
    while (
      shouldContinue() &&
      !fatal &&
      !noEligibleJob &&
      active.size < maxConcurrency &&
      started < maxPerPass
    ) {
      let job: LeasedSyncJob | null;
      try {
        job = await claim(new Set(active.values()));
      } catch (error) {
        fatal = { error };
        break;
      }
      if (!job) {
        noEligibleJob = true;
        break;
      }
      // Leadership may have been lost while the claim query was in flight.
      // Return the fenced row immediately; never enter its handler under the
      // old process and never make the replacement wait for row-lease expiry.
      if (!shouldContinue()) {
        await relinquishQueueRow(jobDelegate(db), job, {
          startedAt: null,
        });
        break;
      }

      started += 1;
      const task: Promise<SettledJob> = runClaimed(job).then(
        (step) => ({ task, ok: true as const, step }),
        (error) => ({ task, ok: false as const, error }),
      );
      active.set(task, job.shop);
    }

    if (active.size === 0) break;

    const settled = await Promise.race(active.keys());
    active.delete(settled.task);
    if (settled.ok) {
      recordDrainStep(summary, settled.step);
    } else {
      fatal ??= { error: settled.error };
    }

    // A completed lane may reveal another job for that same shop. Retry the
    // scoped claim unless a task failed or the pass bound is already spent.
    if (!fatal && shouldContinue() && started < maxPerPass) {
      noEligibleJob = false;
    }
  }

  if (fatal) throw fatal.error;
  return summary;
}

// -----------------------------------------------------------------------
// Progress surface (UI) — ALWAYS scoped by the authenticated shop
// -----------------------------------------------------------------------

export interface SyncJobProgressView {
  id: string;
  type: SyncJobType;
  status: SyncJobStatus;
  attempts: number;
  done: number;
  total: number;
  /** 0–100, or null when the total isn't known yet. */
  percent: number | null;
  message: string | null;
  cursor: string | null;
  lastError: string | null;
  /** True while the job is still queued or running — what a poller keys off. */
  active: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

const PROGRESS_SELECT = {
  id: true,
  type: true,
  status: true,
  attempts: true,
  progressDone: true,
  progressTotal: true,
  progressCursor: true,
  progressMessage: true,
  lastError: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
} as const;

interface ProgressRow {
  id: string;
  type: SyncJobType;
  status: SyncJobStatus;
  attempts: number;
  progressDone: number;
  progressTotal: number;
  progressCursor: string | null;
  progressMessage: string | null;
  lastError: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

function toProgressView(row: ProgressRow): SyncJobProgressView {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    done: row.progressDone,
    total: row.progressTotal,
    percent:
      row.progressTotal > 0
        ? Math.min(
            100,
            Math.round((row.progressDone / row.progressTotal) * 100),
          )
        : null,
    message: row.progressMessage,
    cursor: row.progressCursor,
    lastError: row.lastError,
    active:
      row.status === "PENDING" ||
      row.status === "PROCESSING" ||
      row.status === "RETRYABLE",
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

/**
 * One job's progress for the UI. Scoped by shop as well as id: a job id from
 * another tenant must never resolve, so `shop` is part of the WHERE, not an
 * afterthought check.
 */
export async function getSyncJobProgress(
  shop: string,
  jobId: string,
  db: PrismaClient = prisma,
): Promise<SyncJobProgressView | null> {
  const row = await db.syncJob.findFirst({
    where: { id: jobId, shop },
    select: PROGRESS_SELECT,
  });
  return row ? toProgressView(row) : null;
}

/** Recent jobs for a shop, newest first — for a "background work" panel. */
export async function listSyncJobs(
  shop: string,
  options: { type?: SyncJobType; limit?: number } = {},
  db: PrismaClient = prisma,
): Promise<SyncJobProgressView[]> {
  const rows = await db.syncJob.findMany({
    where: { shop, ...(options.type ? { type: options.type } : {}) },
    orderBy: { createdAt: "desc" },
    take: options.limit ?? 10,
    select: PROGRESS_SELECT,
  });
  return rows.map(toProgressView);
}

export interface SyncJobLinkResultView {
  variantLinkId: string;
  outcome: string;
  fromQty: number | null;
  toQty: number | null;
  error: string | null;
  attempt: number;
}

/** The per-link outcomes of one job, shop-scoped like every other read here. */
export async function getSyncJobLinkResults(
  shop: string,
  jobId: string,
  options: { limit?: number } = {},
  db: PrismaClient = prisma,
): Promise<SyncJobLinkResultView[]> {
  const rows = await db.syncJobLinkResult.findMany({
    where: { jobId, shop },
    orderBy: { createdAt: "asc" },
    take: options.limit ?? 200,
    select: {
      variantLinkId: true,
      outcome: true,
      fromQty: true,
      toQty: true,
      error: true,
      attempt: true,
    },
  });
  return rows;
}

// -----------------------------------------------------------------------
// Metrics
// -----------------------------------------------------------------------

export interface SyncJobMetrics {
  pending: number;
  processing: number;
  retryable: number;
  deadLetter: number;
  /** Age, in ms, of the oldest job still waiting to run; 0 when none. */
  oldestPendingAgeMs: number;
}

/** Queue snapshot for the worker's metrics line and the alerts surface. Issued
 *  one query at a time: its only caller is the operational-counters collector,
 *  which holds at most one pooled connection for the whole pass on purpose (see
 *  the header of operational-metrics.ts). */
export async function collectSyncJobMetrics(
  deps: SyncJobWorkerDeps = {},
): Promise<SyncJobMetrics> {
  const d = resolveDeps(deps);
  const now = d.policy.now();

  const pending = await d.db.syncJob.count({ where: { status: "PENDING" } });
  const processing = await d.db.syncJob.count({
    where: { status: "PROCESSING" },
  });
  const retryable = await d.db.syncJob.count({
    where: { status: "RETRYABLE" },
  });
  const deadLetter = await d.db.syncJob.count({
    where: { status: "DEAD_LETTER" },
  });
  const oldest = await d.db.syncJob.findFirst({
    where: {
      OR: [
        { status: "PENDING" },
        { status: "RETRYABLE", nextAttemptAt: { lte: now } },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });

  return {
    pending,
    processing,
    retryable,
    deadLetter,
    oldestPendingAgeMs: oldest
      ? Math.max(0, now.getTime() - oldest.createdAt.getTime())
      : 0,
  };
}
