// -----------------------------------------------------------------------
// Durable queue primitives — the lease / fencing / backoff machinery shared by
// every leased table in this app (to-do.md P2-8.1).
//
// This is the GENERALIZATION of the webhook-inbox worker's coordination
// (P1-2.3), not a second copy of it: webhook-inbox-worker.ts and sync-jobs.ts
// both claim, renew, complete and fail their rows through the functions here,
// so there is exactly one implementation of the rules that were hard to get
// right.
//
//  - CLAIM is an atomic compare-and-set. A candidate row is re-`updateMany`d
//    guarded on the EXACT state we observed (status + the lease token we saw +,
//    for a steal, its expired lease). count === 1 means we won the claim; a
//    concurrent worker that already moved the row makes our update match zero
//    rows and we skip it. Same guarded-transition shape as acquireRefreshLock,
//    the ProviderOperation ledger, and the reconciliation-schedule drain.
//  - FENCING: every claim mints a fresh random leaseToken, and EVERY subsequent
//    write for that row — renewal, progress, completion, failure — is guarded on
//    (id, leaseOwner, leaseToken, PROCESSING). A worker whose lease expired and
//    was stolen therefore matches zero rows and cannot clobber the new owner's
//    progress or outcome, even when it is merely slow rather than dead.
//  - RESTART-RESUME: all progress lives in the row. On restart, a row left
//    PROCESSING by a crashed worker has an expired lease and is re-claimed;
//    PENDING/RETRYABLE rows are picked up in order. Nothing is lost.
//  - RETRY: a retryable failure moves the row to RETRYABLE with a jittered
//    exponential backoff in nextAttemptAt; a terminal failure, or one that has
//    exhausted its attempts, is dead-lettered.
//
// A queue table opts in by having the columns this module writes — status,
// attempts, leaseOwner, leaseToken, leaseExpiresAt, nextAttemptAt, lastError —
// with the shared five-value status vocabulary (see DurableQueueStatus).
// -----------------------------------------------------------------------

import crypto from "node:crypto";

import { describeThrownSync } from "./error-detail";

// -----------------------------------------------------------------------
// Shared tunables
// -----------------------------------------------------------------------

/** How long a claim owns a row before another worker may steal it. Kept short
 *  so a crashed worker's rows become claimable quickly, but comfortably longer
 *  than a single row's processing takes. */
export const DEFAULT_LEASE_MS = 30_000;
/** How often a held lease is renewed while its row is still processing. Kept
 *  comfortably under DEFAULT_LEASE_MS so a row whose processing outlives the
 *  lease window keeps ownership instead of becoming stealable mid-flight. */
export const DEFAULT_LEASE_RENEW_INTERVAL_MS = 10_000;
/** Attempts (each claim increments attempts) after which a still-retryable
 *  failure is dead-lettered instead of retried. */
export const DEFAULT_MAX_ATTEMPTS = 5;
/** Backoff floor for the first retry. */
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
/** Backoff ceiling; exponential growth is capped here before jitter. */
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
/** How many claimable rows a single claim pass considers before giving up. */
export const DEFAULT_CLAIM_BATCH = 20;

/** One owner id per process lifetime — hostname/pid would also work; a random
 *  id per boot is enough to attribute leases and never collides across a
 *  restart (a restart mints a new id, so the dead process's leases are visibly
 *  someone else's and get stolen on expiry). */
export const PROCESS_OWNER_ID = `worker-${crypto.randomUUID()}`;

// -----------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------

/**
 * A failure a retry can never fix. The worker dead-letters these immediately
 * instead of burning the attempt budget on them. Queue-specific terminal errors
 * (WebhookInboxTerminalError, SyncJobTerminalError) extend this, so the shared
 * failure path recognises all of them.
 */
export class DurableQueueTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DurableQueueTerminalError";
  }
}

/** The one place a queue turns a thrown value into the `lastError` column.
 *  lastError is not only an operator surface: app/routes/app.settings.tsx
 *  renders a sync job's lastError verbatim to the MERCHANT, which is why the
 *  terminal messages thrown by sync-job handlers and their consent checks are
 *  written in the second person. Not `String(error)`: a job that fails because
 *  `unauthenticated.admin(shop)` threw a bare Response would record the literal
 *  "[object Response]" and hide an expired offline token behind it.
 *  describeThrownSync keeps the HTTP status, and stays synchronous because this
 *  is called from the failure path that is already writing the attempt row. */
export function queueErrorMessage(error: unknown): string {
  return describeThrownSync(error);
}

// -----------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------

/** The five-value lifecycle every durable queue in this app shares. Mirrored by
 *  the WebhookInboxStatus and SyncJobStatus Prisma enums. */
type DurableQueueStatus =
  | "PENDING"
  | "PROCESSING"
  | "RETRYABLE"
  | "COMPLETED"
  | "DEAD_LETTER";

/** The columns these primitives read and write; a queue row is anything that
 *  has them. Everything else on the row is the queue's own business. */
export interface DurableQueueRow {
  id: string;
  status: DurableQueueStatus;
  attempts: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
}

/** A row this worker currently owns: its lease fields are guaranteed non-null. */
export type LeasedRow<TRow extends DurableQueueRow> = TRow & {
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: Date;
};

type QueueRecord = Record<string, unknown>;

/**
 * The two Prisma delegate methods these primitives need. Deliberately typed
 * with plain records rather than a model's generated argument types: a Prisma
 * delegate is adapted to this shape with ONE cast at the call site (see
 * webhook-inbox-worker.ts / sync-jobs.ts), which is what lets one
 * implementation serve every queue table.
 */
export interface DurableQueueDelegate<TRow> {
  findMany(args: {
    where: QueueRecord;
    orderBy: QueueRecord;
    take: number;
  }): Promise<TRow[]>;
  updateMany(args: {
    where: QueueRecord;
    data: QueueRecord;
  }): Promise<{ count: number }>;
}

/** Lease/retry policy for one queue. Every field is injected so tests can pin
 *  the clock, the owner id, and the backoff jitter. */
export interface DurableQueuePolicy {
  now: () => Date;
  ownerId: string;
  leaseMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  claimBatch: number;
  /** Jitter source in [0, 1). */
  random: () => number;
}

export function resolveQueuePolicy(
  overrides: Partial<DurableQueuePolicy> = {},
): DurableQueuePolicy {
  return {
    now: overrides.now ?? (() => new Date()),
    ownerId: overrides.ownerId ?? PROCESS_OWNER_ID,
    leaseMs: overrides.leaseMs ?? DEFAULT_LEASE_MS,
    maxAttempts: overrides.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    backoffBaseMs: overrides.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
    backoffMaxMs: overrides.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
    claimBatch: overrides.claimBatch ?? DEFAULT_CLAIM_BATCH,
    random: overrides.random ?? Math.random,
  };
}

// -----------------------------------------------------------------------
// Claim
// -----------------------------------------------------------------------

/** Build the CAS `where` that claims one specific candidate, guarded on the
 *  EXACT state we observed. For PENDING/RETRYABLE the row must still be unowned
 *  (leaseToken null); a RETRYABLE row must still be due. For a PROCESSING steal
 *  the row must still carry the same expired lease we saw — so a lease renewed
 *  between our read and our write is NOT stolen. */
function buildClaimWhere(
  candidate: DurableQueueRow,
  now: Date,
): QueueRecord | null {
  if (candidate.status === "PENDING") {
    return { id: candidate.id, status: "PENDING", leaseToken: null };
  }
  if (candidate.status === "RETRYABLE") {
    return {
      id: candidate.id,
      status: "RETRYABLE",
      leaseToken: null,
      nextAttemptAt: { lte: now },
    };
  }
  if (candidate.status === "PROCESSING") {
    // Steal only a genuinely expired lease, guarded on its exact token so a
    // renewal (which extends leaseExpiresAt but keeps the token) races us out.
    return {
      id: candidate.id,
      status: "PROCESSING",
      leaseToken: candidate.leaseToken,
      leaseExpiresAt: { lt: now },
    };
  }
  return null;
}

/** The claimable-row filter: PENDING, a due RETRYABLE, or a PROCESSING row
 *  whose lease has expired (a crashed or stalled worker). */
function claimableWhere(now: Date, scope?: QueueRecord): QueueRecord {
  return {
    ...(scope ?? {}),
    OR: [
      { status: "PENDING" },
      { status: "RETRYABLE", nextAttemptAt: { lte: now } },
      { status: "PROCESSING", leaseExpiresAt: { lt: now } },
    ],
  };
}

export interface ClaimQueueRowOptions {
  /** Extra `where` narrowing (e.g. a job type filter). */
  scope?: QueueRecord;
  /** Ordering of candidates; defaults to oldest-first by createdAt. */
  orderBy?: QueueRecord;
  /** Extra columns to stamp on a winning claim (e.g. startedAt). */
  claimData?: QueueRecord;
  /** Extra columns to stamp when a candidate is dead-lettered at claim for
   *  exhausting its attempts via crash-lost leases — the queue-specific
   *  terminal columns the normal failure path would set (e.g. finishedAt). */
  exhaustedData?: QueueRecord;
}

/**
 * Atomically claim the oldest claimable row, or null if none. Each candidate is
 * claimed by a guarded compare-and-set; on a lost race we move to the next
 * candidate. The returned row reflects the claim (PROCESSING, incremented
 * attempts, fresh lease + fencing token).
 */
export async function claimQueueRow<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  policy: DurableQueuePolicy,
  options: ClaimQueueRowOptions = {},
): Promise<LeasedRow<TRow> | null> {
  const now = policy.now();

  const candidates = await delegate.findMany({
    where: claimableWhere(now, options.scope),
    orderBy: options.orderBy ?? { createdAt: "asc" },
    take: policy.claimBatch,
  });

  for (const candidate of candidates) {
    const where = buildClaimWhere(candidate, now);
    if (!where) continue;

    // The attempts cap must hold at CLAIM time, not only in failQueueRow: a
    // handler that CRASHES the process never reaches the failure path, so its
    // expired-lease row comes back claimable with attempts already spent —
    // and a job whose work itself kills the process (an OOM) becomes an
    // infinite crash loop, restarted by systemd and re-claimed here forever.
    // Refusing exhausted candidates dead-letters them with the same shape the
    // failure path uses, and the guarded where keeps it race-safe.
    if (candidate.attempts >= policy.maxAttempts) {
      await delegate.updateMany({
        where,
        data: {
          // exhaustedData carries the queue-specific terminal columns the
          // NORMAL failure path would have set (SyncJob's finishedAt, for
          // one) — a claim-side dead-letter must not produce a terminal row
          // the status API and retention read differently.
          ...(options.exhaustedData ?? {}),
          status: "DEAD_LETTER",
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
          lastError:
            `exhausted ${candidate.attempts} attempts without recording an outcome ` +
            `(a crash-lost lease each time); dead-lettered at claim`,
        },
      });
      continue;
    }

    const leaseToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + policy.leaseMs);
    const result = await delegate.updateMany({
      where,
      data: {
        ...(options.claimData ?? {}),
        status: "PROCESSING",
        leaseOwner: policy.ownerId,
        leaseToken,
        leaseExpiresAt,
        attempts: { increment: 1 },
      },
    });

    if (result.count === 1) {
      return {
        ...candidate,
        status: "PROCESSING",
        attempts: candidate.attempts + 1,
        leaseOwner: policy.ownerId,
        leaseToken,
        leaseExpiresAt,
      };
    }
    // Lost the race for this candidate (a concurrent worker claimed/moved it);
    // try the next one.
  }

  return null;
}

// -----------------------------------------------------------------------
// Fenced writes
// -----------------------------------------------------------------------

/** The fence every write for a leased row is guarded on. */
function fenceFor(row: LeasedRow<DurableQueueRow>): QueueRecord {
  return {
    id: row.id,
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    status: "PROCESSING",
  };
}

/**
 * Write arbitrary columns for a row we hold — progress, cursors, partial
 * results. Fenced: returns false when this worker no longer owns the row, in
 * which case the caller MUST stop touching it.
 */
export async function updateLeasedRow<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  data: QueueRecord,
): Promise<boolean> {
  const result = await delegate.updateMany({ where: fenceFor(row), data });
  return result.count === 1;
}

/**
 * Give a freshly claimed row back without running it. Used when the process
 * loses the worker-leader lease while the claim query is in flight: no provider
 * work may start, but leaving the row PROCESSING would unnecessarily hide it
 * from the replacement leader until its row lease expired.
 *
 * The same row fence as every other mutation prevents a former owner from
 * rewinding a claim that another worker already stole. The claim's attempt is
 * refunded because no handler ran.
 */
export async function relinquishQueueRow<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  extraData: QueueRecord = {},
): Promise<boolean> {
  return updateLeasedRow(delegate, row, {
    ...extraData,
    status: "PENDING",
    attempts: { decrement: 1 },
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
  });
}

/**
 * Extend a held lease. Guarded on (leaseOwner, leaseToken, PROCESSING): returns
 * false when this worker no longer owns the row (its lease expired and was
 * stolen), in which case the caller MUST stop touching the row.
 */
export async function renewQueueLease<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  policy: DurableQueuePolicy,
): Promise<boolean> {
  const leaseExpiresAt = new Date(policy.now().getTime() + policy.leaseMs);
  const result = await delegate.updateMany({
    where: fenceFor(row),
    data: { leaseExpiresAt },
  });
  if (result.count === 1) {
    row.leaseExpiresAt = leaseExpiresAt;
    return true;
  }
  return false;
}

/**
 * Mark a claimed row COMPLETED (terminal success), clearing its lease. Guarded
 * on the fence: returns false if the lease was stolen mid-processing, so a
 * fenced-out worker can never overwrite the new owner's outcome.
 */
export async function completeQueueRow<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  extraData: QueueRecord = {},
): Promise<boolean> {
  const result = await delegate.updateMany({
    where: fenceFor(row),
    data: {
      ...extraData,
      status: "COMPLETED",
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      lastError: null,
    },
  });
  return result.count === 1;
}

/** Full jitter within an "equal jitter" envelope: half the capped exponential
 *  backoff is fixed and half is randomized, so retries neither thunder together
 *  nor collapse to near-zero. */
export function computeQueueBackoffMs(
  attempts: number,
  policy: DurableQueuePolicy,
): number {
  const exponent = Math.max(0, attempts - 1);
  const capped = Math.min(policy.backoffMaxMs, policy.backoffBaseMs * 2 ** exponent);
  const half = capped / 2;
  return Math.round(half + policy.random() * half);
}

export type QueueFailureOutcome = "RETRYABLE" | "DEAD_LETTER" | "LOST";

/**
 * Record a processing failure. A terminal error, or a row that has exhausted
 * its attempt budget, is dead-lettered; anything else becomes RETRYABLE with a
 * jittered backoff. Guarded on the fence — returns "LOST" (writing nothing) if
 * the lease was stolen mid-processing.
 */
export async function failQueueRow<TRow extends DurableQueueRow>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  error: unknown,
  policy: DurableQueuePolicy,
  options: { terminalData?: QueueRecord; retryData?: QueueRecord } = {},
): Promise<QueueFailureOutcome> {
  const message = queueErrorMessage(error);
  const terminal =
    error instanceof DurableQueueTerminalError || row.attempts >= policy.maxAttempts;
  const fence = fenceFor(row);

  if (terminal) {
    const result = await delegate.updateMany({
      where: fence,
      data: {
        ...(options.terminalData ?? {}),
        status: "DEAD_LETTER",
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        lastError: message,
      },
    });
    return result.count === 1 ? "DEAD_LETTER" : "LOST";
  }

  const nextAttemptAt = new Date(
    policy.now().getTime() + computeQueueBackoffMs(row.attempts, policy),
  );
  const result = await delegate.updateMany({
    where: fence,
    data: {
      ...(options.retryData ?? {}),
      status: "RETRYABLE",
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt,
      lastError: message,
    },
  });
  return result.count === 1 ? "RETRYABLE" : "LOST";
}

// -----------------------------------------------------------------------
// Lease renewal around long processing
// -----------------------------------------------------------------------

export type QueueLog = (record: Record<string, unknown>) => void;

/**
 * Run a row's processing while keeping its lease alive. A row whose processing
 * outlives the lease window would otherwise become stealable mid-flight; a
 * background timer renews the lease every renewIntervalMs. If a renewal is
 * fenced out — the lease already expired and another worker stole the row —
 * renewal returns false, we stop renewing and report leaseLost so the caller
 * skips its own terminal transition. Renewal errors are logged but non-fatal:
 * every terminal write is independently fenced, so a transient renewal DB error
 * must not itself fail the row.
 */
export async function runWithLeaseRenewal<TRow extends DurableQueueRow, TResult>(
  delegate: DurableQueueDelegate<TRow>,
  row: LeasedRow<TRow>,
  policy: DurableQueuePolicy,
  renewIntervalMs: number,
  run: () => Promise<TResult>,
  log: QueueLog,
): Promise<{ leaseLost: boolean; result?: TResult }> {
  let leaseLost = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleRenewal = () => {
    timer = setTimeout(() => {
      void (async () => {
        if (stopped) return;
        let held = true;
        try {
          held = await renewQueueLease(delegate, row, policy);
        } catch (error) {
          log({ event: "row-lease-renew-error", message: queueErrorMessage(error) });
        }
        if (!held) {
          leaseLost = true;
          return; // Stop renewing; the row is no longer ours.
        }
        if (!stopped) scheduleRenewal();
      })();
    }, renewIntervalMs);
    // Never hold the event loop open on a renewal timer during shutdown.
    timer.unref?.();
  };
  scheduleRenewal();

  let result: TResult;
  try {
    result = await run();
  } finally {
    stopped = true;
    if (timer) clearTimeout(timer);
  }
  return { leaseLost, result };
}
