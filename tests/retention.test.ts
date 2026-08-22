import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  RETENTION_SCHEDULE_ID,
  RETENTION_SOURCES,
  RETENTION_WINDOW_DAYS,
  buildRollups,
  drainRetention,
  emitRetentionTableMetrics,
  pruneSource,
  sweepRetention,
  utcDay,
  type RetentionSource,
} from "../app/.server/retention";

const db = prisma as unknown as PrismaMock;
const noLog = () => {};

function detail(
  id: string,
  shop: string,
  ts: string,
  outcome: "success" | "error" | "other",
  latencyMs: number | null = null,
) {
  return { id, shop, ts: new Date(ts), outcome, latencyMs };
}

// -----------------------------------------------------------------------
// buildRollups — the pure aggregation
// -----------------------------------------------------------------------

describe("buildRollups", () => {
  it("buckets by shop + UTC day and counts success / error / other", () => {
    const rows = [
      detail("a", "s1", "2026-05-01T01:00:00Z", "success"),
      detail("b", "s1", "2026-05-01T23:59:00Z", "error"),
      detail("c", "s1", "2026-05-01T12:00:00Z", "other"),
      // Next UTC day, same shop → separate bucket.
      detail("d", "s1", "2026-05-02T00:00:01Z", "success"),
      // Different shop, same day → separate bucket.
      detail("e", "s2", "2026-05-01T10:00:00Z", "success"),
    ];

    const buckets = buildRollups(rows, "SYNC_EVENT");
    const byKey = new Map(buckets.map((b) => [`${b.shop}:${b.day}`, b]));

    expect(byKey.get("s1:2026-05-01")).toMatchObject({
      totalCount: 3,
      successCount: 1,
      errorCount: 1,
      otherCount: 1,
    });
    expect(byKey.get("s1:2026-05-02")).toMatchObject({ totalCount: 1, successCount: 1 });
    expect(byKey.get("s2:2026-05-01")).toMatchObject({ totalCount: 1, successCount: 1 });
  });

  it("sums latency only over rows that carry it", () => {
    const rows = [
      detail("a", "s1", "2026-05-01T01:00:00Z", "success", 100),
      detail("b", "s1", "2026-05-01T02:00:00Z", "success", 300),
      detail("c", "s1", "2026-05-01T03:00:00Z", "error", null),
    ];
    const [bucket] = buildRollups(rows, "REFRESH_LOG");
    expect(bucket.latencySumMs).toBe(400);
    expect(bucket.latencyCount).toBe(2);
    expect(bucket.totalCount).toBe(3);
  });

  it("utcDay is the ISO calendar date in UTC", () => {
    expect(utcDay(new Date("2026-05-01T23:30:00Z"))).toBe("2026-05-01");
    expect(utcDay(new Date("2026-05-02T00:30:00Z"))).toBe("2026-05-02");
  });
});

// -----------------------------------------------------------------------
// Source `where` clauses — terminal-only + age cutoff
// -----------------------------------------------------------------------

function sourceByName(name: RetentionSource) {
  const config = RETENTION_SOURCES.find((s) => s.source === name);
  if (!config) throw new Error(`missing source ${name}`);
  return config;
}

describe("RETENTION_SOURCES — never a candidate that is live state", () => {
  const cutoff = new Date("2026-06-01T00:00:00Z");

  it("SyncJob prunes only terminal jobs older than the cutoff", async () => {
    db.syncJob.findMany.mockResolvedValue([]);
    await sourceByName("SYNC_JOB").fetch(prisma as never, cutoff, 10);
    const where = db.syncJob.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["COMPLETED", "DEAD_LETTER"] });
  });

  it("RefreshLog never prunes a RUNNING refresh", async () => {
    db.refreshLog.findMany.mockResolvedValue([]);
    await sourceByName("REFRESH_LOG").fetch(prisma as never, cutoff, 10);
    const where = db.refreshLog.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["SUCCESS", "ERROR"] });
  });

  // The security property, asserted as an ABSENCE: WebhookInbox's
  // (provider, deliveryId) is the anti-replay record and ProviderOperation's
  // (provider, idempotencyKey) the outbound idempotency ledger, and neither
  // stops being load-bearing when the row goes terminal. Re-adding either as a
  // source must fail here.
  it("never prunes durable webhook replay or provider idempotency records", () => {
    const sources = RETENTION_SOURCES.map((s) => s.source);
    expect(sources).not.toContain("WEBHOOK_INBOX");
    expect(sources).not.toContain("PROVIDER_OPERATION");
  });
});

// -----------------------------------------------------------------------
// pruneSource — roll up + delete atomically, batched
// -----------------------------------------------------------------------

describe("pruneSource", () => {
  it("rolls each batch up and deletes exactly its ids in ONE transaction", async () => {
    db.syncEvent.findMany
      .mockResolvedValueOnce([
        { id: "e1", shop: "s1", createdAt: new Date("2026-05-01T00:00:00Z"), status: "SUCCESS" },
        { id: "e2", shop: "s1", createdAt: new Date("2026-05-01T00:00:00Z"), status: "ERROR" },
      ])
      .mockResolvedValue([]);

    const result = await pruneSource(
      prisma as never,
      sourceByName("SYNC_EVENT"),
      new Date("2026-06-01T00:00:00Z"),
      2, // batch size
      10, // max batches
    );

    expect(result).toEqual({ source: "SYNC_EVENT", rolledUp: 2, deleted: 2 });

    // The rollup upsert increments by the batch's counts.
    expect(db.syncRetentionDay.upsert).toHaveBeenCalledTimes(1);
    const upsertArg = db.syncRetentionDay.upsert.mock.calls[0][0];
    expect(upsertArg.update).toMatchObject({
      totalCount: { increment: 2 },
      successCount: { increment: 1 },
      errorCount: { increment: 1 },
    });

    // The exact ids are deleted, and the delete + the rollup went through one
    // $transaction (idempotency: they commit together or not at all).
    expect(db.syncEvent.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["e1", "e2"] } },
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    const txOps = db.$transaction.mock.calls[0][0];
    expect(Array.isArray(txOps)).toBe(true);
    expect(txOps).toHaveLength(2); // one upsert + one deleteMany
  });

  it("loops batch-by-batch until a short page drains the source", async () => {
    db.syncEvent.findMany
      .mockResolvedValueOnce([
        { id: "e1", shop: "s1", createdAt: new Date("2026-05-01T00:00:00Z"), status: "SUCCESS" },
        { id: "e2", shop: "s1", createdAt: new Date("2026-05-01T00:00:00Z"), status: "SUCCESS" },
      ]) // full batch → keep going
      .mockResolvedValueOnce([
        { id: "e3", shop: "s1", createdAt: new Date("2026-05-01T00:00:00Z"), status: "SUCCESS" },
      ]) // short batch → stop
      .mockResolvedValue([]);

    const result = await pruneSource(
      prisma as never,
      sourceByName("SYNC_EVENT"),
      new Date("2026-06-01T00:00:00Z"),
      2,
      10,
    );

    expect(result.deleted).toBe(3);
    expect(db.syncEvent.findMany).toHaveBeenCalledTimes(2);
  });

  it("SyncJob deletes its link-result children FIRST, in the same transaction", async () => {
    db.syncJob.findMany
      .mockResolvedValueOnce([
        {
          id: "j1",
          shop: "s1",
          createdAt: new Date("2026-05-01T00:00:00Z"),
          startedAt: new Date("2026-05-01T00:00:00Z"),
          finishedAt: new Date("2026-05-01T00:00:05Z"),
          status: "COMPLETED",
        },
      ])
      .mockResolvedValue([]);

    await pruneSource(
      prisma as never,
      sourceByName("SYNC_JOB"),
      new Date("2026-06-01T00:00:00Z"),
      5,
      10,
    );

    expect(db.syncJobLinkResult.deleteMany).toHaveBeenCalledWith({
      where: { jobId: { in: ["j1"] } },
    });
    expect(db.syncJob.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["j1"] } } });
  });
});

// -----------------------------------------------------------------------
// sweepRetention — cutoff + every source
// -----------------------------------------------------------------------

describe("sweepRetention", () => {
  it("computes the cutoff as now minus the retention window", async () => {
    const now = new Date("2026-06-30T12:00:00Z");
    db.syncEvent.findMany.mockResolvedValue([]);

    await sweepRetention({
      db: prisma as never,
      now: () => now,
      sources: [sourceByName("SYNC_EVENT")],
      log: noLog,
    });

    const expectedCutoff = new Date(
      now.getTime() - RETENTION_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    const where = db.syncEvent.findMany.mock.calls[0][0].where;
    expect(where.createdAt.lt).toEqual(expectedCutoff);
  });

  it("aggregates results across every source", async () => {
    db.syncEvent.findMany
      .mockResolvedValueOnce([
        { id: "e1", shop: "s1", createdAt: new Date("2026-01-01T00:00:00Z"), status: "SUCCESS" },
      ])
      .mockResolvedValue([]);
    db.refreshLog.findMany.mockResolvedValue([]);
    db.syncJob.findMany.mockResolvedValue([]);

    const summary = await sweepRetention({
      db: prisma as never,
      now: () => new Date("2026-06-01T00:00:00Z"),
      log: noLog,
    });

    expect(summary.rolledUp).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(summary.bySource).toHaveLength(RETENTION_SOURCES.length);
  });
});

// -----------------------------------------------------------------------
// drainRetention — the durable-timer tick
// -----------------------------------------------------------------------

describe("drainRetention", () => {
  const now = new Date("2026-06-30T12:00:00Z");

  it("does nothing while the sweep is not yet due", async () => {
    db.retentionSchedule.findUnique.mockResolvedValue({
      id: RETENTION_SCHEDULE_ID,
      runAfter: new Date("2026-07-01T00:00:00Z"), // future
    });
    const sweep = vi.fn();

    const result = await drainRetention({ db: prisma as never, now: () => now, sweep, log: noLog });

    expect(result.ran).toBe(false);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("claims a due tick by advancing runAfter a full interval, then sweeps", async () => {
    const observedRunAfter = new Date("2026-06-30T00:00:00Z");
    db.retentionSchedule.findUnique.mockResolvedValue({
      id: RETENTION_SCHEDULE_ID,
      runAfter: observedRunAfter,
    });
    db.retentionSchedule.updateMany.mockResolvedValue({ count: 1 }); // claim won
    const sweep = vi
      .fn()
      .mockResolvedValue({ rolledUp: 4, deleted: 4, bySource: [] });
    const emitMetrics = vi.fn();

    const result = await drainRetention({
      db: prisma as never,
      now: () => now,
      intervalMs: 24 * 60 * 60 * 1000,
      sweep,
      emitMetrics,
      log: noLog,
    });

    expect(result).toMatchObject({ ran: true, rolledUp: 4, deleted: 4 });
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(emitMetrics).toHaveBeenCalledTimes(1);

    // CLAIM guarded on the EXACT observed runAfter; advanced by one interval.
    const claim = db.retentionSchedule.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({ id: RETENTION_SCHEDULE_ID, runAfter: observedRunAfter });
    expect(claim.data.runAfter).toEqual(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  });

  it("stands down when a concurrent drain already claimed the tick", async () => {
    db.retentionSchedule.findUnique.mockResolvedValue({
      id: RETENTION_SCHEDULE_ID,
      runAfter: new Date("2026-06-30T00:00:00Z"),
    });
    db.retentionSchedule.updateMany.mockResolvedValue({ count: 0 }); // lost race
    const sweep = vi.fn();

    const result = await drainRetention({ db: prisma as never, now: () => now, sweep, log: noLog });

    expect(result.ran).toBe(false);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("records the error and does not throw when a sweep fails", async () => {
    db.retentionSchedule.findUnique.mockResolvedValue({
      id: RETENTION_SCHEDULE_ID,
      runAfter: new Date("2026-06-30T00:00:00Z"),
    });
    db.retentionSchedule.updateMany.mockResolvedValue({ count: 1 });
    const sweep = vi.fn().mockRejectedValue(new Error("prune blew up"));

    const result = await drainRetention({
      db: prisma as never,
      now: () => now,
      sweep,
      emitMetrics: vi.fn(),
      log: noLog,
    });

    expect(result).toMatchObject({ ran: true, error: "prune blew up" });
    // The last-run summary records the failure (second updateMany call).
    const lastRun = db.retentionSchedule.updateMany.mock.calls.at(-1)?.[0];
    expect(lastRun?.data).toMatchObject({ lastStatus: "error", lastError: "prune blew up" });
  });
});

// -----------------------------------------------------------------------
// emitRetentionTableMetrics — observability, never fails the sweep
// -----------------------------------------------------------------------

describe("emitRetentionTableMetrics", () => {
  it("emits one table-stats line per row the stats view returns", async () => {
    db.$queryRaw.mockResolvedValueOnce([
      {
        table: "SyncEvent",
        liveTuples: 10n,
        deadTuples: 2n,
        totalBytes: 8192n,
        indexBytes: 4096n,
        vacuumLagSeconds: 60n,
      },
    ]);
    const lines: Record<string, unknown>[] = [];

    await emitRetentionTableMetrics(prisma as never, (r) => lines.push(r));

    expect(lines).toEqual([
      {
        event: "table-stats",
        table: "SyncEvent",
        liveTuples: 10,
        deadTuples: 2,
        totalBytes: 8192,
        indexBytes: 4096,
        vacuumLagSeconds: 60,
      },
    ]);
  });

  it("degrades to an error line, never a throw, when the stats query fails", async () => {
    db.$queryRaw.mockRejectedValueOnce(new Error("no pg_stat"));
    const lines: Record<string, unknown>[] = [];

    await expect(
      emitRetentionTableMetrics(prisma as never, (r) => lines.push(r)),
    ).resolves.toBeUndefined();
    expect(lines[0]).toMatchObject({ event: "table-stats-error" });
  });
});
