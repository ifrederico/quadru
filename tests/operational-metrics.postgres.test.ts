import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import { collectOperationalCounters } from "../app/.server/operational-metrics";
import { STALE_SYNC_LOCK_MS } from "../app/.server/sync-lock-staleness";

// Real-PostgreSQL suite for the section-5 operational counters.
//
// WHY EXPLAIN AND NOT JUST CORRECTNESS. Every counter here is an aggregate the
// worker runs every 30 seconds forever and /readyz runs on the deploy's poll.
// A count that is correct but seq-scans a table which grows without bound is a
// slow leak: it costs nothing on the day it ships and pages at 3am a year
// later, on the busiest table in the schema, from the monitoring code that was
// supposed to be the cheap part. So the suite loads each table to a size a
// production queue actually reaches, ANALYZEs, and asserts on the PLAN.
//
// The bar is deliberately NOT "everything must use an index". A sequential
// scan over a table that is small BY INVARIANT — SyncLock and
// ReconciliationSchedule hold at most one row per installed shop, and
// ShopifyCatalogSnapshot exactly one — is the correct plan, and an index there
// would be write cost bought for nothing. What must never be tolerated is an
// unbounded scan: WebhookInbox and SyncJob keep one row per delivery and per
// enqueued job, retained for RETENTION_WINDOW_DAYS, so their size is set by
// traffic and not by the shop count.
//
// Env-gated exactly like the other *.postgres.test.ts suites — a no-op unless
// OPERATIONAL_METRICS_POSTGRES_TESTS=1 and DATABASE_URL points at a THROWAWAY
// Postgres with the migrations applied. It seeds tens of thousands of rows and
// counts globally, so it must never run against a database anyone cares about.
// Run locally via:
//   OPERATIONAL_METRICS_POSTGRES_TESTS=1 DATABASE_URL=... \
//     npx vitest run tests/operational-metrics.postgres.test.ts
const RUN_POSTGRES_TESTS =
  process.env.OPERATIONAL_METRICS_POSTGRES_TESTS === "1";

const control = new PrismaClient();

const NOW = new Date("2026-07-24T12:00:00.000Z");

/** Queue sizes a real installed base reaches: a month of webhook deliveries and
 *  enqueued jobs at a few thousand a week, against a few hundred shops. */
const INBOX_ROWS = 20_000;
const SYNC_JOB_ROWS = 20_000;
const SHOPS = 300;
/** How many of the queue rows are leased and overdue — the rows the gauge is
 *  actually counting. Small on purpose: a few stuck leases in a large table is
 *  precisely the case where a seq scan is the expensive wrong answer. */
const EXPIRED_LEASES = 25;

interface PlanRow {
  "QUERY PLAN": string;
}

async function plan(sql: string, params: unknown[] = []): Promise<string> {
  const rows = await control.$queryRawUnsafe<PlanRow[]>(
    `EXPLAIN ${sql}`,
    ...params,
  );
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

/** The estimated row count the planner expects to READ off the table. Used for
 *  the small-by-invariant tables, where the claim being made is about SIZE, not
 *  about access method.
 *
 *  It reads the SCAN nodes specifically, and not the first `rows=` in the plan.
 *  The first one belongs to the Aggregate at the top, which is `rows=1` for
 *  every `count(*)` ever planned — a bound checked against that number is
 *  vacuous and passes at any table size, which is exactly the leak this suite
 *  exists to catch. The largest scan estimate is the one that matters: it is
 *  how many rows the plan actually walks. */
function estimatedRows(planText: string): number {
  const scans = planText
    .split("\n")
    .filter((line) => /Scan on/.test(line))
    .map((line) => {
      const match = line.match(/rows=(\d+)/);
      return match ? Number(match[1]) : Number.NaN;
    });
  if (scans.length === 0 || scans.some(Number.isNaN)) return Number.NaN;
  return Math.max(...scans);
}

async function seed(): Promise<void> {
  await control.$transaction([
    control.webhookInbox.deleteMany({}),
    control.syncJob.deleteMany({}),
    control.syncLock.deleteMany({}),
    control.reconciliationSchedule.deleteMany({}),
    control.shopifyCatalogSnapshot.deleteMany({}),
    control.squareConnection.deleteMany({}),
  ]);

  const shopOf = (index: number) => `s${index % SHOPS}.myshopify.com`;

  // The stale-lock gauge only counts shops that still have a connection, so the
  // installed base has to exist here or the number it reads is zero for the
  // wrong reason.
  await control.squareConnection.createMany({
    data: Array.from({ length: SHOPS }, (_row, index) => ({
      shop: `s${index}.myshopify.com`,
      merchantId: `M${index}`,
      accessToken: "encrypted",
      refreshToken: "encrypted",
      expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
      scopes: "ITEMS_READ",
    })),
  });

  await control.webhookInbox.createMany({
    data: Array.from({ length: INBOX_ROWS }, (_row, index) => ({
      provider: "SHOPIFY",
      deliveryId: `inbox-${index}`,
      shopOrMerchantId: shopOf(index),
      topic: "inventory_levels/update",
      payload: "{}",
      // The overwhelming majority are finished work still inside the retention
      // window — that is what a real queue table looks like between incidents.
      status:
        index < EXPIRED_LEASES
          ? ("PROCESSING" as const)
          : index % 97 === 0
            ? ("PENDING" as const)
            : ("COMPLETED" as const),
      leaseExpiresAt:
        index < EXPIRED_LEASES ? new Date(NOW.getTime() - 60_000) : null,
      createdAt: new Date(NOW.getTime() - index * 60_000),
    })),
  });

  await control.syncJob.createMany({
    data: Array.from({ length: SYNC_JOB_ROWS }, (_row, index) => {
      // A few per cent are waiting or backing off; the rest is finished work
      // still inside the retention window. The RETRYABLE slice exists so the
      // oldest-pending plan below has real rows on BOTH sides of its OR — with
      // an empty branch the planner would be answering an easier question than
      // production asks it.
      const status =
        index < EXPIRED_LEASES
          ? ("PROCESSING" as const)
          : index % 97 === 0
            ? ("PENDING" as const)
            : index % 89 === 0
              ? ("RETRYABLE" as const)
              : ("COMPLETED" as const);
      return {
        type: "RECONCILE_INVENTORY" as const,
        shop: shopOf(index),
        idempotencyKey: `job-${index}`,
        status,
        leaseExpiresAt:
          index < EXPIRED_LEASES ? new Date(NOW.getTime() - 60_000) : null,
        // Due now for half the retryable rows, still backing off for the other
        // half, so the nextAttemptAt predicate is doing work rather than being
        // trivially true.
        nextAttemptAt:
          status === "RETRYABLE"
            ? new Date(NOW.getTime() + (index % 2 === 0 ? -60_000 : 60_000))
            : null,
        createdAt: new Date(NOW.getTime() - index * 60_000),
      };
    }),
  });

  await control.reconciliationSchedule.createMany({
    data: Array.from({ length: SHOPS }, (_row, index) => ({
      shop: `s${index}.myshopify.com`,
      runAfter: new Date(NOW.getTime() + (index - 10) * 60_000),
      lastDriftCount: index % 50 === 0 ? 3 : 0,
      lastError: index % 100 === 0 ? "boom" : null,
    })),
  });

  await control.syncLock.createMany({
    data: Array.from({ length: 12 }, (_row, index) => ({
      shop: `s${index}.myshopify.com`,
      syncLogId: `run-${index}`,
      lockedAt: new Date(
        NOW.getTime() - (index < 3 ? STALE_SYNC_LOCK_MS + 60_000 : 1_000),
      ),
    })),
  });

  await control.shopifyCatalogSnapshot.createMany({
    data: Array.from({ length: SHOPS }, (_row, index) => ({
      shop: `s${index}.myshopify.com`,
      variants: [],
      snapshotAt: new Date(NOW.getTime() - index * 3_600_000),
    })),
  });

  // Without this the planner is working from empty-table defaults and every
  // plan below would be a measurement of nothing.
  await control.$executeRawUnsafe(
    'ANALYZE "WebhookInbox", "SyncJob", "SyncLock", "ReconciliationSchedule", "ShopifyCatalogSnapshot", "SquareConnection"',
  );
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "operational counters (PostgreSQL plans and values)",
  () => {
    beforeAll(seed, 120_000);

    afterAll(async () => {
      await control.$transaction([
        control.webhookInbox.deleteMany({}),
        control.syncJob.deleteMany({}),
        control.syncLock.deleteMany({}),
        control.reconciliationSchedule.deleteMany({}),
        control.shopifyCatalogSnapshot.deleteMany({}),
        control.squareConnection.deleteMany({}),
      ]);
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("reads the same numbers that were seeded", async () => {
      const counters = await collectOperationalCounters({
        db: control,
        now: () => NOW,
        // Generous: this suite is measuring plans on a cold local database, not
        // asserting the production budget.
        timeoutMs: 30_000,
      });

      expect(counters.syncJobs).toMatchObject({
        processing: EXPIRED_LEASES,
        deadLetter: 0,
      });
      expect(counters.reconciliation).toMatchObject({
        shopsWithDrift: 6,
        totalDrift: 18,
        shopsWithError: 3,
      });
      expect(counters.leases).toEqual({
        webhookInboxExpired: EXPIRED_LEASES,
        syncJobExpired: EXPIRED_LEASES,
        staleSyncLocks: 3,
      });
      expect(counters.snapshots).toMatchObject({ shops: SHOPS });
    });

    // An orphaned lock — a shop that uninstalled or disconnected while holding
    // one — has no path back to zero: the only reclaim is the steal inside
    // acquireSyncLock, which that shop never reaches again. Counting it would
    // latch L9 above zero forever.
    it("does not count a stale lock for a shop with no Square connection", async () => {
      const orphan = "orphan.myshopify.com";
      await control.syncLock.create({
        data: {
          shop: orphan,
          syncLogId: "run-orphan",
          lockedAt: new Date(NOW.getTime() - STALE_SYNC_LOCK_MS - 60_000),
        },
      });

      try {
        const counters = await collectOperationalCounters({
          db: control,
          now: () => NOW,
          timeoutMs: 30_000,
        });

        expect(counters.leases).toMatchObject({ staleSyncLocks: 3 });
      } finally {
        await control.syncLock.deleteMany({ where: { shop: orphan } });
      }
    });

    // The two tables whose size is set by TRAFFIC. These are the only places an
    // index is worth its write cost, and both already have one — the leading
    // `status` column of @@index([status, nextAttemptAt]) is what the planner
    // uses, with leaseExpiresAt applied as a filter over the handful of rows it
    // returns.
    it("serves the expired-lease gauges from an index, not a table scan", async () => {
      const inbox = await plan(
        `SELECT count(*) FROM "WebhookInbox" WHERE "status" = 'PROCESSING' AND "leaseExpiresAt" < $1`,
        [NOW],
      );
      const jobs = await plan(
        `SELECT count(*) FROM "SyncJob" WHERE "status" = 'PROCESSING' AND "leaseExpiresAt" < $1`,
        [NOW],
      );

      expect(inbox).not.toMatch(/Seq Scan on "?WebhookInbox"?/);
      expect(jobs).not.toMatch(/Seq Scan on "?SyncJob"?/);
    });

    // The sync-job queue-depth counts, which are the same helper /readyz has
    // always used — asserted here because the monitoring item is what puts
    // them on a
    // 30-second loop, and a plan that was acceptable once per deploy is not
    // automatically acceptable 2,880 times a day.
    it("serves the sync-job queue depths from an index", async () => {
      for (const status of ["PENDING", "RETRYABLE", "DEAD_LETTER"]) {
        const text = await plan(
          `SELECT count(*) FROM "SyncJob" WHERE "status" = '${status}'`,
        );
        expect(text).not.toMatch(/Seq Scan on "?SyncJob"?/);
      }
    });

    // The most expensive read on the counters path, and the one an index does
    // not obviously cover: oldestPendingAgeMs orders the WHOLE queue by
    // createdAt and takes one row, over a predicate that spans two statuses.
    // The @@index([status, nextAttemptAt]) leading column serves both sides of
    // the OR, and the sort that follows runs over the few hundred waiting rows
    // rather than the twenty thousand in the table — which is the whole claim:
    // this must not degrade into "read the queue, sort the queue" as the queue
    // fills with COMPLETED history.
    it("takes the oldest pending sync job off an index, sorting only the waiting rows", async () => {
      const text = await plan(
        `SELECT "createdAt" FROM "SyncJob"
         WHERE "status" = 'PENDING'
            OR ("status" = 'RETRYABLE' AND "nextAttemptAt" <= $1)
         ORDER BY "createdAt" ASC
         LIMIT 1`,
        [NOW],
      );

      expect(text).not.toMatch(/Seq Scan on "?SyncJob"?/);
      // Bounded by what the predicate selects, not by the table: the plan is a
      // BitmapOr of two index scans on SyncJob_status_nextAttemptAt_idx feeding
      // a sort the planner sizes at ~207 rows. Generous against that, and still
      // an order of magnitude under SYNC_JOB_ROWS.
      expect(estimatedRows(text)).toBeLessThanOrEqual(2_000);
    });

    // The three tables that hold one row per SHOP. A scan is the right plan
    // here and no index is added: the planner's own estimate is the evidence
    // that the scan is bounded by the installed base, which is the thing that
    // would have to change before this becomes a problem.
    it("scans only the tables that are small by invariant", async () => {
      const locks = await plan(
        `SELECT count(*) FROM "SyncLock" WHERE "lockedAt" < $1 AND "shop" = ANY($2)`,
        [
          new Date(NOW.getTime() - STALE_SYNC_LOCK_MS),
          Array.from(
            { length: SHOPS },
            (_row, index) => `s${index}.myshopify.com`,
          ),
        ],
      );
      const connections = await plan(`SELECT "shop" FROM "SquareConnection"`);
      const drift = await plan(
        `SELECT count(*) FROM "ReconciliationSchedule" WHERE "lastDriftCount" > 0`,
      );
      const driftSum = await plan(
        `SELECT sum("lastDriftCount") FROM "ReconciliationSchedule"`,
      );
      const snapshots = await plan(
        `SELECT count(*), min("snapshotAt") FROM "ShopifyCatalogSnapshot"`,
      );

      // One row per shop holding a lock, one per installed shop for the other
      // four — including the connected-shop lookup the stale-lock gauge now
      // makes first. Every estimate stays inside the installed base.
      for (const text of [locks, connections, drift, driftSum, snapshots]) {
        expect(estimatedRows(text)).toBeLessThanOrEqual(SHOPS);
      }
    });

    it("takes the oldest reconciliation schedule off its existing index", async () => {
      // @@index([runAfter]) exists for the drain's own due-row query; the lag
      // gauge rides it for free.
      const text = await plan(
        `SELECT min("runAfter") FROM "ReconciliationSchedule"`,
      );
      expect(text).toMatch(/Index/);
    });
  },
);
