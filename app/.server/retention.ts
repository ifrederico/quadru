// -----------------------------------------------------------------------
// Retention (to-do.md P3-13.1).
//
// The detailed operational tables grow without bound: every inventory write
// lands a SyncEvent, every refresh a RefreshLog, every background job a SyncJob.
// Kept forever they bloat the tables and their indexes and slow the very drains
// that write them. This prunes detail past a documented window WITHOUT losing
// the shape of the history: each detail row is first rolled into a daily
// success/error/latency aggregate (SyncRetentionDay), and only then deleted.
//
// The three properties the task asks for:
//
//  - IDEMPOTENT: the rollup upsert (an `increment`) and the detail delete run in
//    ONE transaction per batch. A crash between them either rolls back (detail
//    stays, re-rolled next pass) or commits both (folded in exactly once). A
//    batch therefore only ever increments the aggregate by the rows it also
//    deletes — re-running the sweep can never double-count.
//  - RESUMABLE: all progress is the deletion itself. On restart the sweep reads
//    only detail still present and older than the cutoff, so it continues where
//    the last (possibly crashed) pass left off. The schedule row's next-due time
//    survives the process — unlike an in-memory timer.
//  - OBSERVABLE: each sweep records lastRunAt / lastStatus / lastRolledUp /
//    lastDeleted / lastError on the singleton schedule row and emits structured
//    log lines, including table/index sizes, dead-tuple counts and autovacuum
//    lag for the pruned tables.
//
// Only TERMINAL detail is prunable: a PENDING/PROCESSING/RETRYABLE SyncJob (live
// work) and a RUNNING RefreshLog are never touched — pruning them would drop the
// durable state waves 1–2 depend on. SyncEvent has no live state, so all of it is
// prunable once old.
//
// Two tables this sweep once pruned are now DELIBERATELY NEVER PRUNED, and the
// reason is security rather than bookkeeping — their value is the unique key, not
// the row, and the key stays load-bearing long after the row goes terminal:
//
//  - WebhookInbox (provider, deliveryId) is the anti-replay record. Provider HMAC
//    signatures carry no expiry, so a delivery captured today verifies forever;
//    the only thing that stops an attacker (or a confused provider) replaying it
//    is that we already have its deliveryId on file. Prune a COMPLETED row and
//    that same signed body becomes a fresh, accepted delivery.
//  - ProviderOperation (provider, idempotencyKey) is the outbound idempotency
//    ledger. It is what makes a retried write apply once instead of twice; a
//    SUCCESS row is precisely the row that must survive to suppress the retry.
//
// So they grow for the life of an install and are removed only by uninstall
// teardown, which drops the shop's rows wholesale. They stay in
// RETENTION_MONITORED_TABLES so that growth is at least visible to an operator.
//
// Scheduling reuses the durable-timer shape of ReconciliationSchedule (P1-2.5):
// a single global RetentionSchedule row drained on the worker's own independent
// supervised loop (startWebhookInboxWorker), never a load-bearing setInterval. A
// due tick is CLAIMED by advancing runAfter a full interval under a guarded
// compare-and-set BEFORE the sweep, so two overlapping drains can never run the
// same tick twice.
// -----------------------------------------------------------------------

import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";

import { DETAILED_RECORD_RETENTION_DAYS } from "../lib/data-practices";
import prisma from "../db.server";
import { createLogSink } from "./log-sink";
import { claimScheduleTick } from "./schedule-tick";

// -----------------------------------------------------------------------
// Tunables
// -----------------------------------------------------------------------

/** Documented retention window: detail older than this many days is rolled up
 *  and pruned. Chosen at the low end of the 30–90 day band — the detail is a
 *  short operational audit trail (recent sync activity, recent deliveries), and
 *  the daily aggregate preserves the long-term success/error/latency shape.
 *
 *  "Documented" is literal: this is app/lib/data-practices.ts's constant, which
 *  is also what /privacy prints. The window a merchant is told about and the
 *  window the sweep prunes by cannot drift apart, because they are one value. */
export const RETENTION_WINDOW_DAYS = DETAILED_RECORD_RETENTION_DAYS;

/** How long between full retention sweeps. A sweep is pure housekeeping, so a
 *  coarse daily cadence keeps its cost negligible; the window is measured in
 *  days, so a day's granularity on the sweep loses nothing. */
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How often the worker loop calls the drain. Far shorter than the interval so a
 *  due sweep fires promptly after a restart, but not every idle poll — the due
 *  check is a single indexed singleton read. */
export const RETENTION_DRAIN_INTERVAL_MS = 60 * 60 * 1000;

/** Rows pruned per source per transaction. Bounds one transaction's size (and
 *  its lock footprint) so the sweep never takes a table-wide long lock. */
const RETENTION_BATCH = 1_000;

/** Max batches per source in one sweep, bounding total work per drain so a huge
 *  backlog is drained across several sweeps instead of one very long pass. The
 *  leftover is simply pruned on the next due sweep. */
const RETENTION_MAX_BATCHES_PER_SOURCE = 100;

/** The singleton schedule row's id. */
export const RETENTION_SCHEDULE_ID = "singleton";

/** The tables the monitoring line reports on — a SUPERSET of the pruned sources,
 *  not a mirror of them. emitRetentionTableMetrics interpolates this list into
 *  its pg_stat_user_tables filter (Prisma.join, so the names travel as bound
 *  parameters). WebhookInbox and ProviderOperation are listed precisely BECAUSE
 *  nothing prunes them: they grow until uninstall, so this line is the only
 *  standing signal of that growth (and of the vacuum lag it drags along). */
export const RETENTION_MONITORED_TABLES = [
  "SyncEvent",
  "RefreshLog",
  "WebhookInbox",
  "SyncJob",
  "ProviderOperation",
  "SyncRetentionDay",
] as const;

// -----------------------------------------------------------------------
// Sources
// -----------------------------------------------------------------------

/** WEBHOOK_INBOX and PROVIDER_OPERATION are no longer sources — nothing prunes
 *  those tables. They remain in the union only because SyncRetentionDay rows
 *  written while they WERE pruned still carry those `source` values, and reading
 *  that history back has to stay typed. */
export type RetentionSource =
  | "SYNC_EVENT"
  | "REFRESH_LOG"
  | "WEBHOOK_INBOX"
  | "SYNC_JOB"
  | "PROVIDER_OPERATION";

type Outcome = "success" | "error" | "other";

/** A detail row projected to the only fields the rollup needs. */
interface DetailRow {
  id: string;
  shop: string;
  /** The timestamp bucketed to a UTC day. */
  ts: Date;
  outcome: Outcome;
  /** Milliseconds of duration, or null for a source with no start/finish pair. */
  latencyMs: number | null;
}

// Minimal Prisma surface, so the module is testable with an injected fake db.
type Delegate = {
  findMany: (args: Record<string, unknown>) => Promise<Record<string, unknown>[]>;
  deleteMany: (args: Record<string, unknown>) => Promise<{ count: number }>;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyPromise = Promise<any>;

/** Everything the sweep needs to know about one detail table. */
interface SourceConfig {
  source: RetentionSource;
  /** Read a page of prunable rows (older than cutoff, terminal only), oldest
   *  first, projected to DetailRow. */
  fetch: (db: PrismaClient, cutoff: Date, take: number) => Promise<DetailRow[]>;
  /** The delete operation(s) for these ids, as unawaited PrismaPromises to run
   *  INSIDE the batch transaction next to the rollup upserts. Children first
   *  where a FK relation exists (SyncJob → SyncJobLinkResult). */
  deleteOps: (db: PrismaClient, ids: string[]) => AnyPromise[];
}

function ms(from: Date | null | undefined, to: Date | null | undefined): number | null {
  if (!from || !to) return null;
  const d = to.getTime() - from.getTime();
  return Number.isFinite(d) && d >= 0 ? d : null;
}

/** The three source descriptors. Each `where` carries BOTH the age cutoff and
 *  the terminal-only guard (SyncJob's terminal statuses, RefreshLog's settled
 *  ones), so live durable state is never a prune candidate. WebhookInbox and
 *  ProviderOperation are absent BY DESIGN and must stay absent: their unique keys
 *  are anti-replay and outbound-idempotency state that outlives the row's
 *  terminal status — see the file header. Only uninstall teardown deletes them. */
export const RETENTION_SOURCES: SourceConfig[] = [
  {
    source: "SYNC_EVENT",
    fetch: async (db, cutoff, take) => {
      const rows = await (db.syncEvent as unknown as Delegate).findMany({
        where: { createdAt: { lt: cutoff } },
        orderBy: { createdAt: "asc" },
        take,
        select: { id: true, shop: true, createdAt: true, status: true },
      });
      return rows.map((r) => ({
        id: r.id as string,
        shop: r.shop as string,
        ts: r.createdAt as Date,
        outcome:
          r.status === "SUCCESS" ? "success" : r.status === "ERROR" ? "error" : "other",
        latencyMs: null,
      }));
    },
    deleteOps: (db, ids) => [
      (db.syncEvent as unknown as Delegate).deleteMany({ where: { id: { in: ids } } }),
    ],
  },
  {
    source: "REFRESH_LOG",
    fetch: async (db, cutoff, take) => {
      const rows = await (db.refreshLog as unknown as Delegate).findMany({
        // Never a RUNNING refresh — only a settled one.
        where: { startedAt: { lt: cutoff }, status: { in: ["SUCCESS", "ERROR"] } },
        orderBy: { startedAt: "asc" },
        take,
        select: {
          id: true,
          shop: true,
          startedAt: true,
          completedAt: true,
          status: true,
        },
      });
      return rows.map((r) => ({
        id: r.id as string,
        shop: r.shop as string,
        ts: r.startedAt as Date,
        outcome: r.status === "SUCCESS" ? "success" : "error",
        latencyMs: ms(r.startedAt as Date, r.completedAt as Date | null),
      }));
    },
    deleteOps: (db, ids) => [
      (db.refreshLog as unknown as Delegate).deleteMany({ where: { id: { in: ids } } }),
    ],
  },
  {
    source: "SYNC_JOB",
    fetch: async (db, cutoff, take) => {
      const rows = await (db.syncJob as unknown as Delegate).findMany({
        // Only terminal jobs — a live job's row is the resume anchor.
        where: {
          createdAt: { lt: cutoff },
          status: { in: ["COMPLETED", "DEAD_LETTER"] },
        },
        orderBy: { createdAt: "asc" },
        take,
        select: {
          id: true,
          shop: true,
          createdAt: true,
          startedAt: true,
          finishedAt: true,
          status: true,
        },
      });
      return rows.map((r) => ({
        id: r.id as string,
        shop: r.shop as string,
        ts: r.createdAt as Date,
        outcome: r.status === "COMPLETED" ? "success" : "error",
        latencyMs: ms(r.startedAt as Date | null, r.finishedAt as Date | null),
      }));
    },
    // Children first, though the FK cascades, so the intent survives a relation
    // change and the delete is explicit against a mock too.
    deleteOps: (db, ids) => [
      (db.syncJobLinkResult as unknown as Delegate).deleteMany({
        where: { jobId: { in: ids } },
      }),
      (db.syncJob as unknown as Delegate).deleteMany({ where: { id: { in: ids } } }),
    ],
  },
];

// -----------------------------------------------------------------------
// Rollup
// -----------------------------------------------------------------------

export interface RollupBucket {
  shop: string;
  day: string;
  source: RetentionSource;
  totalCount: number;
  successCount: number;
  errorCount: number;
  otherCount: number;
  latencySumMs: number;
  latencyCount: number;
}

/** UTC calendar day (YYYY-MM-DD) of a timestamp — the aggregate's bucket key. */
export function utcDay(ts: Date): string {
  return ts.toISOString().slice(0, 10);
}

const KEY_SEP = "\u0000";

/**
 * Fold a page of detail rows into per-(shop, day) buckets for one source. Pure:
 * the genuine unit of the rollup, so a wrong day bucket or a miscounted outcome
 * is caught without a database.
 */
export function buildRollups(rows: DetailRow[], source: RetentionSource): RollupBucket[] {
  const buckets = new Map<string, RollupBucket>();
  for (const row of rows) {
    const day = utcDay(row.ts);
    const key = `${row.shop}${KEY_SEP}${day}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        shop: row.shop,
        day,
        source,
        totalCount: 0,
        successCount: 0,
        errorCount: 0,
        otherCount: 0,
        latencySumMs: 0,
        latencyCount: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.totalCount += 1;
    if (row.outcome === "success") bucket.successCount += 1;
    else if (row.outcome === "error") bucket.errorCount += 1;
    else bucket.otherCount += 1;
    if (row.latencyMs !== null) {
      bucket.latencySumMs += row.latencyMs;
      bucket.latencyCount += 1;
    }
  }
  return [...buckets.values()];
}

// -----------------------------------------------------------------------
// Sweep
// -----------------------------------------------------------------------

export type RetentionLog = (record: Record<string, unknown>) => void;

// `level` is seeded here (createLogSink spreads the record after it), so the
// sweep's failure lines below can and do say `level: "error"` — the catch-all
// alert (docs/monitoring.md, L12) selects on that field, and a retention sweep
// that fails silently is exactly the class of failure it exists to catch.
const defaultLog: RetentionLog = createLogSink("retention");

export interface RetentionSweepDeps {
  db?: PrismaClient;
  now?: () => Date;
  windowDays?: number;
  batch?: number;
  maxBatchesPerSource?: number;
  log?: RetentionLog;
  /** Overridable source list (tests inject a single source). */
  sources?: SourceConfig[];
}

export interface RetentionSourceResult {
  source: RetentionSource;
  rolledUp: number;
  deleted: number;
}

export interface RetentionSweepSummary {
  rolledUp: number;
  deleted: number;
  bySource: RetentionSourceResult[];
}

/** The upsert op that folds one bucket into SyncRetentionDay, as an unawaited
 *  PrismaPromise. `increment` is what keeps the rollup idempotent across a
 *  re-run — see the file header. */
function rollupUpsertOp(db: PrismaClient, bucket: RollupBucket): AnyPromise {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (db as any).syncRetentionDay.upsert({
    where: {
      shop_day_source: { shop: bucket.shop, day: bucket.day, source: bucket.source },
    },
    create: {
      shop: bucket.shop,
      day: bucket.day,
      source: bucket.source,
      totalCount: bucket.totalCount,
      successCount: bucket.successCount,
      errorCount: bucket.errorCount,
      otherCount: bucket.otherCount,
      latencySumMs: BigInt(bucket.latencySumMs),
      latencyCount: bucket.latencyCount,
    },
    update: {
      totalCount: { increment: bucket.totalCount },
      successCount: { increment: bucket.successCount },
      errorCount: { increment: bucket.errorCount },
      otherCount: { increment: bucket.otherCount },
      latencySumMs: { increment: BigInt(bucket.latencySumMs) },
      latencyCount: { increment: bucket.latencyCount },
    },
  });
}

/** Prune one source: roll up + delete a batch atomically, repeating until the
 *  source is drained or the per-source batch cap is hit. */
export async function pruneSource(
  db: PrismaClient,
  config: SourceConfig,
  cutoff: Date,
  batch: number,
  maxBatches: number,
): Promise<RetentionSourceResult> {
  let rolledUp = 0;
  let deleted = 0;
  for (let pass = 0; pass < maxBatches; pass += 1) {
    const rows = await config.fetch(db, cutoff, batch);
    if (rows.length === 0) break;

    const buckets = buildRollups(rows, config.source);
    const ids = rows.map((r) => r.id);
    const ops: AnyPromise[] = [
      ...buckets.map((bucket) => rollupUpsertOp(db, bucket)),
      ...config.deleteOps(db, ids),
    ];
    // One transaction: the rollup increments and the detail deletes commit
    // together or not at all — the property that makes the sweep idempotent. The
    // ops are PrismaPromises built from `db` delegates (the same array-form
    // $transaction teardown uses); the cast satisfies the delegate-erased types.
    await db.$transaction(ops as never);

    rolledUp += rows.length;
    deleted += rows.length;
    if (rows.length < batch) break;
  }
  return { source: config.source, rolledUp, deleted };
}

/** Run one full retention sweep across every source. Never throws for a single
 *  source's failure to abort the rest — the drain records the error. */
export async function sweepRetention(
  deps: RetentionSweepDeps = {},
): Promise<RetentionSweepSummary> {
  const db = deps.db ?? prisma;
  const now = deps.now?.() ?? new Date();
  const windowDays = deps.windowDays ?? RETENTION_WINDOW_DAYS;
  const batch = deps.batch ?? RETENTION_BATCH;
  const maxBatches = deps.maxBatchesPerSource ?? RETENTION_MAX_BATCHES_PER_SOURCE;
  const sources = deps.sources ?? RETENTION_SOURCES;

  const cutoff = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

  const bySource: RetentionSourceResult[] = [];
  let rolledUp = 0;
  let deleted = 0;
  for (const config of sources) {
    const result = await pruneSource(db, config, cutoff, batch, maxBatches);
    bySource.push(result);
    rolledUp += result.rolledUp;
    deleted += result.deleted;
  }
  return { rolledUp, deleted, bySource };
}

// -----------------------------------------------------------------------
// Monitoring — table/index sizes, dead tuples, autovacuum lag
// -----------------------------------------------------------------------

interface TableStatRow {
  table: string;
  liveTuples: number;
  deadTuples: number;
  totalBytes: number;
  indexBytes: number;
  vacuumLagSeconds: number | null;
}

/**
 * Emit one structured line per monitored table with its live/dead tuple counts,
 * total and index size, and how long since it was last (auto)vacuumed —
 * everything an operator needs to see whether the prune is keeping bloat and
 * vacuum lag in check. PostgreSQL-only (pg_stat_user_tables); on any other
 * client, or if the stats view is unavailable, it degrades to nothing rather
 * than failing the sweep.
 */
export async function emitRetentionTableMetrics(
  db: PrismaClient,
  log: RetentionLog,
): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = (await (db as any).$queryRaw`
      SELECT
        relname AS "table",
        n_live_tup AS "liveTuples",
        n_dead_tup AS "deadTuples",
        pg_total_relation_size(relid) AS "totalBytes",
        pg_indexes_size(relid) AS "indexBytes",
        EXTRACT(EPOCH FROM (now() - GREATEST(last_autovacuum, last_vacuum)))::bigint
          AS "vacuumLagSeconds"
      FROM pg_stat_user_tables
      WHERE relname IN (${Prisma.join([...RETENTION_MONITORED_TABLES])})
    `) as unknown;
    if (!Array.isArray(rows)) return;
    for (const raw of rows as Record<string, unknown>[]) {
      const stat: TableStatRow = {
        table: String(raw.table),
        liveTuples: Number(raw.liveTuples ?? 0),
        deadTuples: Number(raw.deadTuples ?? 0),
        totalBytes: Number(raw.totalBytes ?? 0),
        indexBytes: Number(raw.indexBytes ?? 0),
        vacuumLagSeconds:
          raw.vacuumLagSeconds === null || raw.vacuumLagSeconds === undefined
            ? null
            : Number(raw.vacuumLagSeconds),
      };
      log({ event: "table-stats", ...stat });
    }
  } catch (error) {
    // Monitoring must never fail the sweep it observes.
    log({
      event: "table-stats-error",
      level: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// -----------------------------------------------------------------------
// Drain — the durable-timer tick (reused from the P1-2.5 worker loop shape)
// -----------------------------------------------------------------------

export interface DrainRetentionDeps extends RetentionSweepDeps {
  intervalMs?: number;
  /** The sweep itself; overridable in tests. */
  sweep?: (deps: RetentionSweepDeps) => Promise<RetentionSweepSummary>;
  /** The monitoring emit; overridable/no-op in tests. */
  emitMetrics?: (db: PrismaClient, log: RetentionLog) => Promise<void>;
}

export interface DrainRetentionSummary {
  /** True when this drain claimed the due tick and ran the sweep. False when the
   *  sweep was not due yet or another drain claimed it first. */
  ran: boolean;
  rolledUp: number;
  deleted: number;
  error?: string;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Ensure the singleton schedule row exists, and if its sweep is due, CLAIM the
 * tick (advance runAfter under a guarded compare-and-set BEFORE running) and run
 * the sweep. Advancing before the run is what makes a due tick fire at most once
 * even when two drains race — the loser's guarded update matches zero rows.
 */
export async function drainRetention(
  deps: DrainRetentionDeps = {},
): Promise<DrainRetentionSummary> {
  const db = deps.db ?? prisma;
  const now = deps.now?.() ?? new Date();
  const intervalMs = deps.intervalMs ?? RETENTION_INTERVAL_MS;
  const log = deps.log ?? defaultLog;
  const sweep = deps.sweep ?? sweepRetention;
  const emitMetrics = deps.emitMetrics ?? emitRetentionTableMetrics;

  // Create-only seed: a first boot (or a fresh DB) gets a row due now; an
  // existing row's runAfter and last-run summary are never disturbed.
  await db.retentionSchedule.upsert({
    where: { id: RETENTION_SCHEDULE_ID },
    create: { id: RETENTION_SCHEDULE_ID, runAfter: now },
    update: {},
  });

  const row = await db.retentionSchedule.findUnique({
    where: { id: RETENTION_SCHEDULE_ID },
  });
  if (!row || row.runAfter.getTime() > now.getTime()) {
    return { ran: false, rolledUp: 0, deleted: 0 };
  }

  // CLAIM: advance runAfter a full interval, guarded on the EXACT runAfter we
  // observed — the shared compare-and-set the reconciliation drain also uses.
  const claimed = await claimScheduleTick(db.retentionSchedule, {
    where: { id: RETENTION_SCHEDULE_ID },
    observedRunAfter: row.runAfter,
    now,
    intervalMs,
  });
  if (!claimed) {
    return { ran: false, rolledUp: 0, deleted: 0 };
  }

  try {
    const result = await sweep({ ...deps, db, now: () => now, log });
    await db.retentionSchedule.updateMany({
      where: { id: RETENTION_SCHEDULE_ID },
      data: {
        lastRunAt: now,
        lastStatus: "ok",
        lastRolledUp: result.rolledUp,
        lastDeleted: result.deleted,
        lastError: null,
      },
    });
    await emitMetrics(db, log);
    log({
      event: "sweep",
      rolledUp: result.rolledUp,
      deleted: result.deleted,
      bySource: result.bySource,
    });
    return { ran: true, rolledUp: result.rolledUp, deleted: result.deleted };
  } catch (error) {
    const message = toMessage(error);
    await db.retentionSchedule.updateMany({
      where: { id: RETENTION_SCHEDULE_ID },
      data: { lastRunAt: now, lastStatus: "error", lastError: message },
    });
    log({ event: "sweep-error", level: "error", message });
    return { ran: true, rolledUp: 0, deleted: 0, error: message };
  }
}
