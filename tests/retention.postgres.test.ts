import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  RETENTION_SOURCES,
  pruneSource,
  sweepRetention,
  type RetentionSource,
} from "../app/.server/retention";

// Real-PostgreSQL suite for retention (to-do.md P3-13.1). The mock-based
// retention.test.ts asserts call SHAPES (one $transaction, an `increment`
// upsert, the compound where-key), but a mock cannot prove the load-bearing
// database behaviour those shapes are supposed to buy: that the rollup upsert
// and the detail delete actually commit-or-rollback together, that the
// shop_day_source compound key upserts (create-then-increment) rather than
// erroring or overwriting, and that re-running the sweep never double-counts.
// This suite exercises those three claims against real Postgres.
//
// Env-gated exactly like the other *.postgres.test.ts suites: a no-op unless
// RETENTION_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway Postgres
// with the migrations applied. Run locally via:
//   RETENTION_POSTGRES_TESTS=1 DATABASE_URL=... \
//     npx vitest run tests/retention.postgres.test.ts
const RUN_POSTGRES_TESTS = process.env.RETENTION_POSTGRES_TESTS === "1";
const SHOP_PREFIX = "retention-postgres-test-";
const control = new PrismaClient();

// A fixed "now" well after the seeded rows, so the 30-day cutoff makes every
// seeded SyncEvent a prune candidate.
const NOW = new Date("2026-06-01T00:00:00.000Z");
// Two UTC days, both older than the cutoff (NOW - 30d = 2026-05-02).
const DAY1 = "2026-01-01";
const DAY2 = "2026-01-02";

function at(day: string, hour: number): Date {
  return new Date(`${day}T${String(hour).padStart(2, "0")}:00:00.000Z`);
}

async function seedEvent(
  shop: string,
  createdAt: Date,
  status: "SUCCESS" | "ERROR" | "CONFLICT",
): Promise<void> {
  await control.syncEvent.create({
    data: { shop, direction: "RECONCILE", status, createdAt },
  });
}

function syncEventSource() {
  const config = RETENTION_SOURCES.find((s) => s.source === "SYNC_EVENT");
  if (!config) throw new Error("SYNC_EVENT source missing");
  return config;
}

async function deleteTestRows(): Promise<void> {
  await control.syncEvent.deleteMany({ where: { shop: { startsWith: SHOP_PREFIX } } });
  await control.syncRetentionDay.deleteMany({
    where: { shop: { startsWith: SHOP_PREFIX } },
  });
}

async function rollupFor(shop: string, day: string, source: RetentionSource) {
  return control.syncRetentionDay.findUnique({
    where: { shop_day_source: { shop, day, source } },
  });
}

describe.runIf(RUN_POSTGRES_TESTS)("Retention sweep (PostgreSQL)", () => {
  beforeEach(deleteTestRows);

  afterAll(async () => {
    await deleteTestRows();
    await Promise.all([prisma.$disconnect(), control.$disconnect()]);
  });

  // The core claim the mock cannot prove: the shop_day_source compound key
  // upserts per (shop, day) bucket, a second sweep with fresh rows in the SAME
  // bucket INCREMENTS (never overwrites), and re-running with no new detail
  // never double-counts. Also proves the detail is actually deleted.
  it("upserts per compound key, increments across sweeps, and never double-counts", async () => {
    const s1 = `${SHOP_PREFIX}s1.example`;
    const s2 = `${SHOP_PREFIX}s2.example`;

    // s1/DAY1: 2 success + 1 error; s1/DAY2: 1 success; s2/DAY1: 1 success.
    await seedEvent(s1, at(DAY1, 1), "SUCCESS");
    await seedEvent(s1, at(DAY1, 2), "SUCCESS");
    await seedEvent(s1, at(DAY1, 3), "ERROR");
    await seedEvent(s1, at(DAY2, 1), "SUCCESS");
    await seedEvent(s2, at(DAY1, 1), "SUCCESS");

    const first = await sweepRetention({
      db: prisma,
      now: () => NOW,
      sources: [syncEventSource()],
      log: () => {},
    });
    expect(first).toMatchObject({ rolledUp: 5, deleted: 5 });

    // Every seeded detail row is gone.
    expect(
      await control.syncEvent.count({ where: { shop: { startsWith: SHOP_PREFIX } } }),
    ).toBe(0);

    // Three distinct compound-key buckets, each with the right counts.
    const s1d1 = await rollupFor(s1, DAY1, "SYNC_EVENT");
    expect(s1d1).toMatchObject({ totalCount: 3, successCount: 2, errorCount: 1, otherCount: 0 });
    expect(await rollupFor(s1, DAY2, "SYNC_EVENT")).toMatchObject({
      totalCount: 1,
      successCount: 1,
    });
    expect(await rollupFor(s2, DAY1, "SYNC_EVENT")).toMatchObject({
      totalCount: 1,
      successCount: 1,
    });

    // Re-run with NO new detail: idempotent, nothing changes.
    const rerun = await sweepRetention({
      db: prisma,
      now: () => NOW,
      sources: [syncEventSource()],
      log: () => {},
    });
    expect(rerun).toMatchObject({ rolledUp: 0, deleted: 0 });
    expect(await rollupFor(s1, DAY1, "SYNC_EVENT")).toMatchObject({ totalCount: 3 });

    // A LATER sweep with 2 more rows in the SAME (s1, DAY1) bucket must
    // INCREMENT the existing aggregate (update path), not overwrite it.
    await seedEvent(s1, at(DAY1, 4), "SUCCESS");
    await seedEvent(s1, at(DAY1, 5), "SUCCESS");
    const second = await sweepRetention({
      db: prisma,
      now: () => NOW,
      sources: [syncEventSource()],
      log: () => {},
    });
    expect(second).toMatchObject({ rolledUp: 2, deleted: 2 });
    expect(await rollupFor(s1, DAY1, "SYNC_EVENT")).toMatchObject({
      totalCount: 5,
      successCount: 4,
      errorCount: 1,
    });
  }, 20_000);

  // Atomicity: the rollup upsert and the detail delete share ONE
  // $transaction, so if the delete fails the rollup must roll back with it —
  // otherwise a crash between them would drop detail while double-counting or
  // (here) inflate the aggregate for rows still present. We poison the delete
  // and assert BOTH the aggregate and the detail are exactly as before.
  it("rolls the aggregate back when the detail delete in the same transaction fails", async () => {
    const shop = `${SHOP_PREFIX}atomic.example`;
    await seedEvent(shop, at(DAY1, 1), "SUCCESS");
    await seedEvent(shop, at(DAY1, 2), "ERROR");

    const base = syncEventSource();
    const poisoned = {
      ...base,
      // Keep the real, valid delete, then append an op that errors at execution
      // (integer division by zero) so the transaction aborts AFTER the rollup
      // upsert and the valid delete have been enqueued.
      deleteOps: (db: Parameters<typeof base.deleteOps>[0], ids: string[]) => [
        ...base.deleteOps(db, ids),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (db as any).$executeRawUnsafe("SELECT 1 / 0"),
      ],
    };

    await expect(
      pruneSource(prisma, poisoned, NOW, 1_000, 100),
    ).rejects.toThrow();

    // The rollup was rolled back with the failed delete: no aggregate row.
    expect(await rollupFor(shop, DAY1, "SYNC_EVENT")).toBeNull();
    // And the detail is untouched — both rows still present.
    expect(await control.syncEvent.count({ where: { shop } })).toBe(2);
  }, 20_000);
});
