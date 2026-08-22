// -----------------------------------------------------------------------
// Square token encryption-key rotation, as a resumable DURABLE JOB
// (to-do.md P3-14.2).
//
// DUAL-READ / SINGLE-WRITE ROTATION. crypto.ts already writes every NEW
// envelope under the CURRENT key id and reads any key still present in the
// registry (current + previous). This job closes the loop: it walks every
// stored SquareConnection token and every recovery-time GiftCardTransfer GAN
// and RE-ENCRYPTS them under the current key, so a retired key can eventually
// be removed from the registry.
//
// SAFETY:
//  - Verify-before-and-after: reencryptToken decrypts the old blob, re-wraps it
//    under the current key, and decrypts the fresh envelope back, asserting the
//    plaintext is byte-identical, BEFORE this job persists it. A row is never
//    left with an unreadable token.
//  - The persisting update is guarded on the EXACT old ciphertext, so a
//    concurrent token refresh (which already writes under the current key) races
//    the rotation out instead of being clobbered.
//  - Rows already under the current key id are skipped without a re-write, which
//    is what makes the sweep idempotent and safe to re-run.
//
// RESUMABLE: progress lives on the SyncJob row. Plain cursors identify the last
// connection; `gan:` cursors identify the transfer-GAN phase. A re-claim after
// a crash resumes by keyset pagination without restarting the sweep. Reuses
// wave 2's durable job model + lease/fencing (durable-queue.ts).
//
// NOT CONSENT-GATED. This rewrites only LOCAL ciphertext — it touches neither
// Shopify nor Square and freezes no reviewed authority/location — so it carries
// no reviewed context and assertReviewedContextUnchanged passes it through. It
// is an OPERATOR job that spans EVERY merchant's connection (not a shop-scoped
// request), enqueued under a system sentinel shop, never from a merchant
// session.
//
// RETIRING THE OLD KEY: only after this job COMPLETED and verifyTokensUnderKey
// reports remaining === 0 may the operator drop the outgoing key from
// SQUARE_TOKEN_ENCRYPTION_KEYS.
// -----------------------------------------------------------------------

import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { currentTokenKeyId, reencryptToken, tokenKeyIdOf } from "./crypto";
import {
  enqueueExclusiveSyncJob,
  registerSyncJobHandler,
  type EnqueueExclusiveSyncJobResult,
  type SyncJobContext,
} from "../sync-jobs";

export const ROTATE_SQUARE_TOKENS_JOB = "ROTATE_SQUARE_TOKENS" as const;

/** Sentinel shop for the app-global rotation job. Not a real Shopify shop, so
 *  it can never collide with a merchant's per-shop jobs, and the (type, shop)
 *  admission slot still admits at most one active rotation at a time. */
export const TOKEN_ROTATION_SHOP = "__system__";

/** How many connection rows a sweep pass loads at once (keyset paginated). */
const DEFAULT_ROTATION_BATCH = 100;

// -----------------------------------------------------------------------
// Connection-store seam (injected in tests, defaults to Prisma)
// -----------------------------------------------------------------------

export interface ConnectionTokenRow {
  id: string;
  shop: string;
  accessToken: string;
  refreshToken: string;
}

export interface TransferGanRow {
  id: string;
  shop: string;
  squareGanEncrypted: string;
}

export interface TokenRotationJobDeps {
  /** Load connections with id > afterId, oldest id first. */
  listConnections?: (
    afterId: string | null,
    take: number,
    db: PrismaClient,
  ) => Promise<ConnectionTokenRow[]>;
  /** Persist re-encrypted tokens, guarded on the old ciphertext. Returns the
   *  number of rows written (0 when a concurrent write raced us out). */
  updateConnectionTokens?: (
    row: ConnectionTokenRow,
    next: { access: string | null; refresh: string | null },
    db: PrismaClient,
  ) => Promise<number>;
  /** Load encrypted gift-card GANs with id > afterId, oldest id first. */
  listTransferGans?: (
    afterId: string | null,
    take: number,
    db: PrismaClient,
  ) => Promise<TransferGanRow[]>;
  /** Persist a re-encrypted GAN, guarded on the exact old ciphertext. */
  updateTransferGan?: (
    row: TransferGanRow,
    next: string,
    db: PrismaClient,
  ) => Promise<number>;
  reencrypt?: (stored: string) => string;
  keyIdOf?: (stored: string) => string | null;
  targetKeyId?: () => string;
  batchSize?: number;
}

async function defaultListConnections(
  afterId: string | null,
  take: number,
  db: PrismaClient,
): Promise<ConnectionTokenRow[]> {
  return db.squareConnection.findMany({
    where: afterId ? { id: { gt: afterId } } : {},
    orderBy: { id: "asc" },
    take,
    select: { id: true, shop: true, accessToken: true, refreshToken: true },
  });
}

async function defaultUpdateConnectionTokens(
  row: ConnectionTokenRow,
  next: { access: string | null; refresh: string | null },
  db: PrismaClient,
): Promise<number> {
  const where: Record<string, unknown> = { id: row.id };
  const data: Record<string, unknown> = {};
  if (next.access !== null) {
    // Guard: a concurrent token refresh that already rewrote accessToken (under
    // the current key) makes this match zero rows, so we never clobber it.
    where.accessToken = row.accessToken;
    data.accessToken = next.access;
  }
  if (next.refresh !== null) {
    where.refreshToken = row.refreshToken;
    data.refreshToken = next.refresh;
  }
  const result = await db.squareConnection.updateMany({ where, data });
  return result.count;
}

async function defaultListTransferGans(
  afterId: string | null,
  take: number,
  db: PrismaClient,
): Promise<TransferGanRow[]> {
  return db.giftCardTransfer.findMany({
    where: {
      squareGanEncrypted: { not: null },
      ...(afterId ? { id: { gt: afterId } } : {}),
    },
    orderBy: { id: "asc" },
    take,
    select: { id: true, shop: true, squareGanEncrypted: true },
  }) as Promise<TransferGanRow[]>;
}

async function defaultUpdateTransferGan(
  row: TransferGanRow,
  next: string,
  db: PrismaClient,
): Promise<number> {
  const result = await db.giftCardTransfer.updateMany({
    where: { id: row.id, squareGanEncrypted: row.squareGanEncrypted },
    data: { squareGanEncrypted: next },
  });
  return result.count;
}

// -----------------------------------------------------------------------
// Enqueue (operator surface)
// -----------------------------------------------------------------------

export interface EnqueueTokenRotationInput {
  /** Key id to rotate onto; defaults to the configured current key id. Named in
   *  the job's idempotency key for the audit trail, but NOT the dedupe
   *  identity — see enqueueTokenRotationJob. */
  targetKeyId?: string;
}

/**
 * Admission, not uniqueness, is what dedupes a rotation. The idempotency key
 * carries a per-run suffix (timestamp for the reader, uuid for uniqueness)
 * precisely so it can never collide with an earlier row: a constant
 * per-target key would make the FIRST dead-lettered rotation
 * for a key the LAST — enqueueSyncJob hands back the existing terminal row on
 * conflict, and the worker never claims a terminal row again. Instead, the
 * advisory-locked (type, shop) admission slot admits at most one ACTIVE
 * rotation: enqueue while one is running returns that job (isDuplicate), and a
 * terminal row — DEAD_LETTER after the operator fixes the cause, or COMPLETED —
 * frees the slot for a fresh sweep. Serializing across DIFFERENT target keys is
 * deliberate too: two concurrent sweeps re-encrypting the same rows toward
 * different "current" keys would race each other row by row.
 *
 * No failureCooldownMs: enqueue here is an operator decision, not a page-load
 * side effect, and an operator re-running after a fix should not wait.
 */
export async function enqueueTokenRotationJob(
  input: EnqueueTokenRotationInput = {},
  db: PrismaClient = prisma,
): Promise<EnqueueExclusiveSyncJobResult> {
  const targetKeyId = input.targetKeyId ?? currentTokenKeyId();
  const [connections, transferGans] = await Promise.all([
    db.squareConnection.count(),
    db.giftCardTransfer.count({ where: { squareGanEncrypted: { not: null } } }),
  ]);
  const total = connections + transferGans;
  return enqueueExclusiveSyncJob(
    {
      type: ROTATE_SQUARE_TOKENS_JOB,
      shop: TOKEN_ROTATION_SHOP,
      idempotencyKey: `rotate-square-tokens:${targetKeyId}:${new Date().toISOString()}:${randomUUID()}`,
      progressTotal: total,
    },
    db,
  );
}

// -----------------------------------------------------------------------
// Handler
// -----------------------------------------------------------------------

export async function runTokenRotationJob(
  context: SyncJobContext,
  deps: TokenRotationJobDeps = {},
): Promise<void> {
  const listConnections = deps.listConnections ?? defaultListConnections;
  const updateTokens =
    deps.updateConnectionTokens ?? defaultUpdateConnectionTokens;
  const listTransferGans = deps.listTransferGans ?? defaultListTransferGans;
  const updateTransferGan = deps.updateTransferGan ?? defaultUpdateTransferGan;
  const reencrypt = deps.reencrypt ?? reencryptToken;
  const keyIdOf = deps.keyIdOf ?? tokenKeyIdOf;
  const targetKeyId = (deps.targetKeyId ?? currentTokenKeyId)();
  const batch = deps.batchSize ?? DEFAULT_ROTATION_BATCH;
  const { job, db, log } = context;

  let cursor = job.progressCursor;
  let done = job.progressDone;
  let ganPhase = cursor?.startsWith("gan:") ?? false;

  await context.reportProgress({
    message: `Re-encrypting Square tokens under key "${targetKeyId}"…`,
  });

  if (!ganPhase) {
    for (;;) {
      // A legacy cursor is a plain connection id. Keeping that representation
      // makes in-flight jobs from the previous release resume correctly.
      const rows = await listConnections(cursor, batch, db);
      if (rows.length === 0) break;

      for (const row of rows) {
        // reencrypt verifies the plaintext round-trip before returning.
        const nextAccess =
          keyIdOf(row.accessToken) === targetKeyId
            ? null
            : reencrypt(row.accessToken);
        const nextRefresh =
          keyIdOf(row.refreshToken) === targetKeyId
            ? null
            : reencrypt(row.refreshToken);

        if (nextAccess !== null || nextRefresh !== null) {
          await updateTokens(
            row,
            { access: nextAccess, refresh: nextRefresh },
            db,
          );
        }

        done += 1;
        cursor = row.id;
        const held = await context.reportProgress({ done, cursor });
        if (!held) {
          log({
            event: "token-rotation-lease-lost",
            jobId: job.id,
            cursor,
            done,
          });
          return;
        }
      }
      if (rows.length < batch) break;
    }

    // Prefix only the second phase so old plain connection cursors remain
    // compatible. Persist the boundary before reading any GAN.
    cursor = "gan:";
    ganPhase = true;
    const held = await context.reportProgress({ done, cursor });
    if (!held) return;
  }

  if (ganPhase) {
    let ganCursor = cursor?.slice("gan:".length) || null;
    for (;;) {
      const rows = await listTransferGans(ganCursor, batch, db);
      if (rows.length === 0) break;
      for (const row of rows) {
        if (keyIdOf(row.squareGanEncrypted) !== targetKeyId) {
          await updateTransferGan(row, reencrypt(row.squareGanEncrypted), db);
        }
        done += 1;
        ganCursor = row.id;
        cursor = `gan:${row.id}`;
        const held = await context.reportProgress({ done, cursor });
        if (!held) {
          log({
            event: "token-rotation-lease-lost",
            jobId: job.id,
            cursor,
            done,
          });
          return;
        }
      }
      if (rows.length < batch) break;
    }
  }

  await context.reportProgress({
    done,
    message: `All Square tokens re-encrypted under key "${targetKeyId}".`,
  });
  log({
    event: "token-rotation-completed",
    jobId: job.id,
    keyId: targetKeyId,
    rotated: done,
    attempts: job.attempts,
  });
}

// -----------------------------------------------------------------------
// Verification gate + progress (operator surface)
// -----------------------------------------------------------------------

export interface RotationVerification {
  /** Ciphertext-bearing records scanned (connections plus transfer GANs). */
  total: number;
  /** Records whose ciphertext fields are under targetKeyId and decrypt cleanly. */
  underTarget: number;
  /** Records still on a previous/legacy key — MUST be 0 before the old key
   *  is removed from the registry. */
  remaining: number;
  /** True only when every scanned record is verified under targetKeyId. */
  complete: boolean;
}

/**
 * Independent post-rotation gate: scans every connection token and encrypted
 * transfer GAN and confirms each is under targetKeyId AND decrypts cleanly. The
 * operator retires the outgoing key only when `remaining === 0`. Deliberately decrypts
 * (not just an id check) so a row that carries the right key id but corrupt
 * ciphertext still counts as remaining.
 */
export async function verifyTokensUnderKey(
  targetKeyId: string = currentTokenKeyId(),
  db: PrismaClient = prisma,
  deps: Pick<
    TokenRotationJobDeps,
    "listConnections" | "listTransferGans" | "keyIdOf" | "batchSize"
  > & {
    decrypt?: (stored: string) => string;
  } = {},
): Promise<RotationVerification> {
  const listConnections = deps.listConnections ?? defaultListConnections;
  const listTransferGans = deps.listTransferGans ?? defaultListTransferGans;
  const keyIdOf = deps.keyIdOf ?? tokenKeyIdOf;
  const decrypt = deps.decrypt ?? reencryptToken;
  const batch = deps.batchSize ?? DEFAULT_ROTATION_BATCH;

  let total = 0;
  let underTarget = 0;
  let cursor: string | null = null;

  for (;;) {
    const rows: ConnectionTokenRow[] = await listConnections(cursor, batch, db);
    if (rows.length === 0) break;
    for (const row of rows) {
      total += 1;
      cursor = row.id;
      if (keyIdOf(row.accessToken) !== targetKeyId) continue;
      if (keyIdOf(row.refreshToken) !== targetKeyId) continue;
      try {
        // reencrypt as a decrypt-and-verify probe: throws on tamper/wrong key.
        decrypt(row.accessToken);
        decrypt(row.refreshToken);
      } catch {
        continue;
      }
      underTarget += 1;
    }
    if (rows.length < batch) break;
  }

  let ganCursor: string | null = null;
  for (;;) {
    const rows = await listTransferGans(ganCursor, batch, db);
    if (rows.length === 0) break;
    for (const row of rows) {
      total += 1;
      ganCursor = row.id;
      if (keyIdOf(row.squareGanEncrypted) !== targetKeyId) continue;
      try {
        decrypt(row.squareGanEncrypted);
      } catch {
        continue;
      }
      underTarget += 1;
    }
    if (rows.length < batch) break;
  }

  const remaining = total - underTarget;
  return { total, underTarget, remaining, complete: remaining === 0 };
}

export interface TokenRotationProgress {
  id: string;
  status: string;
  done: number;
  total: number;
  percent: number | null;
  cursor: string | null;
  message: string | null;
  lastError: string | null;
  active: boolean;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** The most recent rotation job's progress, for an operator status surface. */
export async function getTokenRotationProgress(
  db: PrismaClient = prisma,
): Promise<TokenRotationProgress | null> {
  const row = await db.syncJob.findFirst({
    where: { shop: TOKEN_ROTATION_SHOP, type: ROTATE_SQUARE_TOKENS_JOB },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      progressDone: true,
      progressTotal: true,
      progressCursor: true,
      progressMessage: true,
      lastError: true,
      startedAt: true,
      finishedAt: true,
    },
  });
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    done: row.progressDone,
    total: row.progressTotal,
    percent:
      row.progressTotal > 0
        ? Math.min(
            100,
            Math.round((row.progressDone / row.progressTotal) * 100),
          )
        : null,
    cursor: row.progressCursor,
    message: row.progressMessage,
    lastError: row.lastError,
    active:
      row.status === "PENDING" ||
      row.status === "PROCESSING" ||
      row.status === "RETRYABLE",
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

registerSyncJobHandler(ROTATE_SQUARE_TOKENS_JOB, (context) =>
  runTokenRotationJob(context),
);
