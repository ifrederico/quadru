import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import {
  currentSessionKeyId,
  rewrapSessionToken,
  sessionTokenKeyIdOf,
} from "./session-crypto";

// One-shot sweep that brings existing Session rows onto the CURRENT session
// encryption key. It covers both jobs the same way, because the read path
// (session-crypto.ts) treats them identically:
//   - a row still holding a PLAINTEXT token, written before encryption shipped
//   - a row holding an envelope under a PREVIOUS key, after a key rotation
//
// Sessions do re-encrypt themselves without this: the adapter rewrites the row
// on install, re-auth, and every offline-token refresh. This exists so the
// operator does not have to WAIT for that, and, more importantly, so they can
// prove it finished before retiring a key or claiming the plaintext is gone.
//
// SAFETY, mirroring the Square rotation job (square/token-rotation-job.ts):
//  - rewrapSessionToken verifies the round trip (decrypt -> encrypt -> decrypt,
//    asserted byte-identical) BEFORE this writes, so a row is never left with an
//    unreadable token.
//  - The update is guarded on the EXACT prior column value, so a session stored
//    concurrently by a live request (already under the current key) races this
//    sweep out instead of being clobbered.
//  - Rows already under the current key id are skipped without a write, which is
//    what makes the sweep idempotent and safe to re-run.

export interface SessionTokenRow {
  id: string;
  accessToken: string;
  refreshToken: string | null;
}

export interface SessionBackfillDeps {
  /** Load sessions with id > afterId, oldest id first. */
  listSessions?: (
    afterId: string | null,
    take: number,
    db: PrismaClient,
  ) => Promise<SessionTokenRow[]>;
  /** Persist re-wrapped tokens, guarded on the prior values. Returns rows
   *  written (0 when a concurrent store raced us out). */
  updateSessionTokens?: (
    row: SessionTokenRow,
    next: { access: string | null; refresh: string | null },
    db: PrismaClient,
  ) => Promise<number>;
  rewrap?: (stored: string) => string;
  keyIdOf?: (stored: string) => string | null;
  targetKeyId?: () => string;
  batchSize?: number;
}

/** How many session rows a pass loads at once (keyset paginated). */
const DEFAULT_SESSION_BACKFILL_BATCH = 200;

async function defaultListSessions(
  afterId: string | null,
  take: number,
  db: PrismaClient,
): Promise<SessionTokenRow[]> {
  return db.session.findMany({
    where: afterId ? { id: { gt: afterId } } : {},
    orderBy: { id: "asc" },
    take,
    select: { id: true, accessToken: true, refreshToken: true },
  });
}

async function defaultUpdateSessionTokens(
  row: SessionTokenRow,
  next: { access: string | null; refresh: string | null },
  db: PrismaClient,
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
  const result = await db.session.updateMany({ where, data });
  return result.count;
}

export interface SessionBackfillResult {
  /** Session rows scanned. */
  scanned: number;
  /** Rows that needed no write (both tokens already under the target key). */
  alreadyCurrent: number;
  /** Rows this sweep re-wrapped and persisted. */
  encrypted: number;
  /** Rows whose guarded update matched nothing because a live request stored
   *  the session first. Not a failure: that write is already current. */
  raced: number;
  /** The key id every token was brought onto. */
  targetKeyId: string;
}

/**
 * Sweep every session row onto the current key. Throws if no key is configured
 * (rewrapSessionToken refuses) rather than reporting a successful no-op.
 */
export async function backfillSessionTokenEncryption(
  db: PrismaClient = prisma,
  deps: SessionBackfillDeps = {},
): Promise<SessionBackfillResult> {
  const listSessions = deps.listSessions ?? defaultListSessions;
  const updateTokens = deps.updateSessionTokens ?? defaultUpdateSessionTokens;
  const rewrap = deps.rewrap ?? rewrapSessionToken;
  const keyIdOf = deps.keyIdOf ?? sessionTokenKeyIdOf;
  const targetKeyId = (deps.targetKeyId ?? currentSessionKeyId)();
  const batch = deps.batchSize ?? DEFAULT_SESSION_BACKFILL_BATCH;

  let scanned = 0;
  let alreadyCurrent = 0;
  let encrypted = 0;
  let raced = 0;
  let cursor: string | null = null;

  for (;;) {
    const rows: SessionTokenRow[] = await listSessions(cursor, batch, db);
    if (rows.length === 0) break;

    for (const row of rows) {
      scanned += 1;
      cursor = row.id;

      // An empty accessToken is how the adapter writes "no token" into a NOT
      // NULL column; there is nothing to protect, and encrypting it would turn
      // a falsy sentinel into a truthy one.
      const nextAccess =
        row.accessToken && keyIdOf(row.accessToken) !== targetKeyId
          ? rewrap(row.accessToken)
          : null;
      const nextRefresh =
        row.refreshToken && keyIdOf(row.refreshToken) !== targetKeyId
          ? rewrap(row.refreshToken)
          : null;

      if (nextAccess === null && nextRefresh === null) {
        alreadyCurrent += 1;
        continue;
      }

      const written = await updateTokens(
        row,
        { access: nextAccess, refresh: nextRefresh },
        db,
      );
      if (written > 0) {
        encrypted += 1;
      } else {
        raced += 1;
      }
    }

    if (rows.length < batch) break;
  }

  return { scanned, alreadyCurrent, encrypted, raced, targetKeyId };
}

export interface SessionEncryptionVerification {
  /** Session rows scanned. */
  total: number;
  /** Rows whose stored tokens are all under targetKeyId AND decrypt cleanly. */
  underTarget: number;
  /** Rows still plaintext, on a previous key, or undecryptable. MUST be 0
   *  before the operator claims the table is encrypted (or retires a key). */
  remaining: number;
  complete: boolean;
}

/**
 * Independent post-backfill gate, the session-table twin of Square's
 * verifyTokensUnderKey. Deliberately DECRYPTS rather than just reading the key
 * id, so a row carrying the right id but corrupt ciphertext still counts as
 * remaining.
 */
export async function verifySessionTokensUnderKey(
  targetKeyId: string = currentSessionKeyId(),
  db: PrismaClient = prisma,
  deps: Pick<SessionBackfillDeps, "listSessions" | "keyIdOf" | "batchSize"> & {
    decrypt?: (stored: string) => string;
  } = {},
): Promise<SessionEncryptionVerification> {
  const listSessions = deps.listSessions ?? defaultListSessions;
  const keyIdOf = deps.keyIdOf ?? sessionTokenKeyIdOf;
  // rewrap as a decrypt-and-verify probe: throws on tamper or a wrong key.
  const decrypt = deps.decrypt ?? rewrapSessionToken;
  const batch = deps.batchSize ?? DEFAULT_SESSION_BACKFILL_BATCH;

  let total = 0;
  let underTarget = 0;
  let cursor: string | null = null;

  for (;;) {
    const rows: SessionTokenRow[] = await listSessions(cursor, batch, db);
    if (rows.length === 0) break;
    for (const row of rows) {
      total += 1;
      cursor = row.id;
      const tokens = [row.accessToken, row.refreshToken].filter(
        (token): token is string => Boolean(token),
      );
      if (tokens.some((token) => keyIdOf(token) !== targetKeyId)) continue;
      try {
        tokens.forEach((token) => decrypt(token));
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
