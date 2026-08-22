import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { decryptToken, encryptToken, tokenKeyIdOf } from "../app/.server/square/crypto";
import {
  TOKEN_ROTATION_SHOP,
  enqueueTokenRotationJob,
  runTokenRotationJob,
  verifyTokensUnderKey,
  type ConnectionTokenRow,
} from "../app/.server/square/token-rotation-job";
import {
  claimSyncJob,
  recordSyncJobProgress,
  runSyncJobOnce,
  type LeasedSyncJob,
  type SyncJobContext,
} from "../app/.server/sync-jobs";

// Real-PostgreSQL rotation suite (to-do.md P3-14.2). The dual-read/single-write
// crypto and the resumable sweep are unit-tested in token-rotation.test.ts; this
// suite proves the durable end-to-end against a real DB: a rotation job killed
// mid-sweep resumes from persisted progress with NO row left unreadable, and the
// old key is safe to retire ONLY after the job verifies every row.
//
// Env-gated exactly like the wave-2 Postgres suites: a no-op unless
// ROTATION_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway Postgres with
// the migrations applied, in a UTC session (the lease columns are `timestamp
// without time zone`).
const RUN = process.env.ROTATION_POSTGRES_TESTS === "1";
const PREFIX = "p3-14-2-rotation-";
// Per-run suffix after the target key id (see enqueueTokenRotationJob), so
// every lookup in this suite matches on the prefix, never the whole key.
const ROTATION_IDEMPOTENCY = "rotate-square-tokens:new:";

const OLD_KEY = "1".repeat(64);
const NEW_KEY = "2".repeat(64);

const control = new PrismaClient();

class KilledWorkerError extends Error {
  constructor(message = "killed") {
    super(message);
    this.name = "KilledWorkerError";
  }
}

function pinKey(keyId: string, keys: Record<string, string>): void {
  process.env.SQUARE_TOKEN_ENCRYPTION_KEY_ID = keyId;
  process.env.SQUARE_TOKEN_ENCRYPTION_KEYS = JSON.stringify(keys);
}

async function cleanup(): Promise<void> {
  await control.squareConnection.deleteMany({ where: { shop: { startsWith: PREFIX } } });
  await control.syncJob.deleteMany({
    where: {
      shop: TOKEN_ROTATION_SHOP,
      idempotencyKey: { startsWith: ROTATION_IDEMPOTENCY },
    },
  });
}

/** Guarded update mirroring the handler's default, against the real DB. */
async function guardedUpdate(
  row: ConnectionTokenRow,
  next: { access: string | null; refresh: string | null },
): Promise<number> {
  const where: Record<string, unknown> = { id: row.id };
  const data: Record<string, unknown> = {};
  if (next.access !== null) {
    where.accessToken = row.accessToken;
    data.accessToken = next.access;
  }
  if (next.refresh !== null) {
    where.refreshToken = row.refreshToken;
    data.refreshToken = next.refresh;
  }
  const result = await control.squareConnection.updateMany({ where, data });
  return result.count;
}

describe.runIf(RUN)("Square token key rotation (PostgreSQL)", () => {
  beforeEach(cleanup);

  afterAll(async () => {
    delete process.env.SQUARE_TOKEN_ENCRYPTION_KEY_ID;
    delete process.env.SQUARE_TOKEN_ENCRYPTION_KEYS;
    await cleanup();
    await Promise.all([control.$disconnect()]);
  });

  it("resumes a killed rotation and only then is the old key retirable", async () => {
    // --- Seed three connections with tokens written under the OLD key. ---
    pinKey("old", { old: OLD_KEY });
    const ids = ["conn-a", "conn-b", "conn-c"];
    for (const id of ids) {
      await control.squareConnection.create({
        data: {
          id,
          shop: `${PREFIX}${id}.myshopify.com`,
          merchantId: `merchant-${id}`,
          accessToken: encryptToken(`access-${id}`),
          refreshToken: encryptToken(`refresh-${id}`),
          expiresAt: new Date("2026-08-01T00:00:00.000Z"),
          scopes: "ITEMS_READ INVENTORY_READ",
        },
      });
    }

    // --- Rotate onto the NEW key (OLD still in the registry for dual-read). ---
    pinKey("new", { old: OLD_KEY, new: NEW_KEY });
    await enqueueTokenRotationJob({ targetKeyId: "new" }, control);

    // --- Worker A claims and is KILLED after re-encrypting the first row. ---
    const t0 = new Date("2026-07-24T00:00:00.000Z");
    const claimedA = await claimSyncJob({
      db: control,
      ownerId: "worker-A",
      now: () => t0,
      leaseMs: 30_000,
    });
    expect(claimedA).not.toBeNull();

    let updates = 0;
    const ctxA: SyncJobContext = {
      job: claimedA as LeasedSyncJob,
      db: control,
      reportProgress: (u) =>
        recordSyncJobProgress(claimedA as LeasedSyncJob, u, { db: control }),
      recordLinkResults: async () => {},
      alreadyRecordedLinkIds: async () => new Set<string>(),
      log: () => {},
    };
    await expect(
      runTokenRotationJob(ctxA, {
        batchSize: 1,
        updateConnectionTokens: async (row, next) => {
          if (++updates > 1) throw new KilledWorkerError(); // die on 2nd row
          return guardedUpdate(row, next);
        },
      }),
    ).rejects.toBeInstanceOf(KilledWorkerError);

    // Progress durably persisted; job still PROCESSING (never completed/failed).
    let job = await control.syncJob.findFirstOrThrow({
      where: {
        shop: TOKEN_ROTATION_SHOP,
        idempotencyKey: { startsWith: ROTATION_IDEMPOTENCY },
      },
    });
    expect(job.status).toBe("PROCESSING");
    expect(job.progressDone).toBe(1);
    expect(job.progressCursor).toBe("conn-a");

    // Exactly one row rotated; the other two are still on the OLD key.
    const a = await control.squareConnection.findUniqueOrThrow({ where: { id: "conn-a" } });
    expect(tokenKeyIdOf(a.accessToken)).toBe("new");
    const b = await control.squareConnection.findUniqueOrThrow({ where: { id: "conn-b" } });
    expect(tokenKeyIdOf(b.accessToken)).toBe("old");

    // The old key is NOT retirable yet: verification reports rows remaining.
    const midGate = await verifyTokensUnderKey("new", control);
    expect(midGate.remaining).toBeGreaterThan(0);
    expect(midGate.complete).toBe(false);

    // --- Worker B reclaims the expired lease and RESUMES to completion. ---
    const t1 = new Date(t0.getTime() + 40_000);
    const stepB = await runSyncJobOnce({
      db: control,
      ownerId: "worker-B",
      now: () => t1,
      leaseMs: 30_000,
      assertContext: async () => {},
      resolveHandler: () => (ctx) => runTokenRotationJob(ctx),
    });
    expect(stepB.status).toBe("COMPLETED");

    // Every token is now under the NEW key AND decrypts to its original value.
    for (const id of ids) {
      const row = await control.squareConnection.findUniqueOrThrow({ where: { id } });
      expect(tokenKeyIdOf(row.accessToken)).toBe("new");
      expect(tokenKeyIdOf(row.refreshToken)).toBe("new");
      expect(decryptToken(row.accessToken)).toBe(`access-${id}`);
      expect(decryptToken(row.refreshToken)).toBe(`refresh-${id}`);
    }

    job = await control.syncJob.findFirstOrThrow({
      where: {
        shop: TOKEN_ROTATION_SHOP,
        idempotencyKey: { startsWith: ROTATION_IDEMPOTENCY },
      },
    });
    expect(job.status).toBe("COMPLETED");
    expect(job.attempts).toBe(2);

    // Full verification passes — NOW the old key is retirable.
    const finalGate = await verifyTokensUnderKey("new", control);
    expect(finalGate).toMatchObject({ total: 3, underTarget: 3, remaining: 0, complete: true });

    // Retire the old key: drop it from the registry; all reads still succeed.
    pinKey("new", { new: NEW_KEY });
    for (const id of ids) {
      const row = await control.squareConnection.findUniqueOrThrow({ where: { id } });
      expect(decryptToken(row.accessToken)).toBe(`access-${id}`);
    }
  });

  it("frees the admission slot on DEAD_LETTER: enqueue starts a fresh sweep", async () => {
    const first = await enqueueTokenRotationJob({ targetKeyId: "new" }, control);
    expect(first.isDuplicate).toBe(false);

    // The sweep exhausts its retries. Under the old constant per-target key
    // this row would have answered every future enqueue while never being
    // claimable again — the operator's fix could never reach a fresh sweep.
    await control.syncJob.update({
      where: { id: first.job.id },
      data: { status: "DEAD_LETTER", finishedAt: new Date() },
    });

    const second = await enqueueTokenRotationJob({ targetKeyId: "new" }, control);
    expect(second.isDuplicate).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);
    expect(second.job.status).toBe("PENDING");
  });

  it("admits at most one active rotation: a second enqueue returns the running job", async () => {
    const first = await enqueueTokenRotationJob({ targetKeyId: "new" }, control);
    const second = await enqueueTokenRotationJob({ targetKeyId: "new" }, control);

    expect(second.isDuplicate).toBe(true);
    expect(second.job.id).toBe(first.job.id);
    // Different per-run idempotency keys, same slot: the admission lock is
    // the dedupe now, not the unique constraint.
    expect(second.blockedByActive).toBe(true);

    const rows = await control.syncJob.count({
      where: {
        shop: TOKEN_ROTATION_SHOP,
        idempotencyKey: { startsWith: ROTATION_IDEMPOTENCY },
      },
    });
    expect(rows).toBe(1);
  });
});
