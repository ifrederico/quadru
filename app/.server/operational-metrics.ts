// -----------------------------------------------------------------------
// Operational counters (to-do.md, "Add external monitoring and alerts").
//
// That item asks for a small set of numbers an external monitor can alert on:
// sync-job queue depth and dead letters, reconciliation drift, expired leases,
// catalog-snapshot age. They are gathered here rather than in release.ts or
// sync-jobs.ts because they belong to neither: readiness is a different
// question (nothing here may ever change a /readyz status — see release.ts),
// and these queries span four domains, none of which owns the other three.
//
// TWO CONSUMERS, ONE SHAPE. /readyz carries the nested object for humans and
// for the deploy log; the worker's metrics loop emits the FLAT projection
// (flattenOperationalCounters) as a `quadru-metrics` journald line, which is
// what the log-alert queries in docs/monitoring.md actually match on.
//
// EVERY SECTION FAILS ALONE. A section that throws or overruns the deadline
// reports `null` rather than taking the other three (or the caller) down with
// it. Both callers are places where an exception is the wrong outcome: on
// /readyz it would turn a reporting-only field into a 500, and in the worker
// it would take out the metrics loop that the staleness heartbeat watches.
//
// ONE QUERY AT A TIME, ON PURPOSE. Every read below is issued serially — the
// four sections in sequence, and the queries inside each section in sequence —
// so a counters pass never holds more than ONE pooled connection. The pool is
// num_cpus*2+1 on a 2-vCPU box (app/db.server.ts), shared with the app, the
// inbox drain and the inventory sync, and this runs every 30s from the worker
// AND on every trusted /readyz. Fanning ~14 counts out in one tick would take
// most of the pool for the duration; worse, the deadline below abandons the JS
// promise without cancelling the statement (statement_timeout is 60s), so under
// database slowness abandoned batches would keep holding connections while
// fresh ones arrive — monitoring code starving the app it monitors. Serial
// issuance costs latency this side channel can afford and bounds the damage at
// one connection.
//
// THE EXPIRED-LEASE FIELDS ARE GAUGES, NOT EVENT COUNTERS. They say how many
// rows are stealable RIGHT NOW, not how many steals have happened. A steal
// counter would need surgery inside claimQueueRow; more importantly, a single
// steal is normal (a process died mid-lease and the queue recovered, exactly
// as designed) while a lease that stays expired across samples is the actual
// pathology — nothing is claiming it. The alert is therefore written on
// consecutive non-zero samples (docs/monitoring.md, L8).
// -----------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import { collectSyncJobMetrics, type SyncJobMetrics } from "./sync-jobs";
import { STALE_SYNC_LOCK_MS } from "./sync-lock-staleness";

/** The `type` tag the flat journald line carries. Distinct from the worker's
 *  own `webhook-worker` lines: the shipper's alert queries select on it, and
 *  the two lines share field names (`pending`, `deadLetter`, ...) that would
 *  otherwise be ambiguous across them. */
export const OPERATIONAL_METRICS_LOG_TYPE = "quadru-metrics";

/**
 * How long the whole collection may take — the budget for the SERIAL run, not
 * per section. Same number as the /readyz database ping, and for the same
 * reason: these are unbounded COUNTs, they run after the pool has already
 * answered something trivial, and a lock wait or a saturated pool would
 * otherwise hang whichever loop asked.
 */
const DEFAULT_COUNTER_TIMEOUT_MS = 2_000;

interface ReconciliationCounters {
  /** Shops whose last detection pass found at least one drifted variant. */
  shopsWithDrift: number;
  /** Drifted variants summed across shops — the number L7 alerts on. */
  totalDrift: number;
  shopsWithError: number;
  /** How far past due the most overdue schedule is; 0 when none is due. A
   *  drain that stopped running shows up here and nowhere else. */
  oldestScheduleLagMs: number;
}

interface LeaseCounters {
  webhookInboxExpired: number;
  syncJobExpired: number;
  staleSyncLocks: number;
}

interface SnapshotCounters {
  shops: number;
  /** Age of the oldest catalog snapshot; 0 when no shop has one. */
  oldestSnapshotAgeMs: number;
}

export interface OperationalCounters {
  syncJobs: SyncJobMetrics | null;
  reconciliation: ReconciliationCounters | null;
  leases: LeaseCounters | null;
  snapshots: SnapshotCounters | null;
}

export interface OperationalCountersDeps {
  db?: PrismaClient;
  /** Wall clock; injected so the age/lag arithmetic is assertable. */
  now?: () => Date;
  timeoutMs?: number;
}

interface Deadline {
  /** Run one section under the shared deadline, converting any failure — the
   *  section's own, or the deadline — into `null`. */
  section<T>(read: () => Promise<T>): Promise<T | null>;
  cancel(): void;
}

/**
 * ONE deadline for the whole serial run. Sections no longer run concurrently,
 * so a per-section budget would let the pass take four times as long as the
 * number it is nominally bounded by; a shared clock keeps the guarantee the
 * callers actually rely on ("this returns within timeoutMs"). A section that
 * starts after the deadline has already passed is skipped rather than raced —
 * it would only lose, and issuing its queries first is exactly the load this
 * bound exists to shed. The timer is unref'd and always cleared, so a counters
 * read can never be the reason the process will not exit.
 */
function startDeadline(timeoutMs: number): Deadline {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const overrun = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  // Nothing observes this rejection until a section races it, and an overrun
  // that lands between two sections is observed by nobody at all — which Node
  // would report as an unhandled rejection.
  overrun.catch(() => {});

  return {
    async section<T>(read: () => Promise<T>): Promise<T | null> {
      if (expired) return null;
      try {
        return await Promise.race([read(), overrun]);
      } catch {
        return null;
      }
    },
    cancel() {
      if (timer) clearTimeout(timer);
    },
  };
}

async function readReconciliation(
  db: PrismaClient,
  now: Date,
): Promise<ReconciliationCounters> {
  const shopsWithDrift = await db.reconciliationSchedule.count({
    where: { lastDriftCount: { gt: 0 } },
  });
  const driftTotal = await db.reconciliationSchedule.aggregate({
    _sum: { lastDriftCount: true },
  });
  const shopsWithError = await db.reconciliationSchedule.count({
    where: { lastError: { not: null } },
  });
  const oldestDue = await db.reconciliationSchedule.aggregate({
    _min: { runAfter: true },
  });

  const oldestRunAfter = oldestDue._min.runAfter;
  return {
    shopsWithDrift,
    totalDrift: driftTotal._sum.lastDriftCount ?? 0,
    shopsWithError,
    // Clamped at zero: a schedule whose runAfter is in the FUTURE is not late,
    // it is simply not due yet, and a negative "lag" would read as a clock bug.
    oldestScheduleLagMs: oldestRunAfter
      ? Math.max(0, now.getTime() - oldestRunAfter.getTime())
      : 0,
  };
}

async function readLeases(db: PrismaClient, now: Date): Promise<LeaseCounters> {
  const staleLockCutoff = new Date(now.getTime() - STALE_SYNC_LOCK_MS);
  const webhookInboxExpired = await db.webhookInbox.count({
    where: { status: "PROCESSING", leaseExpiresAt: { lt: now } },
  });
  const syncJobExpired = await db.syncJob.count({
    where: { status: "PROCESSING", leaseExpiresAt: { lt: now } },
  });
  // Only shops that still have a Square connection can count. A SyncLock row
  // for a shop that has since uninstalled or disconnected has no path back to
  // zero — teardown removes it now, but a row orphaned before that, or by a
  // teardown that never landed, would otherwise hold L9 above zero forever with
  // nothing an operator could do about it. Two statements rather than a join
  // because SyncLock has no relation to SquareConnection in the schema; the
  // shop list is one row per connected shop, and both queries are indexed.
  const connectedShops = await db.squareConnection.findMany({
    select: { shop: true },
  });
  const staleSyncLocks =
    connectedShops.length === 0
      ? 0
      : await db.syncLock.count({
          where: {
            lockedAt: { lt: staleLockCutoff },
            shop: { in: connectedShops.map((connection) => connection.shop) },
          },
        });

  return { webhookInboxExpired, syncJobExpired, staleSyncLocks };
}

async function readSnapshots(
  db: PrismaClient,
  now: Date,
): Promise<SnapshotCounters> {
  const shops = await db.shopifyCatalogSnapshot.count();
  const oldest = await db.shopifyCatalogSnapshot.aggregate({
    _min: { snapshotAt: true },
  });

  const oldestSnapshotAt = oldest._min.snapshotAt;
  return {
    shops,
    oldestSnapshotAgeMs: oldestSnapshotAt
      ? Math.max(0, now.getTime() - oldestSnapshotAt.getTime())
      : 0,
  };
}

/**
 * Gather every operational counter. Never throws and never runs longer than
 * `timeoutMs`: both callers treat this as a reporting-only side channel, and a
 * side channel that can fail the thing it reports on is worse than no side
 * channel at all. One query in flight at a time (see the header) — a slow
 * database makes the report late or partial, never the app's problem.
 */
export async function collectOperationalCounters(
  deps: OperationalCountersDeps = {},
): Promise<OperationalCounters> {
  const db = deps.db ?? prisma;
  const now = deps.now ? deps.now() : new Date();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_COUNTER_TIMEOUT_MS;

  const deadline = startDeadline(timeoutMs);
  try {
    const syncJobs = await deadline.section(() =>
      collectSyncJobMetrics({ db, now: () => now }),
    );
    const reconciliation = await deadline.section(() =>
      readReconciliation(db, now),
    );
    const leases = await deadline.section(() => readLeases(db, now));
    const snapshots = await deadline.section(() => readSnapshots(db, now));

    return { syncJobs, reconciliation, leases, snapshots };
  } finally {
    deadline.cancel();
  }
}

/** The flat journald projection: one prefixed key per number, `null` for a
 *  section that could not be read. Flat because log shippers' flattening rules
 *  differ and an alert query has to name a field that is certainly there;
 *  prefixed because `pending`/`deadLetter`/`oldestPendingAgeMs` already mean
 *  something else on the webhook worker's own metrics line. */
export function flattenOperationalCounters(
  counters: OperationalCounters,
): Record<string, number | null> {
  const { syncJobs, reconciliation, leases, snapshots } = counters;
  return {
    syncJobPending: syncJobs?.pending ?? null,
    syncJobProcessing: syncJobs?.processing ?? null,
    syncJobRetryable: syncJobs?.retryable ?? null,
    syncJobDeadLetter: syncJobs?.deadLetter ?? null,
    syncJobOldestPendingAgeMs: syncJobs?.oldestPendingAgeMs ?? null,
    reconcileShopsWithDrift: reconciliation?.shopsWithDrift ?? null,
    reconcileTotalDrift: reconciliation?.totalDrift ?? null,
    reconcileShopsWithError: reconciliation?.shopsWithError ?? null,
    reconcileOldestScheduleLagMs: reconciliation?.oldestScheduleLagMs ?? null,
    leaseExpiredWebhookInbox: leases?.webhookInboxExpired ?? null,
    leaseExpiredSyncJob: leases?.syncJobExpired ?? null,
    staleSyncLocks: leases?.staleSyncLocks ?? null,
    snapshotShops: snapshots?.shops ?? null,
    oldestSnapshotAgeMs: snapshots?.oldestSnapshotAgeMs ?? null,
  };
}
