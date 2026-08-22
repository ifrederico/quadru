import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";

import {
  CATALOG_REBUILD_FAILURE_COOLDOWN_MS,
  CATALOG_REBUILD_JOB,
  enqueueCatalogRebuild,
} from "../app/.server/catalog-rebuild";
import {
  RECONCILE_INVENTORY_JOB,
  enqueueReconcileJob,
} from "../app/.server/reconcile-job";

const RUN = process.env.SYNC_JOB_ADMISSION_POSTGRES_TESTS === "1";
const PREFIX = "p2-sync-job-admission-";

const control = new PrismaClient();
const clientA = new PrismaClient();
const clientB = new PrismaClient();

async function waitForBlockedAdvisoryLocks(expected: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const rows = await control.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*)::bigint AS count
      FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
    `;
    if (Number(rows[0]?.count ?? 0) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${expected} advisory-lock waiters`);
}

async function holdAdmissionGate(
  type: string,
  shop: string,
): Promise<{ acquired: Promise<void>; release: () => void; done: Promise<void> }> {
  let signalAcquired!: () => void;
  let signalRelease!: () => void;
  const acquired = new Promise<void>((resolve) => {
    signalAcquired = resolve;
  });
  const released = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  const done = control.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT 1
      FROM pg_advisory_xact_lock(
        hashtextextended(${`sync-job-admission:${type}:${shop}`}, 0)
      )
    `;
    signalAcquired();
    await released;
  });
  return { acquired, release: signalRelease, done };
}

async function cleanup(): Promise<void> {
  await control.syncJob.deleteMany({ where: { shop: { startsWith: PREFIX } } });
}

describe.runIf(RUN)("exclusive sync-job admission (PostgreSQL)", () => {
  afterAll(async () => {
    await cleanup();
    await Promise.all([
      control.$disconnect(),
      clientA.$disconnect(),
      clientB.$disconnect(),
    ]);
  });

  it("admits one catalog rebuild when two cold requests reach admission together", async () => {
    const shop = `${PREFIX}catalog.myshopify.com`;
    await cleanup();
    const gate = await holdAdmissionGate(CATALOG_REBUILD_JOB, shop);
    await gate.acquired;

    const first = enqueueCatalogRebuild(
      shop,
      () => new Date("2026-07-24T00:00:00.000Z"),
      clientA,
    );
    const second = enqueueCatalogRebuild(
      shop,
      () => new Date("2026-07-24T00:00:00.001Z"),
      clientB,
    );
    try {
      await waitForBlockedAdvisoryLocks(2);
    } finally {
      gate.release();
      await gate.done;
    }

    const results = await Promise.all([first, second]);
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(results.filter((result) => !result.isDuplicate)).toHaveLength(1);
    expect(
      await control.syncJob.count({
        where: { shop, type: CATALOG_REBUILD_JOB },
      }),
    ).toBe(1);
  });

  it("refuses a rebuild while the last one's dead letter is still cooling down, and admits it afterwards", async () => {
    // Against a real database, because the thing under test is the QUERY: the
    // mock cannot prove that (shop, type, DEAD_LETTER) actually selects the row,
    // nor that a COMPLETED row is invisible to it.
    const shop = `${PREFIX}cooldown.myshopify.com`;
    await cleanup();

    // A rebuild that succeeded long ago must NOT hold the gate: a healthy shop
    // keeps refreshing on its normal TTL.
    await control.syncJob.create({
      data: {
        type: CATALOG_REBUILD_JOB,
        shop,
        idempotencyKey: "catalog-rebuild:completed",
        status: "COMPLETED",
        finishedAt: new Date(Date.now() - 90 * 60 * 1_000),
      },
    });
    // ...and one that dead-lettered five minutes ago, which must.
    await control.syncJob.create({
      data: {
        type: CATALOG_REBUILD_JOB,
        shop,
        idempotencyKey: "catalog-rebuild:dead",
        status: "DEAD_LETTER",
        attempts: 5,
        finishedAt: new Date(Date.now() - 5 * 60 * 1_000),
      },
    });

    const deferred = await enqueueCatalogRebuild(shop, () => new Date(), control);
    expect(deferred.deferredByRecentFailure).toBe(true);
    expect(
      await control.syncJob.count({
        where: { shop, type: CATALOG_REBUILD_JOB },
      }),
    ).toBe(2);

    // Once the cooldown has elapsed the shop heals on its own, with no operator.
    const later = new Date(Date.now() + CATALOG_REBUILD_FAILURE_COOLDOWN_MS + 60_000);
    const admitted = await enqueueCatalogRebuild(shop, () => later, control);
    expect(admitted.deferredByRecentFailure).toBe(false);
    expect(admitted.isDuplicate).toBe(false);
    expect(
      await control.syncJob.count({
        where: { shop, type: CATALOG_REBUILD_JOB },
      }),
    ).toBe(3);
  });

  it("admits one reviewed baseline and identifies the competing review", async () => {
    const shop = `${PREFIX}reconcile.myshopify.com`;
    await cleanup();
    const gate = await holdAdmissionGate(RECONCILE_INVENTORY_JOB, shop);
    await gate.acquired;

    const input = {
      shop,
      authority: "SHOPIFY" as const,
      squareLocationId: "square-location",
      shopifyLocationGid: "gid://shopify/Location/1",
      squareConnectionGeneration: new Date("2026-07-01T00:00:00.000Z"),
      catalogSnapshotAt: new Date("2026-07-20T00:00:00.000Z"),
    };
    const first = enqueueReconcileJob(
      { ...input, reviewToken: "review-a" },
      clientA,
    );
    const second = enqueueReconcileJob(
      { ...input, reviewToken: "review-b" },
      clientB,
    );
    try {
      await waitForBlockedAdvisoryLocks(2);
    } finally {
      gate.release();
      await gate.done;
    }

    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.blockedByActive)).toHaveLength(1);
    expect(new Set(results.map((result) => result.job.id)).size).toBe(1);
    expect(
      await control.syncJob.count({
        where: { shop, type: RECONCILE_INVENTORY_JOB },
      }),
    ).toBe(1);
  });
});
