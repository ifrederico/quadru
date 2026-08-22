// -----------------------------------------------------------------------
// Durable provider-operation ledger (to-do.md P1-1.1).
//
// Every outbound inventory mutation to a provider — Shopify inventorySet/
// AdjustQuantities and inventoryItemUpdate(tracked), and both Square
// inventory/changes/batch-create paths — records its INTENT here and commits
// it BEFORE the mutation leaves the app. This generalizes PendingSquareExport's
// persist-before-external-write pattern (preserve the immutable request and
// replay it, rather than rebuilding it from a mutable watermark) to inventory
// writes, so a crash between the row and the provider write is recoverable.
//
// One row per provider operation, keyed by (provider, idempotencyKey): a replay
// of the same key lands on the same row (attempts incremented) instead of
// duplicating intent. This module only records and finalizes; the retry and
// reconciliation state machine that consumes the ledger is P1-1.2+ and is
// deliberately NOT implemented here. The schema (attempts, a string status with
// room for reconciling/terminal states, reconciliationResult) is shaped so that
// later work needs no further migration.
// -----------------------------------------------------------------------

import crypto from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";

import prisma from "../db.server";
import { describeThrownSync } from "./error-detail";

// Accepts the base client or an interactive-transaction client, mirroring the
// SyncDb alias in shopify/inventory-sync.ts, so a caller can record intent
// inside an enclosing transaction when it has one.
type LedgerDb = PrismaClient | Prisma.TransactionClient;

export type ProviderName = "SHOPIFY" | "SQUARE";

export type ProviderOperationDirection =
  | "SQUARE_TO_SHOPIFY"
  | "SHOPIFY_TO_SQUARE"
  | "RECONCILE"
  // Gift-card balance transfers (gift-card-transfer.ts). Distinct from the
  // inventory directions so operational queries never mix the two flows.
  | "GIFT_CARD_TRANSFER";

// Status vocabulary. status is a String column, so P1-1.3's additions need no
// migration.
//  PENDING       — an attempt is committed/in-flight (pre-outcome).
//  SUCCESS       — a CLEAN provider response confirmed the write (only this).
//  ERROR         — a definitive rejection; nothing landed.
//  RECONCILING   — SENT but the outcome is genuinely UNKNOWN (thrown transport/
//                  timeout, or an unparseable response) OR a verification was
//                  inconclusive. Not a completion; a later reconciliation
//                  (P1-1.4/1.5) resolves it.
//  WAITING_RETRY — an in-flight retryable state (IDEMPOTENCY_CONCURRENT_REQUEST)
//                  strictly persisted before a backoff/resend (P1-1.3).
//  VERIFIED      — the mutation ERRORED but a durable read proved the intended
//                  target is present; distinct from a clean SUCCESS (P1-1.3).
//  INCONSISTENT  — a hard contradiction: IDEMPOTENCY_KEY_PARAMETER_MISMATCH or
//                  an undocumented/unknown code; fail closed (P1-1.3).
//  SUPERSEDED    — IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED verified not-landed → a
//                  fresh-key successor was minted; reconciliationResult.
//                  successorKey links forward (P1-1.3).
export type ProviderOperationStatus =
  | "PENDING"
  | "SUCCESS"
  | "ERROR"
  | "RECONCILING"
  | "WAITING_RETRY"
  | "VERIFIED"
  | "INCONSISTENT"
  | "SUPERSEDED";

/** One item's immutable verification target (to-do.md P1-1.3). Persisted at
 *  CREATE so a PREVIOUS_ATTEMPT_FAILED verification / terminal-redelivery
 *  watermark commit uses the ORIGINAL intended result and link ids, never a
 *  value or entry rebuilt from a moved watermark. */
export interface VerificationItem {
  /** The single VariantLink for this item (batch ops carry per-item ids here
   *  because ProviderOperation.variantLinkId is null for a batch). */
  variantLinkId: string | null;
  /** The PROVIDER inventory identity to verify against — a Shopify inventory
   *  item id for a Shopify write, or a Square variation (catalog_object) id for
   *  a Square write. Interpreted in the target provider's own namespace. */
  inventoryItemId: string;
  /** The PROVIDER location the quantity is verified at — a Shopify location gid
   *  or a Square location id, per the write's provider. */
  locationId: string;
  /** Pre-mutation available: changeFromQuantity (SET) / baseQty (ADJUST) /
   *  null (RECONCILE_SET, no precondition). */
  base: number | null;
  /** Intended ABSOLUTE available after the mutation. */
  target: number;
}

export interface VerificationContext {
  authority: "SET" | "ADJUST" | "RECONCILE_SET";
  items: VerificationItem[];
}

export interface RecordIntentInput {
  provider: ProviderName;
  direction: ProviderOperationDirection;
  /** The specific write kind, e.g. "inventorySetQuantities". */
  operation: string;
  /** The exact provider idempotency key, or a deterministic synthesized key
   *  for a mutation the provider takes none for. */
  idempotencyKey: string;
  /** The upstream delivery/event id that caused this write (webhook delivery,
   *  Square event, or reconcile run id). */
  sourceEventId?: string | null;
  shop: string;
  /** The single VariantLink this targets, or null for a batch spanning many
   *  (their ids live inside requestBody). */
  variantLinkId?: string | null;
  /** Exactly the bytes that will be sent: the Square request-body string, or
   *  JSON.stringify of the Shopify GraphQL variables. Stored verbatim and
   *  hashed so a later retry can prove it reuses byte-equivalent params. */
  requestBody: string;
  /** Immutable verification context (P1-1.3). Written at CREATE, never
   *  overwritten on replay. Only the idempotent-inventory path supplies it. */
  verification?: VerificationContext | null;
  /** On a fresh-key successor, the predecessor's idempotencyKey (P1-1.3). */
  predecessorKey?: string | null;
}

/** The minimum a finalize call needs to find its row again. Returned inside a
 *  ProviderOperationExecution and passed straight back on completion. */
export interface ProviderOperationHandle {
  provider: ProviderName;
  idempotencyKey: string;
}

/**
 * The authoritative execution for one outbound provider mutation, returned by
 * beginProviderOperation. Callers MUST send `idempotencyKey` + `requestBody`
 * from here — never their own rebuilt parameters (P1-1.2). On a retry or
 * redelivery these are the ORIGINAL immutable values loaded from the ledger,
 * so a reused idempotency key always carries byte-equivalent parameters (a
 * mismatch would otherwise be rejected by Shopify's @idempotent framework as
 * IDEMPOTENCY_KEY_PARAMETER_MISMATCH).
 */
export interface ProviderOperationExecution {
  handle: ProviderOperationHandle;
  /** The stored idempotency key to send. */
  idempotencyKey: string;
  /** The exact stored request bytes to send (original on a replay). */
  requestBody: string;
  /** The STORED immutable verification context (to-do.md P1-1.3 / P1-1.4),
   *  written at CREATE and never overwritten on replay — so an ambiguous-outcome
   *  verify reads the ORIGINAL base/target/identity, never a caller's rebuild
   *  from a moved watermark. null when the write recorded none. */
  verification: VerificationContext | null;
  /** True when this key was already recorded by an earlier attempt/delivery
   *  (so requestBody is the loaded original, not the caller's rebuild). */
  isReplay: boolean;
  /** Attempt count after this begin (1 on first, incremented on each replay). */
  attempts: number;
}

// The sendable execution returned by beginIdempotentInventoryOperation. Extends
// the P1-1.2 execution with the STORED immutable verification context + the
// predecessor link, so a caller sends and later verifies from ledger state
// alone (to-do.md P1-1.3).
interface IdempotentInventorySend {
  handle: ProviderOperationHandle;
  idempotencyKey: string;
  requestBody: string;
  verification: VerificationContext | null;
  predecessorKey: string | null;
  isReplay: boolean;
  attempts: number;
}

/**
 * The result of the atomic terminal-aware begin for the Shopify @idempotent
 * set/adjust path (to-do.md P1-1.3). Exactly one of:
 *  - SEND: the row was in a sendable non-terminal state and this call atomically
 *    claimed it (attempt committed) — send the STORED key/body.
 *  - TERMINAL: the row is already terminal (SUCCESS/VERIFIED/ERROR/INCONSISTENT)
 *    — never reopened; no send. verification/reconciliationResult are returned
 *    so a caller can finish a watermark a prior crash left uncommitted.
 *  - FOLLOW_SUCCESSOR: the row is SUPERSEDED — continue its linked successor.
 */
export type IdempotentBeginResult =
  | { kind: "SEND"; execution: IdempotentInventorySend }
  | {
      kind: "TERMINAL";
      status: ProviderOperationStatus;
      verification: VerificationContext | null;
      reconciliationResult: unknown;
    }
  | { kind: "FOLLOW_SUCCESSOR"; successorKey: string };

// Sendable (claimable) vs terminal statuses for the guarded-claim begin.
const SENDABLE_STATUSES = ["PENDING", "RECONCILING", "WAITING_RETRY"] as const;
const TERMINAL_STATUSES: readonly ProviderOperationStatus[] = [
  "SUCCESS",
  "VERIFIED",
  "ERROR",
  "INCONSISTENT",
];

export interface FinalizeInput {
  providerRequestId?: string | null;
  providerResponseId?: string | null;
  error?: string | null;
}

/**
 * Thrown when a provider+idempotencyKey already recorded with one request is
 * reused with a byte-different request. The whole point of the ledger is to
 * replay the ORIGINAL request under a given key, never send a mutated one — so
 * this is a hard, fail-closed error: the caller must NOT perform the outbound
 * mutation, and the original recorded request/body/hash/status is left intact.
 */
export class ProviderOperationParameterMismatchError extends Error {
  readonly provider: ProviderName;
  readonly idempotencyKey: string;

  constructor(provider: ProviderName, idempotencyKey: string) {
    super(
      `Provider operation ${provider}:${idempotencyKey} was reused under the same idempotency key with different parameters; refusing to send a mutated request. The originally recorded request is preserved.`,
    );
    this.name = "ProviderOperationParameterMismatchError";
    this.provider = provider;
    this.idempotencyKey = idempotencyKey;
  }
}

/** Thrown by mintOrLoadSuccessor when the predecessor is ITSELF a successor
 *  (its predecessorKey is set): the one-successor cap forbids a successor chain.
 *  Fail closed BEFORE any write (to-do.md P1-1.3). */
export class ProviderOperationSuccessorCapError extends Error {
  readonly provider: ProviderName;
  readonly idempotencyKey: string;

  constructor(provider: ProviderName, idempotencyKey: string) {
    super(
      `Provider operation ${provider}:${idempotencyKey} is already a successor; refusing to mint a successor of a successor (one-successor cap).`,
    );
    this.name = "ProviderOperationSuccessorCapError";
    this.provider = provider;
    this.idempotencyKey = idempotencyKey;
  }
}

/** Thrown by mintOrLoadSuccessor when the SUPERSEDED claim lost the race — the
 *  predecessor was concurrently finalized to a non-superseded terminal state and
 *  no successor exists to follow. Fail closed: the winner is not overwritten and
 *  no successor IO happens (to-do.md P1-1.3). */
export class ProviderOperationSupersedeClaimLostError extends Error {
  readonly provider: ProviderName;
  readonly idempotencyKey: string;

  constructor(provider: ProviderName, idempotencyKey: string) {
    super(
      `Provider operation ${provider}:${idempotencyKey} could not be superseded — it was concurrently finalized and has no successor to follow.`,
    );
    this.name = "ProviderOperationSupersedeClaimLostError";
    this.provider = provider;
    this.idempotencyKey = idempotencyKey;
  }
}

/** Thrown by the CONDITIONAL transitions (transitionProviderOperation and the
 *  guarded mark* helpers) when the guarded updateMany matched zero rows — the
 *  row was NOT in an allowed-from status, i.e. a concurrent worker already moved
 *  it (typically to a terminal/superseded state). This is a RACE, never an
 *  overwrite: the winner is left intact. The idempotent runner catches ONLY this
 *  and resolves the winner with zero further provider IO; any other error (a real
 *  DB failure) propagates and stops the run (to-do.md P1-1.3). */
export class ProviderOperationTransitionConflictError extends Error {
  readonly provider: ProviderName;
  readonly idempotencyKey: string;
  readonly attempted: ProviderOperationStatus;
  readonly allowedFrom: readonly ProviderOperationStatus[];

  constructor(
    provider: ProviderName,
    idempotencyKey: string,
    attempted: ProviderOperationStatus,
    allowedFrom: readonly ProviderOperationStatus[],
  ) {
    super(
      `Provider operation ${provider}:${idempotencyKey} could not transition to ${attempted} from ${allowedFrom.join("/")} — it was concurrently moved out of the allowed-from state. The winner is left intact.`,
    );
    this.name = "ProviderOperationTransitionConflictError";
    this.provider = provider;
    this.idempotencyKey = idempotencyKey;
    this.attempted = attempted;
    this.allowedFrom = allowedFrom;
  }
}

/** Stable SHA-256 of the serialized request, so a reused idempotency key can be
 *  proven to carry byte-identical params before the mutation is (re)sent. */
export function hashRequestBody(requestBody: string): string {
  return crypto.createHash("sha256").update(requestBody).digest("hex");
}

/** Spec for a CONDITIONAL provider-operation transition. */
interface ConditionalTransitionSpec {
  to: ProviderOperationStatus;
  /** The ONLY current statuses from which this transition may fire. A row in any
   *  other status matches zero rows → ProviderOperationTransitionConflictError. */
  allowedFrom: readonly ProviderOperationStatus[];
  error?: string | null;
  reconciliationResult?: Record<string, unknown>;
  /** true → completedAt = now; false → completedAt = null (an in-flight state). */
  completed: boolean;
}

/**
 * A race-safe CONDITIONAL status transition (to-do.md P1-1.3): a single
 * updateMany guarded on `status IN allowedFrom`, requiring exactly one matched
 * row. Because (provider, idempotencyKey) is unique the guard matches at most one
 * row, so count is 1 (fired) or 0 (a concurrent worker already moved it) — count
 * 0 THROWS ProviderOperationTransitionConflictError and NEVER overwrites the
 * winner. This replaces the unconditional update-by-key that let a late
 * CONCURRENT/AMBIGUOUS marker clobber a committed SUCCESS/VERIFIED/ERROR. The
 * generic best-effort finalizers and the legacy strict markProviderOperation
 * Reconciling (used by the P1-1.2 tracked/Square path) are intentionally NOT
 * changed here — B2b migrates those callers.
 */
async function transitionProviderOperation(
  handle: ProviderOperationHandle,
  spec: ConditionalTransitionSpec,
  extra: Pick<FinalizeInput, "providerRequestId" | "providerResponseId"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  const result = await db.providerOperation.updateMany({
    where: {
      provider: handle.provider,
      idempotencyKey: handle.idempotencyKey,
      status: { in: [...spec.allowedFrom] },
    },
    data: {
      status: spec.to,
      providerRequestId: extra.providerRequestId ?? undefined,
      providerResponseId: extra.providerResponseId ?? undefined,
      error: spec.error ?? null,
      ...(spec.reconciliationResult !== undefined
        ? {
            reconciliationResult:
              spec.reconciliationResult as unknown as Prisma.InputJsonValue,
          }
        : {}),
      completedAt: spec.completed ? new Date() : null,
    },
  });
  if (result.count !== 1) {
    throw new ProviderOperationTransitionConflictError(
      handle.provider,
      handle.idempotencyKey,
      spec.to,
      spec.allowedFrom,
    );
  }
}

/**
 * Durably record — and commit — the intent to perform an outbound provider
 * mutation, and return the AUTHORITATIVE parameters to send (P1-1.2). The
 * caller must send `execution.idempotencyKey` + `execution.requestBody`, never
 * its own rebuilt parameters.
 *
 * - New key: the caller's request is stored and returned unchanged.
 * - Replay/redelivery (a row already exists whose stored body differs, e.g. a
 *   Square adjustment reconstructed with a fresh occurred_at, or a Shopify delta
 *   recomputed from a moved watermark): the ORIGINAL stored body is returned, so
 *   the reused idempotency key carries byte-equivalent parameters. This is
 *   required — Shopify's @idempotent framework rejects a reused key with
 *   different parameters (IDEMPOTENCY_KEY_PARAMETER_MISMATCH), and reusing it
 *   with a recomputed delta would double-apply.
 * - Accidental collision: a differing body whose STABLE intent (operation /
 *   direction / shop / link) also differs is not a legitimate retry — it is a
 *   same-key/different-intent bug, so this throws
 *   ProviderOperationParameterMismatchError (fail closed), leaving the original
 *   request/body/hash/status intact.
 *
 * The stage is an ATOMIC create-or-noop keyed by the unique (provider,
 * idempotencyKey) index: whichever concurrent caller wins the create owns the
 * stored request; every other caller's upsert returns THAT row. The read-then-
 * write TOCTOU and the concurrent-create race are both closed by the index.
 *
 * Throws if the row cannot be staged/committed. Callers MUST treat any throw as
 * "do not send the mutation" (fail closed): an unrecorded — or parameter-mutated
 * — outbound write is exactly what this ledger exists to prevent.
 */
export async function beginProviderOperation(
  input: RecordIntentInput,
  db: LedgerDb = prisma,
): Promise<ProviderOperationExecution> {
  const requestHash = hashRequestBody(input.requestBody);
  const where = {
    provider_idempotencyKey: {
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
    },
  };

  // Stage atomically: create the immutable request if this key is new (attempts
  // 0 — a mismatch must NOT count as an attempt), otherwise leave the stored row
  // untouched (`update: {}` rewrites nothing but @updatedAt) and return it. Read
  // back the AUTHORITATIVE stored fields — these are what a retry/redelivery
  // must send, never the caller's rebuild.
  const staged = await db.providerOperation.upsert({
    where,
    create: {
      provider: input.provider,
      direction: input.direction,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
      sourceEventId: input.sourceEventId ?? null,
      shop: input.shop,
      variantLinkId: input.variantLinkId ?? null,
      requestBody: input.requestBody,
      requestHash,
      // Immutable verification context written at CREATE (to-do.md P1-1.3 /
      // P1-1.4). `update: {}` never overwrites it on a replay, so a later
      // ambiguous-outcome verify reads the ORIGINAL base/target/identity.
      verification: input.verification
        ? (input.verification as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      status: "PENDING",
      attempts: 0,
    },
    update: {},
    select: {
      idempotencyKey: true,
      requestBody: true,
      verification: true,
      operation: true,
      direction: true,
      shop: true,
      variantLinkId: true,
      sourceEventId: true,
      attempts: true,
    },
  });

  // Stable-intent guard on EVERY begin, NOT gated by attempts/isReplay. In the
  // atomic concurrent-create window a second caller's conflict upsert can return
  // the first caller's row while attempts is still 0; the guard must run
  // regardless so a same-key/different-intent collision is rejected before the
  // attempt update and before any provider IO. For a normal new create the
  // staged row is this caller's own, so the comparison is trivially satisfied.
  // The stored request is authoritative; a retry/redelivery of the SAME source
  // event with a rebuilt body still passes (same stable intent) and loads the
  // stored bytes.
  const sameIntent =
    staged.operation === input.operation &&
    staged.direction === input.direction &&
    staged.shop === input.shop &&
    (staged.variantLinkId ?? null) === (input.variantLinkId ?? null) &&
    (staged.sourceEventId ?? null) === (input.sourceEventId ?? null);
  if (!sameIntent) {
    throw new ProviderOperationParameterMismatchError(
      input.provider,
      input.idempotencyKey,
    );
  }

  // Informational only (a pre-existing row this begin did not create); it must
  // NOT gate the correctness guard above.
  const isReplay = staged.attempts > 0;

  // Commit this attempt (before the caller's outbound IO). Reopen to PENDING and
  // count it. Never rewrites requestBody/requestHash — immutable by contract.
  await db.providerOperation.update({
    where,
    data: {
      status: "PENDING",
      attempts: { increment: 1 },
      lastAttemptAt: new Date(),
      error: null,
      completedAt: null,
    },
  });

  return {
    handle: { provider: input.provider, idempotencyKey: staged.idempotencyKey },
    // ALWAYS the stored key + body + verification (loaded from the ledger),
    // never the caller's rebuild — for a new row these equal the input; for a
    // replay they are the ORIGINAL immutable request and verification context.
    idempotencyKey: staged.idempotencyKey,
    requestBody: staged.requestBody,
    verification: (staged.verification as VerificationContext | null) ?? null,
    isReplay,
    attempts: staged.attempts + 1,
  };
}

// The terminal (already-resolved) statuses for the resumable Square/generic
// begin. SUPERSEDED is included so a corrupt/redelivered superseded row never
// re-sends — the Square path never mints successors, so this only fails closed.
const RESUMABLE_TERMINAL_STATUSES: readonly ProviderOperationStatus[] = [
  "SUCCESS",
  "VERIFIED",
  "ERROR",
  "INCONSISTENT",
  "SUPERSEDED",
];

/**
 * The result of a terminal-aware resumable begin (to-do.md P1-1.5). Exactly one
 * of:
 *  - SEND: the row was new or in a still-sendable state and this call reopened
 *    it (attempt committed) — send the STORED key/body.
 *  - TERMINAL: the row is already resolved (SUCCESS/VERIFIED/ERROR/INCONSISTENT/
 *    SUPERSEDED). It is NEVER reopened and NOTHING is re-sent; the STORED body/
 *    verification/reconciliationResult are returned so a caller can COMPLETE a
 *    watermark commit that a prior crash left uncommitted, or fail closed on a
 *    non-landing outcome — all without re-issuing the provider write.
 */
export type ResumableProviderOperationBegin =
  | { kind: "SEND"; execution: ProviderOperationExecution }
  | {
      kind: "TERMINAL";
      status: ProviderOperationStatus;
      requestBody: string;
      verification: VerificationContext | null;
      reconciliationResult: unknown;
      /** Provider response id captured by a clean SUCCESS. Callers use this to
       * finish a local state transition after a crash without re-sending. */
      providerResponseId: string | null;
    };

/**
 * Terminal-aware sibling of beginProviderOperation for the Square/generic path
 * (to-do.md P1-1.5). Identical create-if-absent + stable-intent guard, but it
 * does NOT blindly reopen: a row already in a terminal state resolves to TERMINAL
 * with NO reopen and NO re-send, so a crash BETWEEN a confirmed provider success
 * and the local watermark commit is completed FROM THE LEDGER on the next
 * delivery — the durable SUCCESS row (not the provider's idempotency-key
 * retention window) is what prevents a re-applied delta. Only a still-sendable
 * row (PENDING/RECONCILING/WAITING_RETRY) or a brand-new one commits an attempt
 * and returns SEND, and that reopen is a single conditional write guarded on
 * status: a concurrent worker that finalized the row between our read and our
 * claim makes the claim match zero rows, so we re-read and return the WINNER's
 * terminal resolution instead of resurrecting it to PENDING and re-sending. The
 * in-process per-link mutex in inventory-sync is NOT the serialization point
 * here — this durable row is. The generic beginProviderOperation is intentionally left
 * always-resend for the tracked flip (setting tracked=true is a value-idempotent
 * no-op and must resend until it sticks).
 */
export async function beginResumableProviderOperation(
  input: RecordIntentInput,
  db: LedgerDb = prisma,
): Promise<ResumableProviderOperationBegin> {
  const requestHash = hashRequestBody(input.requestBody);
  const where = {
    provider_idempotencyKey: {
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
    },
  };

  const staged = await db.providerOperation.upsert({
    where,
    create: {
      provider: input.provider,
      direction: input.direction,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
      sourceEventId: input.sourceEventId ?? null,
      shop: input.shop,
      variantLinkId: input.variantLinkId ?? null,
      requestBody: input.requestBody,
      requestHash,
      verification: input.verification
        ? (input.verification as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      status: "PENDING",
      attempts: 0,
    },
    update: {},
    select: {
      status: true,
      idempotencyKey: true,
      requestBody: true,
      verification: true,
      operation: true,
      direction: true,
      shop: true,
      variantLinkId: true,
      sourceEventId: true,
      attempts: true,
      reconciliationResult: true,
      providerResponseId: true,
    },
  });

  // Stable-intent guard on EVERY begin — a same-key/different-intent collision is
  // rejected before any status change or provider IO, exactly as in
  // beginProviderOperation.
  const sameIntent =
    staged.operation === input.operation &&
    staged.direction === input.direction &&
    staged.shop === input.shop &&
    (staged.variantLinkId ?? null) === (input.variantLinkId ?? null) &&
    (staged.sourceEventId ?? null) === (input.sourceEventId ?? null);
  if (!sameIntent) {
    throw new ProviderOperationParameterMismatchError(
      input.provider,
      input.idempotencyKey,
    );
  }

  // Fast path: already resolved when we read it → resume from the STORED
  // outcome with NO reopen and NO send.
  if (
    RESUMABLE_TERMINAL_STATUSES.includes(
      staged.status as ProviderOperationStatus,
    )
  ) {
    return {
      kind: "TERMINAL",
      status: staged.status as ProviderOperationStatus,
      requestBody: staged.requestBody,
      verification: (staged.verification as VerificationContext | null) ?? null,
      reconciliationResult: staged.reconciliationResult ?? null,
      providerResponseId: staged.providerResponseId ?? null,
    };
  }

  // Sendable/new → commit this attempt before the caller's outbound IO, via the
  // SAME atomic guarded claim beginIdempotentInventoryOperation uses. The status
  // read by the upsert above is stale the instant it returns: another delivery of
  // the same idempotency key can finalize the row (SUCCESS/VERIFIED/ERROR/
  // INCONSISTENT/SUPERSEDED) in the window before this write. An UNGUARDED update
  // would overwrite that terminal status back to PENDING and return SEND — the
  // loser would then re-issue a stored Square ADJUSTMENT delta that already
  // landed, which double-applies once Square's own idempotency-key retention has
  // lapsed, and would also destroy the durable SUCCESS row this begin exists to
  // resume from. Guarding on `status IN SENDABLE_STATUSES` makes the loser match
  // zero rows instead. Never rewrites requestBody/requestHash — immutable by
  // contract.
  const isReplay = staged.attempts > 0;
  const claimed = await db.providerOperation.updateMany({
    where: {
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
      status: { in: [...SENDABLE_STATUSES] },
    },
    data: {
      status: "PENDING",
      attempts: { increment: 1 },
      lastAttemptAt: new Date(),
      error: null,
      completedAt: null,
    },
  });

  if (claimed.count !== 1) {
    // Lost the claim: a concurrent worker moved the row out of every sendable
    // state between the upsert read and this write. Re-read and resolve the
    // WINNER's current state with ZERO provider IO — never our stale read.
    const winner = await db.providerOperation.findUnique({
      where,
      select: {
        status: true,
        requestBody: true,
        verification: true,
        reconciliationResult: true,
        providerResponseId: true,
      },
    });
    // Fail closed: an absent row, or one somehow still sendable after our
    // guarded claim matched nothing, resolves as a non-send TERMINAL. The Square
    // caller only commits a watermark for SUCCESS/VERIFIED, so anything else
    // sends nothing and advances nothing.
    return {
      kind: "TERMINAL",
      status: (winner?.status as ProviderOperationStatus) ?? "RECONCILING",
      requestBody: winner?.requestBody ?? staged.requestBody,
      verification:
        (winner?.verification as VerificationContext | null) ?? null,
      reconciliationResult: winner?.reconciliationResult ?? null,
      providerResponseId: winner?.providerResponseId ?? null,
    };
  }

  return {
    kind: "SEND",
    execution: {
      handle: {
        provider: input.provider,
        idempotencyKey: staged.idempotencyKey,
      },
      idempotencyKey: staged.idempotencyKey,
      requestBody: staged.requestBody,
      verification: (staged.verification as VerificationContext | null) ?? null,
      isReplay,
      attempts: staged.attempts + 1,
    },
  };
}

/** Map a stored row that is NOT sendable (terminal or superseded) to its begin
 *  result; returns null when the row is still sendable and must be claimed. */
function resolveNonSendableRow(row: {
  status: string;
  verification?: Prisma.JsonValue | null;
  reconciliationResult?: Prisma.JsonValue | null;
}): IdempotentBeginResult | null {
  if (TERMINAL_STATUSES.includes(row.status as ProviderOperationStatus)) {
    return {
      kind: "TERMINAL",
      status: row.status as ProviderOperationStatus,
      verification: (row.verification as VerificationContext | null) ?? null,
      reconciliationResult: row.reconciliationResult ?? null,
    };
  }
  if (row.status === "SUPERSEDED") {
    const successorKey = (
      row.reconciliationResult as { successorKey?: string } | null
    )?.successorKey;
    if (successorKey) return { kind: "FOLLOW_SUCCESSOR", successorKey };
    // SUPERSEDED with no successorKey is a corrupt/incomplete record → fail
    // closed as terminal so no provider IO happens.
    return {
      kind: "TERMINAL",
      status: "SUPERSEDED",
      verification: (row.verification as VerificationContext | null) ?? null,
      reconciliationResult: row.reconciliationResult ?? null,
    };
  }
  return null;
}

/**
 * Atomic, terminal-aware begin for the Shopify @idempotent set/adjust path
 * (to-do.md P1-1.3). Unlike the generic beginProviderOperation (which always
 * reopens and is kept unchanged for tracked/Square), this NEVER reopens a
 * terminal/superseded row: the reopen is a single conditional write guarded on
 * status, so a concurrent worker that finalized the row between our read and our
 * claim causes our claim to match zero rows — we then re-read and return the
 * winner's terminal/superseded resolution with ZERO provider IO.
 *
 * Returns SEND (claimed a sendable row — send the STORED key/body/verification),
 * TERMINAL (already SUCCESS/VERIFIED/ERROR/INCONSISTENT — no send), or
 * FOLLOW_SUCCESSOR (SUPERSEDED — continue the linked successor). Two concurrent
 * callers that both legitimately SEND the same non-terminal key are acceptable:
 * Shopify's @idempotent framework dedupes them.
 */
export async function beginIdempotentInventoryOperation(
  input: RecordIntentInput,
  db: LedgerDb = prisma,
): Promise<IdempotentBeginResult> {
  const requestHash = hashRequestBody(input.requestBody);
  const where = {
    provider_idempotencyKey: {
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
    },
  };

  // 1. Create-if-absent and read the CURRENT state. `update: {}` never mutates
  //    an existing row's status — a terminal/superseded row is left intact.
  const staged = await db.providerOperation.upsert({
    where,
    create: {
      provider: input.provider,
      direction: input.direction,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
      sourceEventId: input.sourceEventId ?? null,
      shop: input.shop,
      variantLinkId: input.variantLinkId ?? null,
      requestBody: input.requestBody,
      requestHash,
      verification: input.verification
        ? (input.verification as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      predecessorKey: input.predecessorKey ?? null,
      status: "PENDING",
      attempts: 0,
    },
    update: {},
    select: {
      status: true,
      attempts: true,
      idempotencyKey: true,
      requestBody: true,
      verification: true,
      predecessorKey: true,
      operation: true,
      direction: true,
      shop: true,
      variantLinkId: true,
      sourceEventId: true,
      reconciliationResult: true,
    },
  });

  // 2. Immutable-intent guard — before any status change. Includes
  //    predecessorKey so a successor's begin can never collide with a
  //    differently-parented row under the same key.
  const sameIntent =
    staged.operation === input.operation &&
    staged.direction === input.direction &&
    staged.shop === input.shop &&
    (staged.variantLinkId ?? null) === (input.variantLinkId ?? null) &&
    (staged.sourceEventId ?? null) === (input.sourceEventId ?? null) &&
    (staged.predecessorKey ?? null) === (input.predecessorKey ?? null);
  if (!sameIntent) {
    throw new ProviderOperationParameterMismatchError(
      input.provider,
      input.idempotencyKey,
    );
  }

  // 3. Fast path: a definitely terminal/superseded row is never reopened.
  const fromStaged = resolveNonSendableRow(staged);
  if (fromStaged) return fromStaged;

  // 4. ATOMIC guarded claim: reopen (PENDING) + increment attempts ONLY IF the
  //    row is still in a sendable state. This is the serialization point.
  const claimed = await db.providerOperation.updateMany({
    where: {
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
      status: { in: [...SENDABLE_STATUSES] },
    },
    data: {
      status: "PENDING",
      attempts: { increment: 1 },
      lastAttemptAt: new Date(),
      error: null,
      completedAt: null,
    },
  });

  if (claimed.count === 1) {
    return {
      kind: "SEND",
      execution: {
        handle: {
          provider: input.provider,
          idempotencyKey: staged.idempotencyKey,
        },
        idempotencyKey: staged.idempotencyKey,
        requestBody: staged.requestBody,
        verification:
          (staged.verification as VerificationContext | null) ?? null,
        predecessorKey: staged.predecessorKey,
        isReplay: staged.attempts > 0,
        attempts: staged.attempts + 1,
      },
    };
  }

  // 5. Lost the claim: a concurrent worker moved the row terminal/superseded
  //    between steps 1 and 4. Re-read and resolve the winner's CURRENT state.
  const winner = await db.providerOperation.findUnique({
    where,
    select: { status: true, verification: true, reconciliationResult: true },
  });
  const fromWinner = winner ? resolveNonSendableRow(winner) : null;
  if (fromWinner) return fromWinner;
  // Fail closed: an absent/unexpected state after losing the claim → treat as a
  // non-send terminal so no provider IO happens.
  return {
    kind: "TERMINAL",
    status: (winner?.status as ProviderOperationStatus) ?? "RECONCILING",
    verification: (winner?.verification as VerificationContext | null) ?? null,
    reconciliationResult: winner?.reconciliationResult ?? null,
  };
}

/** The result of mintOrLoadSuccessor. */
export interface SuccessorRef {
  successorKey: string;
  /** true if this call minted the successor; false if it loaded an existing one
   *  (another worker won the single-successor race). */
  minted: boolean;
}

// A predecessor may only be SUPERSEDED from a non-terminal, still-in-flight
// state. Guarding on these (never SUCCESS/VERIFIED/ERROR/INCONSISTENT) is what
// prevents a concurrent finalizer from being overwritten to SUPERSEDED.
const SUPERSEDABLE_PREDECESSOR_STATUSES = ["PENDING", "RECONCILING"] as const;

/**
 * Atomically SUPERSEDE a predecessor and stage its single fresh-key successor in
 * ONE interactive transaction (to-do.md P1-1.3), BEFORE any successor provider
 * IO. Two guards enforce the one-successor cap and never clobber a winner:
 *  - Input guard: a predecessor that is ITSELF a successor (predecessorKey set)
 *    is refused BEFORE any write (no successor chain).
 *  - Conditional claim: the predecessor is superseded only via updateMany guarded
 *    on `predecessorKey: null` AND a supersedable status, requiring count===1.
 *    A concurrent SUCCESS/VERIFIED/ERROR/INCONSISTENT finalizer (or an already-
 *    superseded row) makes the claim match zero rows → abort; after rollback we
 *    follow the already-existing unique successor, or fail closed if none exists
 *    (the winner is left untouched). `@@unique([provider, predecessorKey])` is a
 *    second backstop: a losing create hits P2002 and loads the winner.
 *
 * The successor keeps the predecessor's sourceEventId + immutable verification
 * context; `buildSuccessorBody(successorKey)` re-serializes the stored request
 * with the successor's fresh idempotency key (same immutable input/delta) —
 * required because PREVIOUS_ATTEMPT_FAILED means the previous key is burned.
 */
export async function mintOrLoadSuccessor(
  predecessor: {
    provider: ProviderName;
    idempotencyKey: string;
    direction: ProviderOperationDirection;
    operation: string;
    shop: string;
    variantLinkId: string | null;
    sourceEventId: string | null;
    verification: VerificationContext | null;
    /** The predecessor's own predecessorKey — MUST be null; a successor cannot
     *  mint another (one-successor cap). Authoritative, from the ledger row. */
    predecessorKey: string | null;
  },
  buildSuccessorBody: (successorKey: string) => string,
  decision: Record<string, unknown>,
  db: PrismaClient = prisma,
): Promise<SuccessorRef> {
  // One-successor cap — refuse a successor-of-a-successor BEFORE any write.
  if (predecessor.predecessorKey != null) {
    throw new ProviderOperationSuccessorCapError(
      predecessor.provider,
      predecessor.idempotencyKey,
    );
  }

  const successorKey = crypto.randomUUID();
  const successorBody = buildSuccessorBody(successorKey);
  const successorHash = hashRequestBody(successorBody);
  const verificationInput: Prisma.InputJsonValue | typeof Prisma.DbNull =
    predecessor.verification
      ? (predecessor.verification as unknown as Prisma.InputJsonValue)
      : Prisma.DbNull;

  const loadExistingSuccessor = async (): Promise<SuccessorRef | null> => {
    const existing = await db.providerOperation.findFirst({
      where: {
        provider: predecessor.provider,
        predecessorKey: predecessor.idempotencyKey,
      },
      select: { idempotencyKey: true },
    });
    return existing
      ? { successorKey: existing.idempotencyKey, minted: false }
      : null;
  };

  try {
    return await db.$transaction(async (tx): Promise<SuccessorRef> => {
      // Conditional claim: supersede ONLY an ORIGINAL predecessor (predecessorKey
      // null) still in a supersedable state. Never overwrites a concurrent
      // terminal finalizer, and re-enforces the cap at the DB level.
      const claimed = await tx.providerOperation.updateMany({
        where: {
          provider: predecessor.provider,
          idempotencyKey: predecessor.idempotencyKey,
          predecessorKey: null,
          status: { in: [...SUPERSEDABLE_PREDECESSOR_STATUSES] },
        },
        data: {
          status: "SUPERSEDED",
          reconciliationResult: {
            ...decision,
            successorKey,
          } as unknown as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
      });
      if (claimed.count !== 1) {
        // A concurrent finalizer/superseder won — abort (rollback) and resolve
        // outside the transaction so we never overwrite the winner.
        throw new ProviderOperationSupersedeClaimLostError(
          predecessor.provider,
          predecessor.idempotencyKey,
        );
      }
      await tx.providerOperation.create({
        data: {
          provider: predecessor.provider,
          idempotencyKey: successorKey,
          predecessorKey: predecessor.idempotencyKey,
          direction: predecessor.direction,
          operation: predecessor.operation,
          shop: predecessor.shop,
          variantLinkId: predecessor.variantLinkId,
          sourceEventId: predecessor.sourceEventId,
          requestBody: successorBody,
          requestHash: successorHash,
          verification: verificationInput,
          status: "PENDING",
          attempts: 0,
        },
      });
      return { successorKey, minted: true };
    });
  } catch (error) {
    const claimLost = error instanceof ProviderOperationSupersedeClaimLostError;
    const uniqueRace =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002";
    if (claimLost || uniqueRace) {
      // Rollback is done. Follow the already-existing unique successor if there
      // is one; otherwise fail closed — a concurrent terminal finalizer (not a
      // superseder) won, so there is no successor and the winner is untouched.
      const existing = await loadExistingSuccessor();
      if (existing) return existing;
      throw new ProviderOperationSupersedeClaimLostError(
        predecessor.provider,
        predecessor.idempotencyKey,
      );
    }
    // Any other failure → propagate; nothing was superseded, no successor IO.
    throw error;
  }
}

async function finalize(
  handle: ProviderOperationHandle,
  status: ProviderOperationStatus,
  extra: FinalizeInput,
  db: LedgerDb,
): Promise<void> {
  // Best-effort by design: the durability guarantee is the committed intent
  // row, not this terminal stamp. If the update fails the row simply stays
  // PENDING for a later reconciliation to resolve — never turn a completed
  // provider write into a thrown error back at the call site.
  try {
    await db.providerOperation.update({
      where: {
        provider_idempotencyKey: {
          provider: handle.provider,
          idempotencyKey: handle.idempotencyKey,
        },
      },
      data: {
        status,
        // undefined leaves the column unchanged; null would clear it.
        providerRequestId: extra.providerRequestId ?? undefined,
        providerResponseId: extra.providerResponseId ?? undefined,
        error: extra.error ?? null,
        // RECONCILING / WAITING_RETRY are "sent, outcome not final" — NOT a
        // completion, so they keep completedAt null for a later reconciliation
        // or retry to resolve.
        completedAt:
          status === "RECONCILING" || status === "WAITING_RETRY"
            ? null
            : new Date(),
      },
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "provider-ledger",
        level: "error",
        event: "finalize-failed",
        provider: handle.provider,
        // The idempotency key is app-minted and carries no merchant data; it is
        // the only handle an operator has for finding the stranded row.
        idempotencyKey: handle.idempotencyKey,
        message: describeThrownSync(error),
        // describeThrownSync answers "what went wrong"; only the stack answers
        // "where". Omitted for a non-Error (a bare Response, say), where there
        // is none — JSON.stringify drops the undefined and the field simply is
        // not on the line.
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
  }
}

/** Mark a recorded operation SUCCESS once the provider confirmed the write.
 *  Best-effort (swallows) — tracked/Square keep this. */
export async function finalizeProviderOperationSuccess(
  handle: ProviderOperationHandle,
  extra: FinalizeInput = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await finalize(handle, "SUCCESS", extra, db);
}

/** STRICT, CONDITIONAL SUCCESS transition (to-do.md P1-1.3): a clean provider
 *  response confirmed the write. Fires ONLY from PENDING (a claimed, in-flight
 *  attempt), so it can never overwrite a concurrent worker's committed terminal
 *  state. PROPAGATES on a real failure; throws ProviderOperationTransitionConflict
 *  Error when the row is no longer PENDING (a race) — the runner then resolves the
 *  winner. */
export async function markProviderOperationSuccess(
  handle: ProviderOperationHandle,
  extra: FinalizeInput = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "SUCCESS",
      allowedFrom: ["PENDING"],
      error: extra.error ?? null,
      completed: true,
    },
    extra,
    db,
  );
}

/** Mark a recorded operation ERROR when the provider gave a DEFINITIVE failure
 *  (a parsed provider response that rejected the write). Ambiguous outcomes use
 *  finalizeProviderOperationReconciling instead. Best-effort (swallows) —
 *  tracked/Square keep this. */
export async function finalizeProviderOperationError(
  handle: ProviderOperationHandle,
  error: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await finalize(handle, "ERROR", { ...extra, error }, db);
}

/** STRICT, CONDITIONAL ERROR transition (to-do.md P1-1.3): a definitive rejection
 *  (a definitive transport failure or a definitive userError code). Fires ONLY
 *  from PENDING, so it never overwrites a concurrent winner; nothing landed, and
 *  the caller must NOT advance a watermark. Throws a conflict when the row is no
 *  longer PENDING. CAS_STALE has its own helper so its identity is replayable. */
export async function markProviderOperationError(
  handle: ProviderOperationHandle,
  error: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    { to: "ERROR", allowedFrom: ["PENDING"], error, completed: true },
    extra,
    db,
  );
}

/** reconciliationResult.outcome marker persisted ATOMICALLY with a CAS_STALE
 *  ERROR (to-do.md P1-1.3). A crash/redelivery reads this — NEVER the message/
 *  error text — to replay the CAS_STALE identity so the caller can still split
 *  the batch. A generic ERROR carries no such marker. */
export const PROVIDER_OPERATION_OUTCOME_CAS_STALE = "CAS_STALE";

/** STRICT, CONDITIONAL CAS_STALE terminal (to-do.md P1-1.3): CHANGE_FROM_QUANTITY
 *  _STALE is a definitive ERROR (nothing landed under the compare precondition),
 *  but its CAS identity is persisted in reconciliationResult.outcome ATOMICALLY
 *  with the ERROR — so a crash after this commit but before the caller splits the
 *  batch replays CAS_STALE, not a generic ERROR. Fires ONLY from PENDING. */
export async function markProviderOperationCasStale(
  handle: ProviderOperationHandle,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "ERROR",
      allowedFrom: ["PENDING"],
      error: "CHANGE_FROM_QUANTITY_STALE",
      reconciliationResult: { outcome: PROVIDER_OPERATION_OUTCOME_CAS_STALE },
      completed: true,
    },
    extra,
    db,
  );
}

/** Best-effort TERMINAL RECONCILING: the mutation was SENT but its outcome is
 *  genuinely unknown (a thrown transport/timeout, or a response that could not
 *  be parsed after the request went out — NOT an ordinary non-2xx, which is a
 *  definitive ERROR). Not a completion; a later reconciliation (P1-1.4) re-reads
 *  the provider to resolve it. Best-effort like the other finalizers: use only
 *  when no further provider IO follows. For the STRICT transition that must gate
 *  a retry, use markProviderOperationReconciling. */
export async function finalizeProviderOperationReconciling(
  handle: ProviderOperationHandle,
  reason: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await finalize(handle, "RECONCILING", { ...extra, error: reason }, db);
}

/** STRICT RECONCILING transition — the durable ambiguous-state checkpoint that
 *  must be committed immediately after an ambiguous send, BEFORE any retry.
 *  Unlike finalizeProviderOperationReconciling it does NOT swallow failures: if
 *  the update cannot be committed it throws, so the caller can guarantee no
 *  further provider IO happens when the ambiguous state can't be recorded. */
export async function markProviderOperationReconciling(
  handle: ProviderOperationHandle,
  reason: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await db.providerOperation.update({
    where: {
      provider_idempotencyKey: {
        provider: handle.provider,
        idempotencyKey: handle.idempotencyKey,
      },
    },
    data: {
      status: "RECONCILING",
      providerRequestId: extra.providerRequestId ?? undefined,
      providerResponseId: extra.providerResponseId ?? undefined,
      error: reason,
      completedAt: null,
    },
  });
}

/** STRICT, CONDITIONAL WAITING_RETRY transition (to-do.md P1-1.3): the in-flight
 *  state for a retryable IDEMPOTENCY_CONCURRENT_REQUEST, committed BEFORE a
 *  backoff/resend. Fires ONLY from PENDING — if a concurrent worker already
 *  finalized the row, this throws a conflict (the runner resolves the winner and
 *  does NOT sleep/resend) instead of clobbering the winner back to sendable. */
export async function markProviderOperationWaitingRetry(
  handle: ProviderOperationHandle,
  reason: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "WAITING_RETRY",
      allowedFrom: ["PENDING"],
      error: reason,
      completed: false,
    },
    extra,
    db,
  );
}

/** STRICT, CONDITIONAL RECONCILING transition for the P1-1.3 runner: the durable
 *  ambiguous/checkpoint state committed BEFORE any same-key retry or verification.
 *  Fires ONLY from PENDING, so a late AMBIGUOUS marker can never clobber a
 *  concurrent worker's committed terminal state; a conflict throw tells the runner
 *  to resolve the winner (no resend). This is the RACE-SAFE sibling of the legacy
 *  unconditional markProviderOperationReconciling, which the P1-1.2 tracked/Square
 *  path still uses and B2b will migrate. */
export async function markProviderOperationReconcilingGuarded(
  handle: ProviderOperationHandle,
  reason: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "RECONCILING",
      allowedFrom: ["PENDING"],
      error: reason,
      completed: false,
    },
    extra,
    db,
  );
}

/** STRICT, CONDITIONAL VERIFIED transition (to-do.md P1-1.3): the mutation ERRORED
 *  but a durable read proved the intended target is present. Distinct from SUCCESS
 *  (only a clean provider response is SUCCESS). Fires ONLY from RECONCILING — the
 *  runner writes its RECONCILING checkpoint first, so VERIFIED here can never
 *  overwrite a concurrent worker that finalized the row some other way. A caller
 *  may advance a watermark on VERIFIED, but only after this commits; a conflict
 *  throw means a race and the runner resolves the winner instead. */
export async function finalizeProviderOperationVerified(
  handle: ProviderOperationHandle,
  reconciliationResult: Record<string, unknown>,
  extra: FinalizeInput = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "VERIFIED",
      allowedFrom: ["RECONCILING"],
      error: extra.error ?? null,
      reconciliationResult,
      completed: true,
    },
    extra,
    db,
  );
}

/** STRICT, CONDITIONAL INCONSISTENT transition (to-do.md P1-1.3): a hard
 *  contradiction (IDEMPOTENCY_KEY_PARAMETER_MISMATCH or an undocumented/unknown
 *  code). Fires ONLY from PENDING, so it never overwrites a concurrent winner;
 *  fail closed, no watermark. Throws a conflict when the row is no longer
 *  PENDING. */
export async function markProviderOperationInconsistent(
  handle: ProviderOperationHandle,
  reason: string,
  extra: Omit<FinalizeInput, "error"> = {},
  db: LedgerDb = prisma,
): Promise<void> {
  await transitionProviderOperation(
    handle,
    {
      to: "INCONSISTENT",
      allowedFrom: ["PENDING"],
      error: reason,
      completed: true,
    },
    extra,
    db,
  );
}

/** The stored, authoritative intent for one ledger row, shaped so it can be fed
 *  straight back into beginIdempotentInventoryOperation to CONTINUE it (to-do.md
 *  P1-1.3). Used to follow a durable successor (SUPERSEDED / PREVIOUS_FAILED mint)
 *  by its provider+key without the caller rebuilding any request. */
export interface StoredProviderIntent extends RecordIntentInput {
  status: ProviderOperationStatus;
  reconciliationResult: unknown;
}

/** Load a row's stored intent by (provider, idempotencyKey); null if absent.
 *  Returns the ORIGINAL immutable request/verification/predecessor link — never
 *  a rebuild — so a successor is followed from durable state alone. */
export async function loadProviderOperationIntent(
  provider: ProviderName,
  idempotencyKey: string,
  db: LedgerDb = prisma,
): Promise<StoredProviderIntent | null> {
  const row = await db.providerOperation.findUnique({
    where: { provider_idempotencyKey: { provider, idempotencyKey } },
    select: {
      provider: true,
      direction: true,
      operation: true,
      idempotencyKey: true,
      sourceEventId: true,
      shop: true,
      variantLinkId: true,
      requestBody: true,
      verification: true,
      predecessorKey: true,
      status: true,
      reconciliationResult: true,
    },
  });
  if (!row) return null;
  return {
    provider: row.provider as ProviderName,
    direction: row.direction as ProviderOperationDirection,
    operation: row.operation,
    idempotencyKey: row.idempotencyKey,
    sourceEventId: row.sourceEventId ?? null,
    shop: row.shop,
    variantLinkId: row.variantLinkId ?? null,
    requestBody: row.requestBody,
    verification: (row.verification as VerificationContext | null) ?? null,
    predecessorKey: row.predecessorKey ?? null,
    status: row.status as ProviderOperationStatus,
    reconciliationResult: row.reconciliationResult ?? null,
  };
}
