// -----------------------------------------------------------------------
// runIdempotentInventoryMutation — the ledger-backed state machine for the
// Shopify @idempotent inventorySet/AdjustQuantities path (to-do.md P1-1.3,
// checkpoint B2a).
//
// This replaces the old substring-driven isShopifyIdempotentReplay flow with an
// explicit, durable machine built on the checkpoint-A ledger and the accepted
// B1 classifier. It is STANDALONE and injected: the pure send, the provider
// verification read, the successor-body key replacement, and the sleeper are all
// passed in, so it has ZERO production callers here — B2b wires it into
// inventory-sync.ts. Nothing in this module opens inventory-sync.ts.
//
// Guarantees:
//  - SHOPIFY-only, invariant-checked: a non-SHOPIFY provider or an unsupported
//    operation fails closed with no send, and a followed successor must preserve
//    provider/operation/direction/shop/sourceEventId/variantLinkId and its
//    predecessor link — any drift fails closed with zero provider IO. Each send
//    is classified with the CURRENT validated operation, never a stale one.
//  - Terminal-aware begin: a crash-after-success redelivery returns the stored
//    result with NO send; a stale pre-read that lost a terminal race sends zero.
//  - Only a CLEAN response is SUCCESS. A definitive transport/userError is ERROR.
//    PARAMETER_MISMATCH/unknown is INCONSISTENT. CAS_STALE is a definitive ERROR
//    whose CAS identity is persisted (reconciliationResult.outcome) so a crash/
//    redelivery replays CAS_STALE for the caller to split. None of ERROR/
//    INCONSISTENT/CAS_STALE/RECONCILING authorizes a watermark.
//  - Every ledger transition is CONDITIONAL (guarded on an allowed-from status)
//    and committed BEFORE the next side effect. A concurrent worker that already
//    committed a terminal/superseded state makes our transition match zero rows;
//    we catch ONLY that conflict and resolve the winner by READING durable state
//    with ZERO further provider IO (no clobber, no resend, no successor send, no
//    sleep, no verify). A real DB error propagates and stops the run.
//  - Retries/verifications resend/verify the SAME stored key/body and the SAME
//    stored verification target; nothing is rebuilt from a moved watermark.
//  - One-successor cap: a PREVIOUS_ATTEMPT_FAILED that proves not-landed mints at
//    most one fresh-key successor and follows it exactly once; a successor may
//    never mint another.
// -----------------------------------------------------------------------

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import {
  beginIdempotentInventoryOperation,
  finalizeProviderOperationVerified,
  loadProviderOperationIntent,
  markProviderOperationCasStale,
  markProviderOperationError,
  markProviderOperationInconsistent,
  markProviderOperationReconcilingGuarded,
  markProviderOperationSuccess,
  markProviderOperationWaitingRetry,
  mintOrLoadSuccessor,
  PROVIDER_OPERATION_OUTCOME_CAS_STALE,
  ProviderOperationSupersedeClaimLostError,
  ProviderOperationTransitionConflictError,
  type ProviderOperationHandle,
  type ProviderOperationStatus,
  type RecordIntentInput,
  type VerificationContext,
  type VerificationItem,
} from "../provider-operation-ledger";
import {
  classifyShopifyInventoryUserErrors,
  type ShopifyInventoryOperation,
  type ShopifyUserErrorLike,
} from "./inventory-idempotency";

/** The raw outcome of one injected send of a STORED (key, body). Transport-level
 *  classification (definitive vs ambiguous) is the send's job — this module only
 *  classifies userError CODES (B1). */
export type InventorySendResult =
  | {
      /** A parsed provider response. An empty userErrors array is a clean success. */
      kind: "USER_ERRORS";
      userErrors: ShopifyUserErrorLike[];
      providerRequestId?: string | null;
      providerResponseId?: string | null;
    }
  | {
      /** A definitive transport rejection (e.g. a non-2xx that definitively did
       *  not apply) — nothing landed. */
      kind: "DEFINITIVE";
      reason: string;
      providerRequestId?: string | null;
    }
  | {
      /** A thrown transport/timeout, or an unparseable response after the request
       *  went out: the outcome is genuinely UNKNOWN. Preserves P1-1.2. */
      kind: "AMBIGUOUS";
      reason: string;
    }
  | {
      /** A pre-IO LOCAL inconsistency: the adapter found the STORED body corrupt/
       *  mismatched (or its key != the supplied key) BEFORE any provider IO.
       *  Nothing was sent and a resend cannot help, so this is NOT ambiguous — the
       *  runner marks the row INCONSISTENT with zero retry/watermark/provider IO. */
      kind: "LOCAL_INCONSISTENT";
      reason: string;
    };

/** The injected provider verification read. `actual[i]` is the CURRENT absolute
 *  available for `items[i]`, or null if that item could not be read (not-found).
 *  READ_FAILED means the whole read failed. */
export type VerificationReadResult =
  | { kind: "READ"; actual: Array<number | null> }
  | { kind: "READ_FAILED"; reason: string };

export interface IdempotentRunnerDeps {
  /** Perform the actual provider mutation with the STORED key/body. */
  send: (
    idempotencyKey: string,
    requestBody: string,
  ) => Promise<InventorySendResult>;
  /** Read the provider's current absolute available for each stored item. */
  verify: (items: VerificationItem[]) => Promise<VerificationReadResult>;
  /** Re-serialize the STORED body with only the idempotency key replaced (the
   *  previous key is burned after PREVIOUS_ATTEMPT_FAILED). */
  replaceBodyKey: (storedBody: string, newKey: string) => string;
  /** Injected sleeper (fake in tests) for the bounded CONCURRENT backoff. */
  sleep: (ms: number) => Promise<void>;
  /** CONCURRENT backoff schedule in ms; its length is the max extra sends.
   *  Default [250, 500] → exactly 2 extra sends, total wait 750ms (<1s). */
  concurrentBackoffMs?: number[];
  /** Max total sends that may return AMBIGUOUS before stopping (default 2). */
  maxAmbiguousSends?: number;
  db?: PrismaClient;
}

/** The typed resolution. Only MUTATION_SUCCESS and VERIFIED_TARGET (both with
 *  ledgerCommitted true) set authorizesWatermark true; nothing else may advance a
 *  watermark. ledgerCommitted is false only for RECONCILING (not a completion). */
export type IdempotentInventoryResolution =
  | {
      kind: "MUTATION_SUCCESS";
      ledgerCommitted: true;
      authorizesWatermark: true;
      verificationItems: VerificationItem[];
    }
  | {
      kind: "VERIFIED_TARGET";
      ledgerCommitted: true;
      authorizesWatermark: true;
      verificationItems: VerificationItem[];
    }
  | {
      kind: "DEFINITIVE_ERROR";
      ledgerCommitted: true;
      authorizesWatermark: false;
      reason: string;
      userErrors: ShopifyUserErrorLike[];
    }
  | {
      kind: "INCONSISTENT";
      ledgerCommitted: true;
      authorizesWatermark: false;
      reason: string;
      userErrors: ShopifyUserErrorLike[];
    }
  | {
      kind: "CAS_STALE";
      ledgerCommitted: true;
      authorizesWatermark: false;
      verificationItems: VerificationItem[];
      userErrors: ShopifyUserErrorLike[];
    }
  | {
      kind: "RECONCILING";
      ledgerCommitted: false;
      authorizesWatermark: false;
      reason: string;
    };

const DEFAULT_CONCURRENT_BACKOFF_MS = [250, 500];
const DEFAULT_MAX_AMBIGUOUS_SENDS = 2;
// A generous backstop against an unforeseen loop; the real bounds are the
// concurrent/ambiguous counters and the one-successor cap below.
const MAX_STEPS = 16;
// The actual one-successor bound: a run follows at most ONE successor hop — a
// fresh PREVIOUS_FAILED mint, OR an original-SUPERSEDED redelivery following its
// existing successor exactly once. A successor (predecessorKey set) can never
// mint another, so there is no second legitimate hop.
const MAX_FOLLOWS = 1;

function toShopifyOperation(
  operation: string,
): ShopifyInventoryOperation | null {
  return operation === "inventorySetQuantities" ||
    operation === "inventoryAdjustQuantities"
    ? operation
    : null;
}

function reconciling(reason: string): IdempotentInventoryResolution {
  return {
    kind: "RECONCILING",
    ledgerCommitted: false,
    authorizesWatermark: false,
    reason,
  };
}

function items(ctx: VerificationContext | null | undefined): VerificationItem[] {
  return ctx?.items ?? [];
}

function isCasStale(reconciliationResult: unknown): boolean {
  return (
    (reconciliationResult as { outcome?: string } | null)?.outcome ===
    PROVIDER_OPERATION_OUTCOME_CAS_STALE
  );
}

/** Map an already-committed terminal status to its resolution; null when the
 *  status is not one of the four completed terminals (SUCCESS/VERIFIED/ERROR/
 *  INCONSISTENT). ERROR replays as CAS_STALE when the stored outcome marker says
 *  so (never inferred from message/error text). Shared by the begin fast-path and
 *  the conflict resolver so a crash/redelivery maps identically. */
function terminalResolution(
  status: ProviderOperationStatus,
  verification: VerificationContext | null | undefined,
  reconciliationResult: unknown,
): IdempotentInventoryResolution | null {
  switch (status) {
    case "SUCCESS":
      return {
        kind: "MUTATION_SUCCESS",
        ledgerCommitted: true,
        authorizesWatermark: true,
        verificationItems: items(verification),
      };
    case "VERIFIED":
      return {
        kind: "VERIFIED_TARGET",
        ledgerCommitted: true,
        authorizesWatermark: true,
        verificationItems: items(verification),
      };
    case "ERROR":
      if (isCasStale(reconciliationResult)) {
        return {
          kind: "CAS_STALE",
          ledgerCommitted: true,
          authorizesWatermark: false,
          verificationItems: items(verification),
          userErrors: [],
        };
      }
      return {
        kind: "DEFINITIVE_ERROR",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: "already ERROR",
        userErrors: [],
      };
    case "INCONSISTENT":
      return {
        kind: "INCONSISTENT",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: "already INCONSISTENT",
        userErrors: [],
      };
    default:
      return null;
  }
}

/** Validate the current intent BEFORE any begin/send (to-do.md P1-1.3, fail
 *  closed on invariant drift). Returns the validated Shopify operation, or an
 *  error reason. A followed successor must preserve the cross-cutting identity of
 *  the original run and link back to it. */
function validateIntent(
  intent: RecordIntentInput,
  original: RecordIntentInput,
  isSuccessorHop: boolean,
): { op: ShopifyInventoryOperation } | { error: string } {
  if (intent.provider !== "SHOPIFY") {
    return { error: `provider must be SHOPIFY, got ${intent.provider}` };
  }
  const op = toShopifyOperation(intent.operation);
  if (!op) return { error: `unsupported operation: ${intent.operation}` };
  if (isSuccessorHop) {
    if (intent.operation !== original.operation) {
      return { error: "successor operation drift" };
    }
    if (intent.direction !== original.direction) {
      return { error: "successor direction drift" };
    }
    if (intent.shop !== original.shop) return { error: "successor shop drift" };
    if ((intent.sourceEventId ?? null) !== (original.sourceEventId ?? null)) {
      return { error: "successor sourceEventId drift" };
    }
    if ((intent.variantLinkId ?? null) !== (original.variantLinkId ?? null)) {
      return { error: "successor variantLinkId drift" };
    }
    if ((intent.predecessorKey ?? null) !== original.idempotencyKey) {
      return { error: "successor predecessor-link drift" };
    }
  }
  return { op };
}

/** After a transition conflict, resolve the winner by READING current durable
 *  state — ZERO further provider IO (no begin, no send, no verify, no sleep).
 *  A terminal winner maps to its resolution. A SUPERSEDED winner is resolved ONLY
 *  from its successor's ALREADY-terminal state — never by following/sending the
 *  successor (the winning worker owns it): if the successor is still in-flight,
 *  missing, or FAILS the same-root invariant check we fail closed. Any other state
 *  is unexpectedly sendable → fail closed. */
async function resolveConflictWinner(
  intent: RecordIntentInput,
  original: RecordIntentInput,
  db: PrismaClient,
): Promise<IdempotentInventoryResolution> {
  const row = await loadProviderOperationIntent(
    intent.provider,
    intent.idempotencyKey,
    db,
  );
  if (!row) return reconciling("row missing after transition conflict");

  const terminal = terminalResolution(
    row.status,
    row.verification,
    row.reconciliationResult,
  );
  if (terminal) return terminal;

  if (row.status === "SUPERSEDED") {
    const successorKey = (
      row.reconciliationResult as { successorKey?: string } | null
    )?.successorKey;
    if (!successorKey) {
      return reconciling("superseded winner without a successor");
    }
    const successor = await loadProviderOperationIntent(
      intent.provider,
      successorKey,
      db,
    );
    if (!successor) return reconciling("successor missing after conflict");
    // Validate the successor against the ORIGINAL root before trusting its
    // terminal result — a corrupt/mislinked successor must not authorize a
    // watermark. Then resolve ONLY if it is already terminal; never send it (the
    // winning worker owns the successor).
    const validated = validateIntent(successor, original, true);
    if ("error" in validated) {
      return reconciling(
        `conflict successor invariant drift: ${validated.error}`,
      );
    }
    return (
      terminalResolution(
        successor.status,
        successor.verification,
        successor.reconciliationResult,
      ) ?? reconciling(`successor not terminal after conflict: ${successor.status}`)
    );
  }

  // Still PENDING/RECONCILING/WAITING_RETRY after our guarded transition matched
  // zero rows → an unexpected concurrent state. Fail closed with NO send.
  return reconciling(
    `winner unexpectedly sendable after transition conflict: ${row.status}`,
  );
}

/** Run a strict, CONDITIONAL transition; return true if it committed, false if it
 *  lost the guarded race (the row was already moved out of allowed-from). A real
 *  DB error still throws. On false the runner resolves the winner with zero
 *  further IO — never a clobber, never a resend. */
async function committed(transition: () => Promise<void>): Promise<boolean> {
  try {
    await transition();
    return true;
  } catch (error) {
    if (error instanceof ProviderOperationTransitionConflictError) return false;
    throw error;
  }
}

/**
 * Run the durable @idempotent inventory state machine for one intent, following
 * any durable successor. Returns a typed resolution; a real DB error PROPAGATES
 * (the run stops with no further IO). See the file header for the full contract.
 */
export async function runIdempotentInventoryMutation(
  input: RecordIntentInput,
  deps: IdempotentRunnerDeps,
): Promise<IdempotentInventoryResolution> {
  const db = deps.db ?? prisma;
  const backoff = deps.concurrentBackoffMs ?? DEFAULT_CONCURRENT_BACKOFF_MS;
  const maxAmbiguous = deps.maxAmbiguousSends ?? DEFAULT_MAX_AMBIGUOUS_SENDS;

  // The runner must be entered with a ROOT intent. A directly-supplied successor
  // (predecessorKey already set) has no root context to validate followed
  // successors against — fail closed, never send.
  if (input.predecessorKey != null) {
    return reconciling(
      "idempotent inventory runner requires a root intent (predecessorKey must be null)",
    );
  }

  // The immutable root every followed/conflict successor is validated against.
  const original = input;
  let intent: RecordIntentInput = input;
  let isSuccessorHop = false;
  // GLOBAL bounds across the whole run (including any followed successor): the
  // pure-CONCURRENT test asserts exactly backoff.length extra sends.
  let concurrentRetries = 0;
  let ambiguousSends = 0;
  let follows = 0;
  // Set after a transition conflict: resolve the winner (read-only) before any
  // further begin/send.
  let resolveWinner = false;

  for (let step = 0; step < MAX_STEPS; step++) {
    if (resolveWinner) {
      // Zero further provider IO: read the winner's durable state and resolve.
      return await resolveConflictWinner(intent, original, db);
    }

    // Validate BEFORE any begin/send. Step 0 rejects a non-SHOPIFY/unsupported
    // input; a followed successor must preserve the original run's identity. Any
    // drift fails closed with zero provider IO. `op` is the CURRENT validated
    // operation — used for classification, never a stale initial one.
    const validated = validateIntent(intent, original, isSuccessorHop);
    if ("error" in validated) {
      return reconciling(`invariant drift: ${validated.error}`);
    }
    const op = validated.op;

    const begin = await beginIdempotentInventoryOperation(intent, db);

    // A crash-after-success redelivery (or any already-terminal row) resolves
    // from stored state with NO send. CAS_STALE replays via its stored marker.
    if (begin.kind === "TERMINAL") {
      return (
        terminalResolution(
          begin.status,
          begin.verification,
          begin.reconciliationResult,
        ) ?? reconciling(`terminal non-completion: ${begin.status}`)
      );
    }

    if (begin.kind === "FOLLOW_SUCCESSOR") {
      // A legitimate redelivery of an already-SUPERSEDED original may follow its
      // successor normally (unlike a conflict-loser, which may not).
      if (++follows > MAX_FOLLOWS) {
        return reconciling("successor follow bound exceeded");
      }
      const next = await loadProviderOperationIntent(
        intent.provider,
        begin.successorKey,
        db,
      );
      if (!next) return reconciling("durable successor not found");
      intent = next;
      isSuccessorHop = true;
      continue;
    }

    // SEND: the ledger claimed this attempt (row is PENDING). Send only the
    // STORED key/body.
    const send = begin.execution;
    const handle: ProviderOperationHandle = send.handle;
    const result = await deps.send(send.idempotencyKey, send.requestBody);

    if (result.kind === "DEFINITIVE") {
      // Definitive transport rejection → strict ERROR, nothing landed.
      if (
        !(await committed(() =>
          markProviderOperationError(
            handle,
            result.reason,
            { providerRequestId: result.providerRequestId ?? undefined },
            db,
          ),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "DEFINITIVE_ERROR",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: result.reason,
        userErrors: [],
      };
    }

    if (result.kind === "LOCAL_INCONSISTENT") {
      // The adapter proved the STORED body corrupt/mismatched (or its key != the
      // supplied key) BEFORE any provider IO: nothing landed and a resend cannot
      // help. Strict INCONSISTENT — never a retry/watermark/verify. Guard on
      // PENDING; a conflict means a concurrent worker finalized the row → resolve
      // the winner with ZERO further provider IO.
      if (
        !(await committed(() =>
          markProviderOperationInconsistent(handle, result.reason, {}, db),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "INCONSISTENT",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: result.reason,
        userErrors: [],
      };
    }

    if (result.kind === "AMBIGUOUS") {
      // Outcome unknown → strict RECONCILING checkpoint BEFORE any same-key
      // retry (preserves P1-1.2). A conflict means a concurrent worker finalized
      // the row → resolve the winner, do NOT resend.
      if (
        !(await committed(() =>
          markProviderOperationReconcilingGuarded(handle, result.reason, {}, db),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      ambiguousSends++;
      if (ambiguousSends >= maxAmbiguous) return reconciling(result.reason);
      continue; // guarded re-begin + resend SAME stored key/body
    }

    // A parsed provider response: classify its userError CODES (B1) with the
    // CURRENT validated operation.
    const extra = {
      providerRequestId: result.providerRequestId ?? undefined,
      providerResponseId: result.providerResponseId ?? undefined,
    };
    const cls = classifyShopifyInventoryUserErrors(op, result.userErrors);

    if (cls === "SUCCESS") {
      if (!(await committed(() => markProviderOperationSuccess(handle, extra, db)))) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "MUTATION_SUCCESS",
        ledgerCommitted: true,
        authorizesWatermark: true,
        verificationItems: items(send.verification),
      };
    }

    if (cls === "DEFINITIVE") {
      if (
        !(await committed(() =>
          markProviderOperationError(
            handle,
            "definitive inventory userError",
            extra,
            db,
          ),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "DEFINITIVE_ERROR",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: "definitive inventory userError",
        userErrors: result.userErrors,
      };
    }

    if (cls === "INCONSISTENT") {
      if (
        !(await committed(() =>
          markProviderOperationInconsistent(
            handle,
            "parameter mismatch or unknown code",
            extra,
            db,
          ),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "INCONSISTENT",
        ledgerCommitted: true,
        authorizesWatermark: false,
        reason: "parameter mismatch or unknown code",
        userErrors: result.userErrors,
      };
    }

    if (cls === "CAS_STALE") {
      // Strict ERROR (nothing landed under the compare precondition) with the CAS
      // identity persisted ATOMICALLY, so a crash/redelivery replays CAS_STALE
      // for the caller's split. No watermark.
      if (!(await committed(() => markProviderOperationCasStale(handle, extra, db)))) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "CAS_STALE",
        ledgerCommitted: true,
        authorizesWatermark: false,
        verificationItems: items(send.verification),
        userErrors: result.userErrors,
      };
    }

    if (cls === "CONCURRENT") {
      if (concurrentRetries >= backoff.length) {
        // Bounded retries exhausted, still concurrent → strict RECONCILING.
        if (
          !(await committed(() =>
            markProviderOperationReconcilingGuarded(
              handle,
              "idempotency concurrent retries exhausted",
              extra,
              db,
            ),
          ))
        ) {
          resolveWinner = true;
          continue;
        }
        return reconciling("idempotency concurrent retries exhausted");
      }
      // Strict WAITING_RETRY BEFORE the backoff. A conflict → resolve winner,
      // do NOT sleep/resend.
      if (
        !(await committed(() =>
          markProviderOperationWaitingRetry(
            handle,
            "idempotency concurrent request",
            extra,
            db,
          ),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      await deps.sleep(backoff[concurrentRetries]);
      concurrentRetries++;
      continue; // guarded re-begin + resend SAME stored key/body
    }

    // cls === "VERIFY": IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED.
    // Strict RECONCILING checkpoint BEFORE verifying (also makes the row
    // supersedable if we mint a successor). A conflict → resolve winner.
    if (
      !(await committed(() =>
        markProviderOperationReconcilingGuarded(
          handle,
          "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED",
          extra,
          db,
        ),
      ))
    ) {
      resolveWinner = true;
      continue;
    }

    const ctx = send.verification;
    if (!ctx || ctx.items.length === 0) {
      // No durable target/base to verify against → remain RECONCILING.
      return reconciling("previous-failed: no stored verification context");
    }

    const read = await deps.verify(ctx.items);
    if (read.kind === "READ_FAILED") {
      return reconciling(`previous-failed verify read failed: ${read.reason}`);
    }
    const actual = read.actual;
    if (
      actual.length !== ctx.items.length ||
      actual.some((value) => value == null)
    ) {
      // A not-found / misaligned read is inconclusive → remain RECONCILING.
      return reconciling("previous-failed: an item could not be read");
    }

    // Verify against the STORED, immutable target/base — never a rebuild.
    const allAtTarget = ctx.items.every((item, i) => actual[i] === item.target);
    if (allAtTarget) {
      if (
        !(await committed(() =>
          finalizeProviderOperationVerified(
            handle,
            { reason: "PREVIOUS_ATTEMPT_FAILED_TARGET_PRESENT" },
            extra,
            db,
          ),
        ))
      ) {
        resolveWinner = true;
        continue;
      }
      return {
        kind: "VERIFIED_TARGET",
        ledgerCommitted: true,
        authorizesWatermark: true,
        verificationItems: ctx.items,
      };
    }

    // Not landed: every item still at its (non-null) base AND this is an ORIGINAL
    // predecessor (predecessorKey null) → mint exactly one fresh-key successor.
    // A successor (predecessorKey non-null) may NEVER mint another; it falls
    // through to RECONCILING here.
    const provenNotLanded =
      send.predecessorKey == null &&
      ctx.items.every((item, i) => item.base != null && actual[i] === item.base);

    if (provenNotLanded) {
      let successorKey: string;
      try {
        const minted = await mintOrLoadSuccessor(
          {
            provider: intent.provider,
            idempotencyKey: send.idempotencyKey,
            direction: intent.direction,
            operation: intent.operation,
            shop: intent.shop,
            variantLinkId: intent.variantLinkId ?? null,
            sourceEventId: intent.sourceEventId ?? null,
            verification: ctx,
            predecessorKey: send.predecessorKey, // null in this branch
          },
          (freshKey) => deps.replaceBodyKey(send.requestBody, freshKey),
          { reason: "PREVIOUS_ATTEMPT_FAILED_NOT_LANDED_BASE_CONFIRMED" },
          db,
        );
        successorKey = minted.successorKey;
      } catch (error) {
        if (error instanceof ProviderOperationSupersedeClaimLostError) {
          // A concurrent finalizer won the predecessor and no successor exists →
          // re-resolve the (now terminal) predecessor by reading it, no send.
          resolveWinner = true;
          continue;
        }
        throw error;
      }
      if (++follows > MAX_FOLLOWS) {
        return reconciling("successor follow bound exceeded");
      }
      const next = await loadProviderOperationIntent(
        intent.provider,
        successorKey,
        db,
      );
      if (!next) return reconciling("minted successor not found");
      intent = next;
      isSuccessorHop = true;
      continue; // follow the fresh-key successor
    }

    // Mixed / base-null / not-at-base / a successor that can't mint → remain
    // RECONCILING, no new key.
    return reconciling(
      "previous-failed: neither target present nor not-landed at base",
    );
  }

  return reconciling("idempotent runner step bound exceeded");
}
