import { describe, expect, it, vi } from "vitest";

// The module reaches for the real Prisma client at import time; every test
// below passes its own stand-in, so the default is never used.
vi.mock("../app/db.server", () => ({ default: {} }));

import {
  collectOperationalCounters,
  flattenOperationalCounters,
  type OperationalCounters,
} from "../app/.server/operational-metrics";
import { STALE_SYNC_LOCK_MS } from "../app/.server/sync-lock-staleness";

const NOW = new Date("2026-07-24T12:00:00.000Z");
const CONNECTED_SHOP = "shop-a.myshopify.com";

interface FakeDbOptions {
  /** Model names whose every call should reject, to exercise section isolation. */
  broken?: string[];
  /** Model names whose every call should never settle. */
  hangs?: string[];
  /** Shops that still have a Square connection; defaults to one. */
  connectedShops?: { shop: string }[];
}

/**
 * A Prisma stand-in narrow enough to be read at a glance: each model answers
 * the count/aggregate/findFirst calls the collector makes, with fixed numbers
 * chosen to be distinguishable from one another in the assertions.
 */
function fakeDb(options: FakeDbOptions = {}) {
  const calls: Record<string, unknown[]> = {};
  // Peak number of reads outstanding at once. Every counter query the collector
  // issues passes through here, so this is the pool pressure one pass exerts.
  const concurrency = { inFlight: 0, peak: 0 };

  const model = (name: string, answers: Record<string, unknown>) => {
    const wrap =
      (method: string) =>
      (args?: unknown) => {
        (calls[`${name}.${method}`] ??= []).push(args);
        concurrency.inFlight += 1;
        concurrency.peak = Math.max(concurrency.peak, concurrency.inFlight);
        const settle = <T>(promise: Promise<T>) =>
          promise.finally(() => {
            concurrency.inFlight -= 1;
          });
        if (options.hangs?.includes(name)) return new Promise(() => {});
        if (options.broken?.includes(name)) {
          return settle(Promise.reject(new Error(`${name} unavailable`)));
        }
        const answer = answers[method];
        return settle(
          Promise.resolve(
            typeof answer === "function"
              ? (answer as (a?: unknown) => unknown)(args)
              : answer,
          ),
        );
      };
    return {
      count: wrap("count"),
      aggregate: wrap("aggregate"),
      findFirst: wrap("findFirst"),
      findMany: wrap("findMany"),
    };
  };

  return {
    calls,
    concurrency,
    db: {
      syncJob: model("syncJob", {
        // collectSyncJobMetrics issues four counts (pending / processing /
        // retryable / dead-letter) plus the oldest-pending lookup; the lease
        // gauge issues a fifth count. Answering by call order would be brittle,
        // so every syncJob.count answers the same number and the assertions
        // below check the SHAPE of the where clauses instead.
        count: 5,
        findFirst: {
          createdAt: new Date(NOW.getTime() - 90_000),
        },
      }),
      webhookInbox: model("webhookInbox", { count: 3 }),
      syncLock: model("syncLock", { count: 2 }),
      squareConnection: model("squareConnection", {
        findMany: options.connectedShops ?? [{ shop: CONNECTED_SHOP }],
      }),
      reconciliationSchedule: model("reconciliationSchedule", {
        count: 4,
        aggregate: (args: unknown) => {
          const a = args as { _sum?: unknown; _min?: unknown };
          if (a._sum) return { _sum: { lastDriftCount: 41 } };
          return { _min: { runAfter: new Date(NOW.getTime() - 300_000) } };
        },
      }),
      shopifyCatalogSnapshot: model("shopifyCatalogSnapshot", {
        count: 7,
        aggregate: {
          _min: { snapshotAt: new Date(NOW.getTime() - 86_400_000) },
        },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
  };
}

function collect(options: FakeDbOptions = {}) {
  const { db, calls, concurrency } = fakeDb(options);
  return {
    calls,
    concurrency,
    counters: collectOperationalCounters({
      db,
      now: () => NOW,
      timeoutMs: 20,
    }),
  };
}

describe("operational counters (to-do.md section 5)", () => {
  it("gathers all four sections", async () => {
    const counters = await collect().counters;

    expect(counters.syncJobs).toMatchObject({
      pending: 5,
      deadLetter: 5,
      oldestPendingAgeMs: 90_000,
    });
    expect(counters.reconciliation).toEqual({
      shopsWithDrift: 4,
      totalDrift: 41,
      shopsWithError: 4,
      oldestScheduleLagMs: 300_000,
    });
    expect(counters.leases).toEqual({
      webhookInboxExpired: 3,
      syncJobExpired: 5,
      staleSyncLocks: 2,
    });
    expect(counters.snapshots).toEqual({
      shops: 7,
      oldestSnapshotAgeMs: 86_400_000,
    });
  });

  // The pool this runs against is num_cpus*2+1 on a 2-vCPU box and is shared
  // with the app, the inbox drain and the inventory sync. Fanning the fourteen
  // counts out in one tick would take most of it every 30 seconds and on every
  // trusted /readyz — and because the deadline abandons a slow query without
  // cancelling the statement, a slow database would stack abandoned batches on
  // top of each other. Serial issuance bounds one pass at a single connection.
  it("issues its reads one at a time", async () => {
    const { concurrency, counters } = collect();
    await counters;

    expect(concurrency.peak).toBe(1);
    expect(concurrency.inFlight).toBe(0);
  });

  // The gauge and the code that steals the lock have to mean the same thing by
  // "stale", or L9 pages for locks the app was about to reclaim by itself.
  it("ages stale sync locks by the same threshold the reconcile path steals at", async () => {
    const { calls, counters } = collect();
    await counters;

    expect(calls["syncLock.count"]).toEqual([
      {
        where: {
          lockedAt: { lt: new Date(NOW.getTime() - STALE_SYNC_LOCK_MS) },
          shop: { in: [CONNECTED_SHOP] },
        },
      },
    ]);
  });

  // A lock row for a shop with no Square connection has no path back to zero:
  // the only reclaim is the steal inside acquireSyncLock, which that shop will
  // never reach. Counting it would leave L9 latched above zero forever with
  // nothing an operator could do about it.
  it("ignores a stale lock belonging to a shop that is no longer connected", async () => {
    const { calls, counters } = collect({ connectedShops: [] });

    expect((await counters).leases).toMatchObject({ staleSyncLocks: 0 });
    // And it does not even ask: with no connected shops there is nothing to
    // count.
    expect(calls["syncLock.count"]).toBeUndefined();
  });

  it("counts leases that have already expired, not leases that exist", async () => {
    const { calls, counters } = collect();
    await counters;

    expect(calls["webhookInbox.count"]).toEqual([
      { where: { status: "PROCESSING", leaseExpiresAt: { lt: NOW } } },
    ]);
    expect(calls["syncJob.count"]).toContainEqual({
      where: { status: "PROCESSING", leaseExpiresAt: { lt: NOW } },
    });
  });

  // A section that cannot be read is a hole in the report, never an exception:
  // both callers (a readiness probe and the worker's metrics loop) are places
  // where throwing would do real damage over a reporting-only number.
  it("nulls only the section that failed", async () => {
    const counters = await collect({ broken: ["reconciliationSchedule"] })
      .counters;

    expect(counters.reconciliation).toBeNull();
    expect(counters.syncJobs).not.toBeNull();
    expect(counters.leases).not.toBeNull();
    expect(counters.snapshots).not.toBeNull();
  });

  it("gives up on a section that never answers instead of hanging", async () => {
    const counters = await collect({ hangs: ["shopifyCatalogSnapshot"] })
      .counters;

    expect(counters.snapshots).toBeNull();
    expect(counters.leases).not.toBeNull();
  });

  // One deadline for the whole serial run, not one per section: with the four
  // sections running in sequence, a per-section budget would let a pass take
  // four times the number the callers bound it by. Once it expires the
  // remaining sections are skipped outright rather than raced — issuing their
  // queries is the load the deadline exists to shed.
  it("spends one deadline across every section, not one each", async () => {
    const { calls, counters } = collect({ hangs: ["webhookInbox"] });
    const resolved = await counters;

    expect(resolved.syncJobs).not.toBeNull();
    expect(resolved.reconciliation).not.toBeNull();
    expect(resolved.leases).toBeNull();
    expect(resolved.snapshots).toBeNull();
    expect(calls["shopifyCatalogSnapshot.count"]).toBeUndefined();
  });

  it("clamps a schedule that is not yet due to zero lag", async () => {
    const { db } = fakeDb();
    db.reconciliationSchedule.aggregate = vi.fn(async (args: unknown) => {
      const a = args as { _sum?: unknown };
      if (a._sum) return { _sum: { lastDriftCount: null } };
      return { _min: { runAfter: new Date(NOW.getTime() + 600_000) } };
    });

    const counters = await collectOperationalCounters({
      db,
      now: () => NOW,
      timeoutMs: 20,
    });

    // A future runAfter is "not due yet", not "late by a negative amount".
    expect(counters.reconciliation).toMatchObject({
      oldestScheduleLagMs: 0,
      totalDrift: 0,
    });
  });
});

describe("the flat journald projection", () => {
  const full: OperationalCounters = {
    syncJobs: {
      pending: 1,
      processing: 2,
      retryable: 3,
      deadLetter: 4,
      oldestPendingAgeMs: 5,
    },
    reconciliation: {
      shopsWithDrift: 6,
      totalDrift: 7,
      shopsWithError: 8,
      oldestScheduleLagMs: 9,
    },
    leases: { webhookInboxExpired: 10, syncJobExpired: 11, staleSyncLocks: 12 },
    snapshots: { shops: 13, oldestSnapshotAgeMs: 14 },
  };

  it("names every field the alerts in docs/monitoring.md select on", () => {
    expect(flattenOperationalCounters(full)).toEqual({
      syncJobPending: 1,
      syncJobProcessing: 2,
      syncJobRetryable: 3,
      syncJobDeadLetter: 4,
      syncJobOldestPendingAgeMs: 5,
      reconcileShopsWithDrift: 6,
      reconcileTotalDrift: 7,
      reconcileShopsWithError: 8,
      reconcileOldestScheduleLagMs: 9,
      leaseExpiredWebhookInbox: 10,
      leaseExpiredSyncJob: 11,
      staleSyncLocks: 12,
      snapshotShops: 13,
      oldestSnapshotAgeMs: 14,
    });
  });

  // The sync-job fields are deliberately prefixed: the webhook worker's own
  // metrics line already carries `pending`, `deadLetter` and
  // `oldestPendingAgeMs` meaning the inbox, and an alert that matched the wrong
  // one of the two would be worse than no alert.
  it("shares no field name with the webhook inbox metrics line", () => {
    const inboxFields = [
      "queueDepth",
      "pending",
      "retryableDue",
      "retryableScheduled",
      "processing",
      "deadLetter",
      "oldestPendingAgeMs",
    ];
    const keys = Object.keys(flattenOperationalCounters(full));

    expect(keys.filter((key) => inboxFields.includes(key))).toEqual([]);
  });

  it("emits an explicit null for a section that could not be read", () => {
    const line = flattenOperationalCounters({
      ...full,
      leases: null,
    });

    // Null rather than absent: an alert query on a missing field silently
    // matches nothing, which reads exactly like "everything is fine".
    expect(line.leaseExpiredWebhookInbox).toBeNull();
    expect(line.staleSyncLocks).toBeNull();
    expect(line.syncJobPending).toBe(1);
  });
});
