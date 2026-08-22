// Proves the general durable job model + worker contract (to-do.md P2-8.1):
// durable enqueue with per-shop idempotency, atomic lease claim / steal (the
// restart-resume path), fencing on every progress and terminal write, retry
// backoff vs dead-lettering, resumable per-link results, the shop-scoped
// progress surface the UI polls, and — the part that keeps the consent model
// intact across the async gap — refusing to run a job whose reviewed authority,
// mapped locations, sync toggle or Square connection generation drifted after
// the merchant confirmed it.
//
// The queue's coordination primitives are the SHARED ones in durable-queue.ts
// (generalized out of the P1-2.3 webhook-inbox worker); this suite pins the
// job-queue behaviour built on them, while tests/webhook-inbox-worker.test.ts
// keeps pinning the inbox behaviour they also serve.
import { describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import { Prisma } from "@prisma/client";

import prisma from "../app/db.server";
import {
  SyncJobTerminalError,
  assertReviewedContextUnchanged,
  claimSyncJob,
  collectSyncJobMetrics,
  drainDueSyncJobs,
  enqueueSyncJob,
  getSyncJobLinkResults,
  getSyncJobProgress,
  listSyncJobs,
  recordSyncJobLinkResults,
  recordSyncJobProgress,
  recordedSyncJobLinkIds,
  registerSyncJobHandler,
  runSyncJobOnce,
  unregisterSyncJobHandler,
  type LeasedSyncJob,
  type SyncJobRow,
} from "../app/.server/sync-jobs";
import { runReconcileInventoryJob } from "../app/.server/reconcile-job";

const db = prisma as unknown as PrismaMock;

const NOW = new Date("2026-07-24T12:00:00.000Z");
const SHOP = "shop-a.myshopify.com";
const OWNER = "job-worker-under-test";
const CONNECTED_AT = new Date("2026-07-01T00:00:00.000Z");
const noLog = () => {};

function baseDeps(overrides: Record<string, unknown> = {}) {
  return {
    now: () => NOW,
    ownerId: OWNER,
    log: noLog,
    // Consent re-validation has its own describe block; default it out here so
    // the lease/dispatch tests don't have to stub settings for every case.
    assertContext: async () => {},
    ...overrides,
  };
}

function jobRow(overrides: Partial<SyncJobRow> = {}): SyncJobRow {
  return {
    id: "job-1",
    type: "RECONCILE_INVENTORY",
    shop: SHOP,
    idempotencyKey: "confirm-token-1",
    reviewedAuthority: "SQUARE",
    reviewedSquareLocationId: "SQ-LOC",
    reviewedShopifyLocationGid: "gid://shopify/Location/1",
    reviewedAt: new Date("2026-07-24T11:59:00.000Z"),
    squareConnectionGeneration: CONNECTED_AT,
    catalogSnapshotAt: null,
    sourceSnapshotId: null,
    status: "PENDING",
    attempts: 0,
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    progressTotal: 0,
    progressDone: 0,
    progressCursor: null,
    progressMessage: null,
    lastError: null,
    startedAt: null,
    finishedAt: null,
    createdAt: new Date("2026-07-24T11:59:00.000Z"),
    ...overrides,
  };
}

function leased(overrides: Partial<SyncJobRow> = {}): LeasedSyncJob {
  return {
    ...jobRow({
      status: "PROCESSING",
      attempts: 1,
      leaseOwner: OWNER,
      leaseToken: "token-1",
      leaseExpiresAt: new Date(NOW.getTime() + 30_000),
      ...overrides,
    }),
    leaseOwner: OWNER,
    leaseToken: "token-1",
    leaseExpiresAt: new Date(NOW.getTime() + 30_000),
  };
}

describe("enqueueSyncJob — persist before any work begins", () => {
  it("creates the job with the reviewed context and source generation frozen", async () => {
    const result = await enqueueSyncJob({
      type: "RECONCILE_INVENTORY",
      shop: SHOP,
      idempotencyKey: "confirm-token-1",
      reviewedAuthority: "SQUARE",
      reviewedSquareLocationId: "SQ-LOC",
      reviewedShopifyLocationGid: "gid://shopify/Location/1",
      reviewedAt: NOW,
      squareConnectionGeneration: CONNECTED_AT,
      progressTotal: 42,
    });

    expect(result.isDuplicate).toBe(false);
    const data = db.syncJob.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      type: "RECONCILE_INVENTORY",
      shop: SHOP,
      idempotencyKey: "confirm-token-1",
      reviewedAuthority: "SQUARE",
      reviewedSquareLocationId: "SQ-LOC",
      reviewedShopifyLocationGid: "gid://shopify/Location/1",
      squareConnectionGeneration: CONNECTED_AT,
      progressTotal: 42,
    });
  });

  it("dedupes a re-submitted confirm onto the ORIGINAL job row", async () => {
    db.syncJob.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    db.syncJob.findUnique.mockResolvedValueOnce(jobRow({ id: "original-job" }));

    const result = await enqueueSyncJob({
      type: "RECONCILE_INVENTORY",
      shop: SHOP,
      idempotencyKey: "confirm-token-1",
    });

    expect(result.isDuplicate).toBe(true);
    expect(result.job.id).toBe("original-job");
  });

  it("propagates a real DB failure so a caller never reports queued work that was not persisted", async () => {
    db.syncJob.create.mockRejectedValueOnce(new Error("connection reset"));

    await expect(
      enqueueSyncJob({
        type: "CATALOG_REBUILD",
        shop: SHOP,
        idempotencyKey: "rebuild-1",
      }),
    ).rejects.toThrow("connection reset");
  });
});

describe("claimSyncJob — atomic claim, fencing, restart resume", () => {
  it("claims a PENDING job with a compare-and-set guarded on the state it saw", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([jobRow()]);
    db.syncJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const claimed = await claimSyncJob(baseDeps());

    expect(claimed?.id).toBe("job-1");
    expect(claimed?.leaseOwner).toBe(OWNER);
    expect(claimed?.attempts).toBe(1);
    const call = db.syncJob.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({
      id: "job-1",
      status: "PENDING",
      leaseToken: null,
    });
    expect(call.data.status).toBe("PROCESSING");
    expect(call.data.attempts).toEqual({ increment: 1 });
    // startedAt is re-stamped per attempt so the UI can show "running since".
    expect(call.data.startedAt).toEqual(NOW);
    // A fresh fencing token on every claim.
    expect(typeof call.data.leaseToken).toBe("string");
    expect(call.data.leaseToken).not.toBe("");
  });

  it("re-claims a job a crashed worker left PROCESSING, guarded on its exact expired lease", async () => {
    const stale = jobRow({
      status: "PROCESSING",
      attempts: 2,
      leaseOwner: "worker-that-died",
      leaseToken: "dead-token",
      leaseExpiresAt: new Date(NOW.getTime() - 1),
      progressDone: 17,
    });
    db.syncJob.findMany.mockResolvedValueOnce([stale]);
    db.syncJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const claimed = await claimSyncJob(baseDeps());

    expect(claimed?.attempts).toBe(3);
    // The progress the dead worker persisted survives the re-claim — that is
    // what makes the resumed run continue instead of restarting.
    expect(claimed?.progressDone).toBe(17);
    expect(db.syncJob.updateMany.mock.calls[0][0].where).toEqual({
      id: "job-1",
      status: "PROCESSING",
      leaseToken: "dead-token",
      leaseExpiresAt: { lt: NOW },
    });
  });

  it("skips a candidate whose guarded claim matched zero rows and returns null", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([jobRow()]);
    db.syncJob.updateMany.mockResolvedValueOnce({ count: 0 });

    expect(await claimSyncJob(baseDeps())).toBeNull();
  });

  it("only considers PENDING, due RETRYABLE and expired-lease PROCESSING jobs", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([]);

    await claimSyncJob(baseDeps());

    const call = db.syncJob.findMany.mock.calls[0][0];
    expect(call.where.OR).toEqual([
      { status: "PENDING" },
      { status: "RETRYABLE", nextAttemptAt: { lte: NOW } },
      { status: "PROCESSING", leaseExpiresAt: { lt: NOW } },
    ]);
    expect(call.orderBy).toEqual({ createdAt: "asc" });
  });
});

describe("progress + per-link results", () => {
  it("fences every progress write on (leaseOwner, leaseToken, PROCESSING)", async () => {
    db.syncJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const held = await recordSyncJobProgress(
      leased(),
      { done: 5, total: 10, cursor: "link-5", message: "syncing" },
      baseDeps(),
    );

    expect(held).toBe(true);
    const call = db.syncJob.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({
      id: "job-1",
      leaseOwner: OWNER,
      leaseToken: "token-1",
      status: "PROCESSING",
    });
    expect(call.data).toEqual({
      progressDone: 5,
      progressTotal: 10,
      progressCursor: "link-5",
      progressMessage: "syncing",
    });
  });

  it("reports lease loss when the fenced progress write matches zero rows", async () => {
    db.syncJob.updateMany.mockResolvedValueOnce({ count: 0 });

    expect(
      await recordSyncJobProgress(leased(), { done: 1 }, baseDeps()),
    ).toBe(false);
  });

  it("upserts per-link results on (jobId, variantLinkId) so a resumed attempt never duplicates them", async () => {
    await recordSyncJobLinkResults(
      leased({ attempts: 2 }),
      [{ variantLinkId: "link-1", outcome: "applied", fromQty: 3, toQty: 5 }],
      baseDeps(),
    );

    const call = db.syncJobLinkResult.upsert.mock.calls[0][0];
    expect(call.where).toEqual({
      jobId_variantLinkId: { jobId: "job-1", variantLinkId: "link-1" },
    });
    expect(call.create).toMatchObject({
      jobId: "job-1",
      shop: SHOP,
      variantLinkId: "link-1",
      outcome: "applied",
      fromQty: 3,
      toQty: 5,
      attempt: 2,
    });
  });

  it("reports the links an earlier attempt already recorded, scoped to the job's shop", async () => {
    db.syncJobLinkResult.findMany.mockResolvedValueOnce([
      { variantLinkId: "link-1" },
      { variantLinkId: "link-2" },
    ]);

    const done = await recordedSyncJobLinkIds(leased(), baseDeps());

    expect([...done]).toEqual(["link-1", "link-2"]);
    expect(db.syncJobLinkResult.findMany.mock.calls[0][0].where).toEqual({
      jobId: "job-1",
      shop: SHOP,
    });
  });
});

describe("runSyncJobOnce — dispatch, completion, retry, dead-letter", () => {
  function claimable(overrides: Partial<SyncJobRow> = {}) {
    db.syncJob.findMany.mockResolvedValueOnce([jobRow(overrides)]);
    db.syncJob.updateMany.mockResolvedValue({ count: 1 });
  }

  it("returns IDLE when nothing is claimable", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([]);
    expect((await runSyncJobOnce(baseDeps())).status).toBe("IDLE");
  });

  it("runs the registered handler and completes the job with finishedAt", async () => {
    claimable();
    const handler = vi.fn(async () => {});

    const step = await runSyncJobOnce(
      baseDeps({ resolveHandler: () => handler }),
    );

    expect(step.status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
    const complete = db.syncJob.updateMany.mock.calls.at(-1)[0];
    expect(complete.data.status).toBe("COMPLETED");
    expect(complete.data.finishedAt).toEqual(NOW);
    expect(complete.data.leaseToken).toBeNull();
    // Terminal write is fenced too.
    expect(complete.where).toMatchObject({
      id: "job-1",
      leaseOwner: OWNER,
      status: "PROCESSING",
    });
  });

  it("hands the handler a fenced progress reporter and the resume set", async () => {
    claimable();
    db.syncJobLinkResult.findMany.mockResolvedValueOnce([
      { variantLinkId: "link-9" },
    ]);
    let seenResume: Set<string> | null = null;
    const handler = vi.fn(async (ctx: PrismaCallArgs) => {
      seenResume = await ctx.alreadyRecordedLinkIds();
      await ctx.reportProgress({ done: 1, total: 2 });
      await ctx.recordLinkResults([
        { variantLinkId: "link-10", outcome: "applied" },
      ]);
    });

    const step = await runSyncJobOnce(
      baseDeps({ resolveHandler: () => handler }),
    );

    expect(step.status).toBe("COMPLETED");
    expect(seenResume && [...seenResume]).toEqual(["link-9"]);
    expect(db.syncJobLinkResult.upsert).toHaveBeenCalledTimes(1);
  });

  it("retries a failing handler with a jittered backoff", async () => {
    claimable();

    const step = await runSyncJobOnce(
      baseDeps({
        resolveHandler: () => async () => {
          throw new Error("Square timed out");
        },
        backoffBaseMs: 1_000,
        backoffMaxMs: 60_000,
        random: () => 0,
      }),
    );

    expect(step.status).toBe("RETRYABLE");
    const fail = db.syncJob.updateMany.mock.calls.at(-1)[0];
    expect(fail.data.status).toBe("RETRYABLE");
    expect(fail.data.lastError).toBe("Square timed out");
    // attempts === 1 → capped exponential 1000ms, equal-jitter floor of 500ms.
    expect(fail.data.nextAttemptAt).toEqual(new Date(NOW.getTime() + 500));
    // A retry must NOT stamp finishedAt — the job is not finished.
    expect(fail.data.finishedAt).toBeUndefined();
  });

  it("dead-letters a job that has exhausted its attempt budget", async () => {
    claimable({ attempts: 4, status: "RETRYABLE", nextAttemptAt: NOW });

    const step = await runSyncJobOnce(
      baseDeps({
        maxAttempts: 5,
        resolveHandler: () => async () => {
          throw new Error("still failing");
        },
      }),
    );

    expect(step.status).toBe("DEAD_LETTER");
    const fail = db.syncJob.updateMany.mock.calls.at(-1)[0];
    expect(fail.data.status).toBe("DEAD_LETTER");
    expect(fail.data.finishedAt).toEqual(NOW);
  });

  it("dead-letters a job type this build has no handler for", async () => {
    claimable();

    const step = await runSyncJobOnce(
      baseDeps({ resolveHandler: () => undefined }),
    );

    expect(step.status).toBe("DEAD_LETTER");
    expect(db.syncJob.updateMany.mock.calls.at(-1)[0].data.lastError).toContain(
      "No handler registered",
    );
  });

  it("writes nothing when the lease was stolen mid-run", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([jobRow()]);
    // Claim wins; the terminal completion is fenced out (count 0).
    db.syncJob.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const step = await runSyncJobOnce(
      baseDeps({ resolveHandler: () => async () => {} }),
    );

    expect(step.status).toBe("LOST");
    // Exactly the claim + the one refused completion: no second attempt to
    // clobber the new owner's outcome.
    expect(db.syncJob.updateMany).toHaveBeenCalledTimes(2);
  });

  it("uses the module registry when no handler resolver is injected", async () => {
    claimable();
    const handler = vi.fn(async () => {});
    registerSyncJobHandler("RECONCILE_INVENTORY", handler);
    try {
      const step = await runSyncJobOnce(baseDeps());
      expect(step.status).toBe("COMPLETED");
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      unregisterSyncJobHandler("RECONCILE_INVENTORY");
    }
  });
});

describe("consent survives the async gap", () => {
  function settings(overrides: Record<string, unknown> = {}) {
    return {
      inventorySyncEnabled: true,
      inventoryAuthority: "SQUARE",
      squareSyncLocationId: "SQ-LOC",
      shopifyLocationGid: "gid://shopify/Location/1",
      ...overrides,
    };
  }

  it("passes when the reviewed authority, locations and connection generation all still hold", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(settings());
    db.squareConnection.findUnique.mockResolvedValueOnce({
      connectedAt: CONNECTED_AT,
    });

    await expect(
      assertReviewedContextUnchanged(jobRow(), prisma as PrismaCallArgs),
    ).resolves.toBeUndefined();
  });

  it("refuses a job whose shop switched authority after confirming", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ inventoryAuthority: "SHOPIFY" }),
    );

    await expect(
      assertReviewedContextUnchanged(jobRow(), prisma as PrismaCallArgs),
    ).rejects.toThrow(SyncJobTerminalError);
  });

  it("refuses a job whose mapped Square location changed after confirming", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ squareSyncLocationId: "SQ-OTHER" }),
    );

    await expect(
      assertReviewedContextUnchanged(jobRow(), prisma as PrismaCallArgs),
    ).rejects.toThrow(/location pairing changed/);
  });

  it("ADMITS a reconcile job while inventory sync is still off (the real first-baseline state)", async () => {
    // The baseline reconcile runs BEFORE the toggle unlocks — a clean baseline
    // is what unlocks it — so gating on inventorySyncEnabled here would deadlock
    // onboarding. Authority, locations and connection generation still match, so
    // the job must be admitted even though inventorySyncEnabled is false.
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ inventorySyncEnabled: false }),
    );
    db.squareConnection.findUnique.mockResolvedValueOnce({
      connectedAt: CONNECTED_AT,
    });

    await expect(
      assertReviewedContextUnchanged(jobRow(), prisma as PrismaCallArgs),
    ).resolves.toBeUndefined();
  });

  it("refuses a job reviewed against an older Square connection generation", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(settings());
    db.squareConnection.findUnique.mockResolvedValueOnce({
      // Reconnected after the review: the reconnect already pulled newer truth.
      connectedAt: new Date(CONNECTED_AT.getTime() + 60_000),
    });

    await expect(
      assertReviewedContextUnchanged(jobRow(), prisma as PrismaCallArgs),
    ).rejects.toThrow(/reconnected after you confirmed/);
  });

  it("dead-letters the drifted job WITHOUT running the handler", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([jobRow()]);
    db.syncJob.updateMany.mockResolvedValue({ count: 1 });
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ inventoryAuthority: "SHOPIFY" }),
    );
    const handler = vi.fn(async () => {});

    const step = await runSyncJobOnce({
      now: () => NOW,
      ownerId: OWNER,
      log: noLog,
      resolveHandler: () => handler,
    });

    expect(step.status).toBe("DEAD_LETTER");
    expect(handler).not.toHaveBeenCalled();
  });

  it("drives the REAL dispatch path: a first-baseline reconcile (sync still off) is admitted and stamps the baseline", async () => {
    // Integration: exercises dispatchSyncJob → the real assertReviewedContextUnchanged
    // (no assertContext override), not just runReconcileInventoryJob in isolation.
    // This is the exact production wiring that previously dead-lettered every
    // first baseline, so it must run the handler to completion and stamp.
    db.syncJob.findMany.mockResolvedValueOnce([jobRow()]);
    db.syncJob.updateMany.mockResolvedValue({ count: 1 });
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ inventorySyncEnabled: false }),
    );
    db.squareConnection.findUnique.mockResolvedValueOnce({
      connectedAt: CONNECTED_AT,
    });

    const stamped: string[] = [];
    const handler = (ctx: PrismaCallArgs) =>
      runReconcileInventoryJob(ctx as never, {
        // This test is about dispatch and consent, not the Shopify grant, so
        // the grant is injected rather than mocked through another
        // ShopSettings read the once-mocks above don't account for.
        readGrantedScopes: async () => ["write_inventory"],
        reconcile: async () => ({ status: "completed", pushed: 0, errors: 0 }),
        // The stamp is a compare-and-set that answers with the rows it wrote;
        // 1 is "the shop is still in the regime it reviewed", which is what
        // this dispatch test is asserting the handler reaches.
        stampBaseline: async (shop: string) => {
          stamped.push(shop);
          return 1;
        },
        clearComparisonCache: () => {},
      });

    const step = await runSyncJobOnce({
      now: () => NOW,
      ownerId: OWNER,
      log: noLog,
      resolveHandler: () => handler,
    });

    expect(step.status).toBe("COMPLETED");
    expect(stamped).toEqual([SHOP]);
  });

  // Every refusal above is MERCHANT-FACING: failQueueRow copies the thrown
  // message into SyncJob.lastError, and app/routes/app.settings.tsx renders
  // lastError verbatim in the Review-and-sync modal's critical banner. Same
  // contract tests/reconcile-job.test.ts pins for the handler's own terminal
  // errors; before this block, these five throws named the job id, the shop
  // domain, and raw location ids at the merchant.
  const OPERATOR_ONLY = [
    SHOP,
    "job-1",
    "SQ-LOC",
    "SQ-OTHER",
    "gid://shopify/Location/",
    "the merchant",
  ];

  /** Runs the real consent check with a capturing log; expects a refusal. */
  async function refusal(): Promise<{
    message: string;
    logs: Record<string, unknown>[];
  }> {
    const logs: Record<string, unknown>[] = [];
    const error = await assertReviewedContextUnchanged(
      jobRow(),
      prisma as PrismaCallArgs,
      (record) => logs.push(record),
    ).catch((thrown) => thrown);
    expect(error).toBeInstanceOf(SyncJobTerminalError);
    const message = (error as SyncJobTerminalError).message;
    for (const fragment of OPERATOR_ONLY) {
      expect(message).not.toContain(fragment);
    }
    // No refusal may claim nothing was synced: it fires before THIS attempt
    // writes, but a PRIOR attempt of the same job may have partially pushed
    // before landing in RETRYABLE, and the banner speaks for the job.
    for (const claim of ["nothing was synced", "Nothing was changed"]) {
      expect(message).not.toContain(claim);
    }
    return { message, logs };
  }

  it("the authority refusal names the primary source, not the job or the shop", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ inventoryAuthority: "SHOPIFY" }),
    );

    const { message, logs } = await refusal();

    expect(message).toBe(
      "Your primary source changed after you confirmed, so this sync was stopped. Check the primary source in Settings, then review again.",
    );
    // The operator detail did not vanish, it moved.
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sync-job-reviewed-authority-drift",
        jobId: "job-1",
        shop: SHOP,
        reviewedAuthority: "SQUARE",
        liveAuthority: "SHOPIFY",
      }),
    );
  });

  it("both location refusals say what the handler's not_configured path says", async () => {
    // One drift, one voice: this is the sentence reconcile-job.ts shows when
    // the same drift is only caught at write time (they share a constant, and
    // this literal pins them both).
    const expected =
      "Your location pairing changed after you confirmed, so this sync was stopped. Check the locations in Settings, then review again.";

    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ squareSyncLocationId: "SQ-OTHER" }),
    );
    const square = await refusal();
    expect(square.message).toBe(expected);
    expect(square.logs).toContainEqual(
      expect.objectContaining({
        event: "sync-job-reviewed-location-drift",
        side: "SQUARE",
        reviewedLocation: "SQ-LOC",
        liveLocation: "SQ-OTHER",
      }),
    );

    db.shopSettings.findUnique.mockResolvedValueOnce(
      settings({ shopifyLocationGid: "gid://shopify/Location/2" }),
    );
    const shopify = await refusal();
    expect(shopify.message).toBe(expected);
    expect(shopify.logs).toContainEqual(
      expect.objectContaining({
        event: "sync-job-reviewed-location-drift",
        side: "SHOPIFY",
      }),
    );
  });

  it("the disconnected refusal tells the merchant to reconnect, in the second person", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(settings());
    db.squareConnection.findUnique.mockResolvedValueOnce(null);

    const { message, logs } = await refusal();

    expect(message).toBe(
      "Square was disconnected after you confirmed, so this sync was stopped. Reconnect Square, then review again.",
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sync-job-square-disconnected",
        jobId: "job-1",
        shop: SHOP,
      }),
    );
  });

  it("the reconnected refusal asks for a fresh review and logs both generations", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce(settings());
    db.squareConnection.findUnique.mockResolvedValueOnce({
      connectedAt: new Date(CONNECTED_AT.getTime() + 60_000),
    });

    const { message, logs } = await refusal();

    expect(message).toBe(
      "Square was reconnected after you confirmed, so this sync was stopped. Review and sync again.",
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "sync-job-connection-generation-drift",
        reviewedGeneration: CONNECTED_AT.toISOString(),
        liveGeneration: new Date(CONNECTED_AT.getTime() + 60_000).toISOString(),
      }),
    );
  });

  it("skips consent checks for a job that froze no reviewed context", async () => {
    await expect(
      assertReviewedContextUnchanged(
        jobRow({
          type: "CATALOG_REBUILD",
          reviewedAuthority: null,
          reviewedSquareLocationId: null,
          reviewedShopifyLocationGid: null,
          squareConnectionGeneration: null,
        }),
        prisma as PrismaCallArgs,
      ),
    ).resolves.toBeUndefined();
    expect(db.shopSettings.findUnique).not.toHaveBeenCalled();
  });
});

describe("drainDueSyncJobs — fair per-shop lanes", () => {
  function fairClaimQueue(jobs: LeasedSyncJob[]) {
    return async (excludedShops: ReadonlySet<string>) => {
      const index = jobs.findIndex((job) => !excludedShops.has(job.shop));
      if (index < 0) return null;
      return jobs.splice(index, 1)[0] ?? null;
    };
  }

  it("lets another shop finish while the oldest shop is still slow", async () => {
    const jobs = [
      leased({ id: "slow-a", shop: "a.myshopify.com" }),
      leased({ id: "ready-b", shop: "b.myshopify.com" }),
    ];
    let releaseA!: () => void;
    const aGate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markBFinished!: () => void;
    const bFinished = new Promise<void>((resolve) => {
      markBFinished = resolve;
    });
    const started: string[] = [];

    const draining = drainDueSyncJobs(
      baseDeps({
        maxPerPass: 2,
        maxConcurrency: 2,
        claim: fairClaimQueue(jobs),
        runClaimed: async (job: LeasedSyncJob) => {
          started.push(job.id);
          if (job.id === "slow-a") await aGate;
          else markBFinished();
          return { status: "COMPLETED", job };
        },
      }),
    );

    await bFinished;
    expect(started).toEqual(["slow-a", "ready-b"]);

    releaseA();
    await expect(draining).resolves.toEqual({
      ran: 2,
      completed: 2,
      retried: 0,
      deadLettered: 0,
      lost: 0,
    });
  });

  it("never overlaps two jobs from the same shop", async () => {
    const jobs = [
      leased({ id: "a-1", shop: "a.myshopify.com" }),
      leased({ id: "a-2", shop: "a.myshopify.com" }),
      leased({ id: "b-1", shop: "b.myshopify.com" }),
    ];
    let releaseA1!: () => void;
    const a1Gate = new Promise<void>((resolve) => {
      releaseA1 = resolve;
    });
    let markBFinished!: () => void;
    const bFinished = new Promise<void>((resolve) => {
      markBFinished = resolve;
    });
    const started: string[] = [];
    const activeByShop = new Map<string, number>();
    const maxActiveByShop = new Map<string, number>();

    const draining = drainDueSyncJobs(
      baseDeps({
        maxPerPass: 3,
        maxConcurrency: 2,
        claim: fairClaimQueue(jobs),
        runClaimed: async (job: LeasedSyncJob) => {
          started.push(job.id);
          const active = (activeByShop.get(job.shop) ?? 0) + 1;
          activeByShop.set(job.shop, active);
          maxActiveByShop.set(
            job.shop,
            Math.max(maxActiveByShop.get(job.shop) ?? 0, active),
          );

          if (job.id === "a-1") await a1Gate;
          if (job.id === "b-1") markBFinished();

          activeByShop.set(job.shop, active - 1);
          return { status: "COMPLETED", job };
        },
      }),
    );

    await bFinished;
    expect(started).toEqual(["a-1", "b-1"]);
    expect(started).not.toContain("a-2");

    releaseA1();
    const summary = await draining;

    expect(started).toEqual(["a-1", "b-1", "a-2"]);
    expect(maxActiveByShop.get("a.myshopify.com")).toBe(1);
    expect(summary.ran).toBe(3);
    expect(summary.completed).toBe(3);
  });

  it("counts started jobs against maxPerPass even when lanes run concurrently", async () => {
    const jobs = Array.from({ length: 5 }, (_, index) =>
      leased({
        id: `job-${index + 1}`,
        shop: `shop-${index + 1}.myshopify.com`,
      }),
    );
    let claims = 0;

    const summary = await drainDueSyncJobs(
      baseDeps({
        maxPerPass: 2,
        maxConcurrency: 3,
        claim: async (excludedShops: ReadonlySet<string>) => {
          claims += 1;
          return fairClaimQueue(jobs)(excludedShops);
        },
        runClaimed: async (job: LeasedSyncJob) => ({
          status: "COMPLETED",
          job,
        }),
      }),
    );

    expect(claims).toBe(2);
    expect(summary.ran).toBe(2);
    expect(jobs).toHaveLength(3);
  });

  it("stops filling freed lanes as soon as leadership is lost", async () => {
    const jobs = [
      leased({ id: "active-a", shop: "a.myshopify.com" }),
      leased({ id: "active-b", shop: "b.myshopify.com" }),
      leased({ id: "must-not-start", shop: "c.myshopify.com" }),
    ];
    let shouldContinue = true;
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let bothStarted!: () => void;
    const startedTwo = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const started: string[] = [];

    const draining = drainDueSyncJobs(
      baseDeps({
        maxPerPass: 3,
        maxConcurrency: 2,
        shouldContinue: () => shouldContinue,
        claim: fairClaimQueue(jobs),
        runClaimed: async (job: LeasedSyncJob) => {
          started.push(job.id);
          if (started.length === 2) bothStarted();
          await activeGate;
          return { status: "COMPLETED", job };
        },
      }),
    );

    await startedTwo;
    shouldContinue = false;
    releaseActive();

    await expect(draining).resolves.toMatchObject({
      ran: 2,
      completed: 2,
    });
    expect(started).toEqual(["active-a", "active-b"]);
    expect(jobs.map((job) => job.id)).toEqual(["must-not-start"]);
  });

  it("relinquishes a claim that returns after leadership was lost", async () => {
    const job = leased({ id: "late-claim", shop: "a.myshopify.com" });
    let shouldContinue = true;
    const runClaimed = vi.fn();

    const summary = await drainDueSyncJobs(
      baseDeps({
        maxPerPass: 1,
        shouldContinue: () => shouldContinue,
        claim: async () => {
          shouldContinue = false;
          return job;
        },
        runClaimed,
      }),
    );

    expect(runClaimed).not.toHaveBeenCalled();
    expect(db.syncJob.updateMany).toHaveBeenCalledWith({
      where: {
        id: job.id,
        leaseOwner: job.leaseOwner,
        leaseToken: job.leaseToken,
        status: "PROCESSING",
      },
      data: {
        startedAt: null,
        status: "PENDING",
        attempts: { decrement: 1 },
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      },
    });
    expect(summary.ran).toBe(0);
  });

  it("passes active shops into the durable claim scope", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([]);

    await claimSyncJob(baseDeps(), {
      excludeShops: ["a.myshopify.com", "b.myshopify.com"],
    });

    expect(db.syncJob.findMany.mock.calls[0][0].where.shop).toEqual({
      notIn: ["a.myshopify.com", "b.myshopify.com"],
    });
  });

  it("stops as soon as the queue is empty", async () => {
    db.syncJob.findMany.mockResolvedValue([]);

    const summary = await drainDueSyncJobs(baseDeps());

    expect(summary.ran).toBe(0);
  });
});

describe("progress surface for the UI", () => {
  it("scopes a job lookup by the authenticated shop, not by id alone", async () => {
    db.syncJob.findFirst.mockResolvedValueOnce({
      id: "job-1",
      type: "RECONCILE_INVENTORY",
      status: "PROCESSING",
      attempts: 1,
      progressDone: 3,
      progressTotal: 12,
      progressCursor: null,
      progressMessage: "applying",
      lastError: null,
      createdAt: NOW,
      startedAt: NOW,
      finishedAt: null,
    });

    const view = await getSyncJobProgress(SHOP, "job-1", prisma as PrismaCallArgs);

    expect(db.syncJob.findFirst.mock.calls[0][0].where).toEqual({
      id: "job-1",
      shop: SHOP,
    });
    expect(view?.percent).toBe(25);
    expect(view?.active).toBe(true);
  });

  it("returns null percent while the total is unknown and marks terminal jobs inactive", async () => {
    db.syncJob.findFirst.mockResolvedValueOnce({
      id: "job-2",
      type: "CATALOG_REBUILD",
      status: "COMPLETED",
      attempts: 1,
      progressDone: 0,
      progressTotal: 0,
      progressCursor: null,
      progressMessage: null,
      lastError: null,
      createdAt: NOW,
      startedAt: NOW,
      finishedAt: NOW,
    });

    const view = await getSyncJobProgress(SHOP, "job-2", prisma as PrismaCallArgs);

    expect(view?.percent).toBeNull();
    expect(view?.active).toBe(false);
  });

  it("scopes the job list and the per-link results by shop", async () => {
    db.syncJob.findMany.mockResolvedValueOnce([]);
    await listSyncJobs(SHOP, { type: "RECONCILE_INVENTORY" }, prisma as PrismaCallArgs);
    expect(db.syncJob.findMany.mock.calls[0][0].where).toEqual({
      shop: SHOP,
      type: "RECONCILE_INVENTORY",
    });

    db.syncJobLinkResult.findMany.mockResolvedValueOnce([]);
    await getSyncJobLinkResults(SHOP, "job-1", {}, prisma as PrismaCallArgs);
    expect(db.syncJobLinkResult.findMany.mock.calls[0][0].where).toEqual({
      jobId: "job-1",
      shop: SHOP,
    });
  });

  it("reports queue metrics for the worker's telemetry line", async () => {
    db.syncJob.count
      .mockResolvedValueOnce(2) // pending
      .mockResolvedValueOnce(1) // processing
      .mockResolvedValueOnce(3) // retryable
      .mockResolvedValueOnce(4); // dead-letter
    db.syncJob.findFirst.mockResolvedValueOnce({
      createdAt: new Date(NOW.getTime() - 7_000),
    });

    const metrics = await collectSyncJobMetrics(baseDeps());

    expect(metrics).toEqual({
      pending: 2,
      processing: 1,
      retryable: 3,
      deadLetter: 4,
      oldestPendingAgeMs: 7_000,
    });
  });
});
