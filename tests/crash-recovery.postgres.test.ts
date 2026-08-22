import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  beginResumableProviderOperation,
  finalizeProviderOperationSuccess,
} from "../app/.server/provider-operation-ledger";
import {
  claimWebhookInboxRow,
  runWebhookInboxWorkerOnce,
  type WebhookInboxRow,
} from "../app/.server/webhook-inbox-worker";
import { enqueueWebhookDelivery } from "../app/.server/webhook-inbox";
import {
  claimSyncJob,
  enqueueSyncJob,
  recordSyncJobLinkResults,
  recordSyncJobProgress,
  recordedSyncJobLinkIds,
  runSyncJobOnce,
  type LeasedSyncJob,
  type SyncJobContext,
  type SyncJobHandler,
} from "../app/.server/sync-jobs";

// Real-PostgreSQL CRASH-RECOVERY suite (to-do.md P2-12.3). It is the
// failure-injection companion to the two invariants suites that already run
// against Postgres:
//
//   * refresh-lease.postgres.test.ts — the fenced refresh lease;
//   * transactional-concurrency.postgres.test.ts (P2-12.2) — the durable-queue
//     claim CAS, stale-lease steal + fencing, and event-time convergence.
//
// P2-12.2 proves the coordination PRIMITIVES race correctly. This suite proves
// the crash-RECOVERY behaviour built on them: a worker is "killed" (its lease is
// simply left dangling PROCESSING — a slow/dead process, never a clean terminal
// transition) at each dangerous instant, and a successor is shown to recover
// with NO double-apply and NO lost work. None of this is reachable from the
// prisma-mock unit suites: an in-memory $transaction mock has no row locks, no
// lease-expiry re-claim, and no unique constraints, so "reclaim an expired
// PROCESSING row and reprocess idempotently" cannot be exercised there.
//
// The three seams, one per orchestration surface:
//
//   1. ProviderOperation ledger (P1-1): intent is committed BEFORE the outbound
//      provider write. A kill after that commit must recover by RE-SENDING the
//      ORIGINAL stored key+body (byte-equivalent, so the provider idempotency
//      key dedupes), and once a durable SUCCESS row exists a redelivery must NOT
//      re-send — the durable row, not the provider's key-retention window, is
//      what prevents a re-applied delta.
//   2. Webhook inbox worker (P1-2.3): a kill BEFORE and a kill AFTER the
//      provider mutation must both leave the inbox row reclaimable, and the
//      effect must land EXACTLY ONCE regardless (the durable ledger dedupes the
//      reprocess).
//   3. Durable job worker (P2-8): a kill mid-run must RESUME from persisted
//      progress (cursor + the recorded-link skip set), applying each remaining
//      unit exactly once — never restarting the sweep, never losing applied work.
//
// Env-gated exactly like the wave-2 Postgres suites: a no-op unless
// CRASH_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway Postgres with
// the migrations applied. Run locally with:
//   CRASH_POSTGRES_TESTS=1 DATABASE_URL=...?options=-c%20timezone%3DUTC \
//     vitest run tests/crash-recovery.postgres.test.ts
//
// The session MUST be UTC for the same reason the sibling suites require it: the
// lease columns are `timestamp without time zone` and the durable-queue claim
// compares them against a bound Date, correct only in a UTC session (how
// production is deployed). beforeAll fails fast with the fix otherwise.
const RUN_POSTGRES_TESTS = process.env.CRASH_POSTGRES_TESTS === "1";
const PREFIX = "p2-12-3-crash-test-";

// A dedicated client standing in for "another process" — it plants state this
// process never wrote and drives a successor worker as a distinct owner.
const control = new PrismaClient();

/** Simulated process death: thrown by a handler to stop it mid-run WITHOUT
 *  driving the row to any terminal state (so the lease is left dangling). */
class KilledWorkerError extends Error {
  constructor(message = "killed") {
    super(message);
    this.name = "KilledWorkerError";
  }
}

async function deleteTestRows(): Promise<void> {
  await control.syncJobLinkResult.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.syncJob.deleteMany({ where: { shop: { startsWith: PREFIX } } });
  await control.webhookInbox.deleteMany({
    where: { shopOrMerchantId: { startsWith: PREFIX } },
  });
  await control.providerOperation.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
}

describe.runIf(RUN_POSTGRES_TESTS)("Crash recovery (PostgreSQL)", () => {
  beforeAll(async () => {
    const [{ TimeZone }] = await control.$queryRawUnsafe<
      Array<{ TimeZone: string }>
    >("SHOW timezone");
    if (TimeZone !== "UTC") {
      throw new Error(
        `This suite requires a UTC Postgres session (got ${TimeZone}). ` +
          "Append '?options=-c%20timezone%3DUTC' to DATABASE_URL.",
      );
    }
  });

  beforeEach(deleteTestRows);

  afterAll(async () => {
    await deleteTestRows();
    await Promise.all([prisma.$disconnect(), control.$disconnect()]);
  });

  // -------------------------------------------------------------------
  // 1. ProviderOperation ledger — kill AFTER intent is committed.
  // -------------------------------------------------------------------

  it("re-sends the ORIGINAL stored key+body after a kill, then refuses to re-send once SUCCESS is durable", async () => {
    const shop = `${PREFIX}ledger.myshopify.com`;
    const idempotencyKey = `${shop}:evt-1`;
    const input = {
      provider: "SQUARE" as const,
      direction: "SQUARE_TO_SHOPIFY" as const,
      operation: "squareInventoryChangesBatchCreate",
      idempotencyKey,
      sourceEventId: "evt-1",
      shop,
      requestBody: JSON.stringify({
        idempotency_key: "evt-1",
        changes: [{ type: "PHYSICAL_COUNT", quantity: "5" }],
      }),
    };

    // (1) The worker commits intent BEFORE the outbound provider write.
    const first = await beginResumableProviderOperation(input, control);
    expect(first.kind).toBe("SEND");
    const pending = await control.providerOperation.findUniqueOrThrow({
      where: { provider_idempotencyKey: { provider: "SQUARE", idempotencyKey } },
    });
    expect(pending.status).toBe("PENDING");
    expect(pending.attempts).toBe(1);

    // (2) *** The worker is KILLED here. The provider write may or may not have
    //     landed; finalize NEVER ran, so the row stays PENDING. ***

    // (3) Recovery: another delivery/attempt of the same key arrives. Even
    //     though the caller passes a freshly REBUILT body, the row is still
    //     sendable so begin re-claims it and returns the STORED ORIGINAL bytes —
    //     the byte-equivalence that lets the provider idempotency key dedupe the
    //     re-send instead of double-applying the delta.
    const recovered = await beginResumableProviderOperation(
      { ...input, requestBody: "REBUILT-BODY-MUST-BE-IGNORED" },
      control,
    );
    expect(recovered.kind).toBe("SEND");
    if (recovered.kind === "SEND") {
      expect(recovered.execution.requestBody).toBe(input.requestBody);
      expect(recovered.execution.idempotencyKey).toBe(idempotencyKey);
      expect(recovered.execution.isReplay).toBe(true);
      expect(recovered.execution.attempts).toBe(2);
    }

    // (4) The provider confirmed; the durable SUCCESS row commits.
    await finalizeProviderOperationSuccess(
      { provider: "SQUARE", idempotencyKey },
      {},
      control,
    );

    // (5) A LATER redelivery — e.g. Square retries the webhook long after the
    //     app already applied it, past Square's own idempotency-key retention.
    //     The durable SUCCESS row is what prevents the re-apply: begin resolves
    //     TERMINAL with NO send and NO reopen, and never increments attempts.
    const afterSuccess = await beginResumableProviderOperation(input, control);
    expect(afterSuccess.kind).toBe("TERMINAL");
    if (afterSuccess.kind === "TERMINAL") {
      expect(afterSuccess.status).toBe("SUCCESS");
    }
    const finalRow = await control.providerOperation.findUniqueOrThrow({
      where: { provider_idempotencyKey: { provider: "SQUARE", idempotencyKey } },
    });
    expect(finalRow.status).toBe("SUCCESS");
    expect(finalRow.attempts).toBe(2);
    expect(finalRow.requestBody).toBe(input.requestBody);
  });

  it("a concurrent finalize + recovery-begin converges on the durable terminal outcome without a double-claim", async () => {
    const shop = `${PREFIX}ledger-race.myshopify.com`;
    const idempotencyKey = `${shop}:evt-race`;
    const input = {
      provider: "SQUARE" as const,
      direction: "SQUARE_TO_SHOPIFY" as const,
      operation: "squareInventoryChangesBatchCreate",
      idempotencyKey,
      shop,
      requestBody: JSON.stringify({ idempotency_key: "evt-race", changes: [] }),
    };
    // Intent committed; the provider write is in flight.
    await beginResumableProviderOperation(input, control);

    // A finalize (the in-flight write confirmed) races a recovery-begin (a
    // redelivery). Whichever the row lock serializes first, the invariant holds:
    // if finalize wins, begin's guarded claim matches zero sendable rows and
    // resolves TERMINAL without resurrecting it; if begin wins, it re-sends the
    // stored body and finalize still commits SUCCESS. Either way the row ends
    // terminal, was claimed at most once for recovery, and its immutable body is
    // intact.
    await Promise.all([
      finalizeProviderOperationSuccess(
        { provider: "SQUARE", idempotencyKey },
        {},
        control,
      ),
      beginResumableProviderOperation(input, control),
    ]);

    const row = await control.providerOperation.findUniqueOrThrow({
      where: { provider_idempotencyKey: { provider: "SQUARE", idempotencyKey } },
    });
    expect(row.status).toBe("SUCCESS");
    expect(row.attempts).toBeLessThanOrEqual(2);
    expect(row.requestBody).toBe(input.requestBody);
  });

  // -------------------------------------------------------------------
  // 2. Webhook inbox worker — kill BEFORE and AFTER the provider mutation.
  //
  // The reclaimed row is reprocessed, but the downstream effect is anchored on
  // the delivery id through the REAL durable ledger, so it lands exactly once.
  // -------------------------------------------------------------------

  // A realistic idempotent processor: it persists intent keyed by the delivery
  // id (persist-before-write), and on a reprocess whose durable SUCCESS row
  // already exists it applies nothing. `applied` records each REAL application.
  function idempotentInboxEffect(applied: string[]) {
    return async (record: WebhookInboxRow): Promise<void> => {
      const begin = await beginResumableProviderOperation(
        {
          provider: "SQUARE",
          direction: "SQUARE_TO_SHOPIFY",
          operation: "squareInventoryChangesBatchCreate",
          idempotencyKey: `${PREFIX}inbox-effect:${record.deliveryId}`,
          sourceEventId: record.deliveryId,
          shop: record.shopOrMerchantId,
          requestBody: record.payload,
        },
        control,
      );
      if (begin.kind === "TERMINAL") return; // durable dedupe — no re-apply
      applied.push(record.deliveryId);
      await finalizeProviderOperationSuccess(begin.execution.handle, {}, control);
    };
  }

  it("reclaims and processes exactly once when the worker is killed BEFORE the mutation", async () => {
    const merchant = `${PREFIX}inbox-before`;
    const deliveryId = "before-1";
    await enqueueWebhookDelivery(
      {
        provider: "SQUARE",
        deliveryId,
        shopOrMerchantId: merchant,
        topic: "inventory.count.updated",
        payload: JSON.stringify({ data: { object: { inventory_counts: [] } } }),
      },
      control,
    );

    const applied: string[] = [];
    const t0 = new Date("2026-07-24T00:00:00.000Z");

    // Worker A claims the row, then is KILLED before running the effect: no
    // mutation, no completion. The row is left PROCESSING with A's lease.
    const claimedA = await claimWebhookInboxRow({
      db: control,
      ownerId: "worker-A",
      now: () => t0,
      leaseMs: 30_000,
    });
    expect(claimedA?.deliveryId).toBe(deliveryId);
    expect(applied).toHaveLength(0);

    // Worker B, 40s later (A's lease expired), runs a full step with the
    // idempotent effect as its dispatcher. It reclaims the expired PROCESSING
    // row and processes it for the first time.
    const t1 = new Date(t0.getTime() + 40_000);
    const stepB = await runWebhookInboxWorkerOnce({
      db: control,
      ownerId: "worker-B",
      now: () => t1,
      leaseMs: 30_000,
      process: idempotentInboxEffect(applied),
    });
    expect(stepB.status).toBe("COMPLETED");
    expect(applied).toEqual([deliveryId]); // exactly once

    const row = await control.webhookInbox.findFirstOrThrow({
      where: { shopOrMerchantId: merchant },
    });
    expect(row.status).toBe("COMPLETED");
    expect(row.attempts).toBe(2); // A's claim (1) + B's reclaim (2)

    // A further poll finds nothing claimable and never re-applies.
    const idle = await runWebhookInboxWorkerOnce({
      db: control,
      ownerId: "worker-C",
      now: () => new Date(t1.getTime() + 40_000),
      process: idempotentInboxEffect(applied),
    });
    expect(idle.status).toBe("IDLE");
    expect(applied).toEqual([deliveryId]);
  });

  it("reprocesses without a second apply when the worker is killed AFTER the mutation but before COMPLETED", async () => {
    const merchant = `${PREFIX}inbox-after`;
    const deliveryId = "after-1";
    await enqueueWebhookDelivery(
      {
        provider: "SQUARE",
        deliveryId,
        shopOrMerchantId: merchant,
        topic: "inventory.count.updated",
        payload: JSON.stringify({ data: { object: { inventory_counts: [] } } }),
      },
      control,
    );

    const applied: string[] = [];
    const effect = idempotentInboxEffect(applied);
    const t0 = new Date("2026-07-24T00:00:00.000Z");

    // Worker A claims and PERFORMS the mutation (effect applied once, durable
    // SUCCESS committed) — then is KILLED before it can mark the row COMPLETED.
    const claimedA = await claimWebhookInboxRow({
      db: control,
      ownerId: "worker-A",
      now: () => t0,
      leaseMs: 30_000,
    });
    expect(claimedA).not.toBeNull();
    await effect(claimedA!);
    expect(applied).toEqual([deliveryId]);
    let row = await control.webhookInbox.findFirstOrThrow({
      where: { shopOrMerchantId: merchant },
    });
    expect(row.status).toBe("PROCESSING"); // A never completed it

    // Worker B reclaims the expired lease and reprocesses idempotently: the
    // durable SUCCESS ledger row dedupes the effect, so nothing is applied a
    // second time, yet the inbox row still reaches COMPLETED.
    const t1 = new Date(t0.getTime() + 40_000);
    const stepB = await runWebhookInboxWorkerOnce({
      db: control,
      ownerId: "worker-B",
      now: () => t1,
      leaseMs: 30_000,
      process: effect,
    });
    expect(stepB.status).toBe("COMPLETED");
    expect(applied).toEqual([deliveryId]); // still exactly once

    row = await control.webhookInbox.findFirstOrThrow({
      where: { shopOrMerchantId: merchant },
    });
    expect(row.status).toBe("COMPLETED");
    expect(row.attempts).toBe(2);
  });

  // -------------------------------------------------------------------
  // 3. Durable job worker — kill mid-run; resume from persisted progress.
  // -------------------------------------------------------------------

  it("resumes a killed job from persisted progress, applying each remaining link exactly once", async () => {
    const shop = `${PREFIX}job-resume.myshopify.com`;
    const links = ["L0", "L1", "L2", "L3", "L4"];
    await enqueueSyncJob(
      {
        type: "RECONCILE_INVENTORY",
        shop,
        idempotencyKey: "resume",
        progressTotal: links.length,
      },
      control,
    );

    const applied: string[] = [];
    // A resume-aware handler: it skips the links a prior attempt already
    // recorded and processes ONLY the remainder, recording each result and
    // advancing the cursor. `crashAfter` makes it die mid-sweep once it has
    // applied that many links IN THIS PROCESS.
    const makeHandler =
      (crashAfter: number | null): SyncJobHandler =>
      async (ctx) => {
        const done = await ctx.alreadyRecordedLinkIds();
        let progress = ctx.job.progressDone;
        let appliedHere = 0;
        for (const linkId of links) {
          if (done.has(linkId)) continue;
          if (crashAfter !== null && appliedHere >= crashAfter) {
            throw new KilledWorkerError(); // process dies mid-run
          }
          applied.push(linkId);
          appliedHere += 1;
          await ctx.recordLinkResults([
            { variantLinkId: linkId, outcome: "applied", toQty: 1 },
          ]);
          progress += 1;
          const held = await ctx.reportProgress({
            done: progress,
            cursor: linkId,
          });
          if (!held) throw new KilledWorkerError("lease lost");
        }
      };

    // --- Worker A claims and runs until it is KILLED after applying 2 links. ---
    const t0 = new Date("2026-07-24T00:00:00.000Z");
    const claimedA = await claimSyncJob({
      db: control,
      ownerId: "worker-A",
      now: () => t0,
      leaseMs: 30_000,
    });
    expect(claimedA).not.toBeNull();
    // Drive the handler manually so the KilledWorkerError is caught HERE — the
    // job is never failed or completed, leaving the lease dangling PROCESSING
    // (a killed process, not a clean retryable failure).
    const ctxA: SyncJobContext = {
      job: claimedA as LeasedSyncJob,
      db: control,
      reportProgress: (update) =>
        recordSyncJobProgress(claimedA as LeasedSyncJob, update, { db: control }),
      recordLinkResults: (results) =>
        recordSyncJobLinkResults(claimedA as LeasedSyncJob, results, {
          db: control,
        }),
      alreadyRecordedLinkIds: () =>
        recordedSyncJobLinkIds(claimedA as LeasedSyncJob, { db: control }),
      log: () => {},
    };
    await expect(makeHandler(2)(ctxA)).rejects.toBeInstanceOf(KilledWorkerError);
    expect(applied).toEqual(["L0", "L1"]);

    // Progress and per-link results are durably persisted; the row is still
    // PROCESSING because A neither completed nor failed it.
    let row = await control.syncJob.findFirstOrThrow({ where: { shop } });
    expect(row.status).toBe("PROCESSING");
    expect(row.progressDone).toBe(2);
    expect(row.progressCursor).toBe("L1");
    expect(
      await control.syncJobLinkResult.count({ where: { jobId: row.id } }),
    ).toBe(2);

    // --- Worker B reclaims the expired lease and RESUMES from progress. ---
    const t1 = new Date(t0.getTime() + 40_000);
    const stepB = await runSyncJobOnce({
      db: control,
      ownerId: "worker-B",
      now: () => t1,
      leaseMs: 30_000,
      assertContext: async () => {},
      resolveHandler: () => makeHandler(null),
    });
    expect(stepB.status).toBe("COMPLETED");

    // Each link applied EXACTLY once — L0/L1 were NOT re-applied on resume, and
    // L2..L4 were completed. No restart, no lost work.
    expect(applied).toEqual(links);
    row = await control.syncJob.findFirstOrThrow({ where: { shop } });
    expect(row.status).toBe("COMPLETED");
    expect(row.progressDone).toBe(5);
    expect(row.progressCursor).toBe("L4");
    expect(row.attempts).toBe(2);
    const results = await control.syncJobLinkResult.findMany({
      where: { jobId: row.id },
    });
    expect(results).toHaveLength(5); // one row per link — the unique slot dedupes
  });
});
