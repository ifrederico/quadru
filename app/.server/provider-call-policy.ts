// -----------------------------------------------------------------------
// provider-call-policy — the shared deadline + retry policy every outbound
// provider call (Shopify Admin GraphQL, Square REST) is driven through
// (to-do.md P2-9.1).
//
// Today each call site invents its own rules: square/client.ts sleeps up to
// 30s of Retry-After inside whatever request happens to be running,
// import-from-square.ts has its own 1s/2s/4s THROTTLED ladder, and nothing
// bounds an attempt that simply never responds. This module is the single
// place those decisions live, so P2-9.2 (Square), P2-9.3 (Shopify throttling)
// and P2-9.4 (telemetry) all bind to ONE policy instead of three.
//
// Guarantees:
//  - PER-ATTEMPT deadline: each attempt runs under an AbortSignal that fires
//    at min(budget.attemptTimeoutMs, remaining operation budget). A hung
//    socket can never outlive the operation.
//  - OVERALL deadline: attempts and backoff waits are both charged against
//    one wall-clock operation deadline; the driver never starts an attempt or
//    a wait it cannot finish inside it.
//  - BOUNDED attempts with equal-jitter exponential backoff, using the same
//    envelope as the webhook inbox worker (half fixed, half random) so
//    retries neither thunder together nor collapse to near-zero.
//  - CLASSIFICATION by HTTP status, GraphQL `extensions.code`, and the
//    operation's idempotency. An AMBIGUOUS outcome (5xx, timeout, socket
//    error) is retried ONLY when a repeat provably cannot double-apply.
//    An unknown GraphQL code fails closed as TERMINAL — never retried.
//  - SEPARATE budgets per surface. WEBHOOK and INTERACTIVE budgets are
//    non-resumable and structurally incapable of waiting through a long
//    provider backoff (assertProviderBudget enforces it at module load);
//    WORKER budgets are large and resumable. When a retry would not fit the
//    remaining budget the driver STOPS and reports `retryable: true,
//    resumable: false` so the caller hands off to the durable worker instead
//    of blocking an HTTP response.
//
// This module performs no IO of its own and holds no provider knowledge
// beyond error classification; the actual fetch is always injected.
// -----------------------------------------------------------------------

import { emitProviderCallTelemetry } from "./provider-telemetry";

/** Which provider a call targets. Matches the ProviderOperation ledger's
 *  `provider` values so telemetry joins across the two. */
type ProviderName = "SHOPIFY" | "SQUARE";

/** Where the call is being made FROM. The surface — not the provider —
 *  picks the budget: the same Square catalog read gets a tight budget inside
 *  a webhook ack and a generous, resumable one inside the inbox worker. */
export type ProviderCallSurface = "WEBHOOK" | "INTERACTIVE" | "WORKER";

/** What a retry of THIS operation would mean at the provider.
 *  - READ — no state change; a repeat is always safe.
 *  - IDEMPOTENT — a repeat of the SAME key/body cannot double-apply
 *    (Shopify `@idempotent`, Square `idempotency_key`).
 *  - NON_IDEMPOTENT — a repeat could double-apply. AMBIGUOUS outcomes are
 *    never retried for these; the ProviderOperation ledger owns recovery. */
export type ProviderCallIdempotency = "READ" | "IDEMPOTENT" | "NON_IDEMPOTENT";

// -----------------------------------------------------------------------
// Budgets
// -----------------------------------------------------------------------

export interface ProviderCallBudget {
  /** Hard cap on ONE attempt, enforced with an AbortSignal. */
  attemptTimeoutMs: number;
  /** Hard cap on the whole operation: every attempt plus every backoff wait. */
  operationTimeoutMs: number;
  /** Total attempts, including the first. Must be >= 1. */
  maxAttempts: number;
  /** Backoff floor for the first retry. */
  backoffBaseMs: number;
  /** Exponential ceiling before jitter. */
  backoffMaxMs: number;
  /** Absolute cap on any single wait, including a provider `Retry-After` or
   *  `throttleStatus` hint. This is what stops a 30s Square Retry-After from
   *  being honoured inside an HTTP request. */
  maxWaitMs: number;
  /** True only for surfaces whose work survives the process giving up — a
   *  durable worker row that will be re-claimed. Non-resumable surfaces must
   *  never block on a long backoff. */
  resumable: boolean;
}

/** No non-resumable (HTTP-request-bound) budget may spend more than this in
 *  total on provider backoff. Two seconds is already generous for a merchant
 *  staring at a spinner and nowhere near Square's 30s Retry-After. */
export const MAX_INTERACTIVE_TOTAL_WAIT_MS = 2_000;

/** No non-resumable budget may hold a request open longer than this end to
 *  end. Shopify expects a webhook ack well inside its own timeout, and a
 *  loader that takes longer than this has already failed the merchant. */
const MAX_INTERACTIVE_OPERATION_MS = 15_000;

/**
 * Reject a budget that violates the policy's structural invariants. Called on
 * every built-in budget at module load and on every caller-supplied override,
 * so "never wait through a 30-second provider backoff inside an HTTP request"
 * is a checked property of the budget rather than a comment.
 */
export function assertProviderBudget(
  budget: ProviderCallBudget,
  label = "budget",
): ProviderCallBudget {
  const positive: Array<[string, number]> = [
    ["attemptTimeoutMs", budget.attemptTimeoutMs],
    ["operationTimeoutMs", budget.operationTimeoutMs],
    ["maxAttempts", budget.maxAttempts],
    ["backoffBaseMs", budget.backoffBaseMs],
    ["backoffMaxMs", budget.backoffMaxMs],
    ["maxWaitMs", budget.maxWaitMs],
  ];
  for (const [field, value] of positive) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${label}.${field} must be a positive finite number`);
    }
  }
  if (budget.attemptTimeoutMs > budget.operationTimeoutMs) {
    throw new Error(
      `${label}.attemptTimeoutMs must not exceed operationTimeoutMs`,
    );
  }
  if (budget.backoffBaseMs > budget.backoffMaxMs) {
    throw new Error(`${label}.backoffBaseMs must not exceed backoffMaxMs`);
  }
  if (budget.backoffMaxMs > budget.maxWaitMs) {
    throw new Error(`${label}.backoffMaxMs must not exceed maxWaitMs`);
  }
  if (!budget.resumable) {
    // The worst case a caller can ever be made to sit through: every retry
    // waiting the maximum. maxAttempts - 1 because the first attempt never
    // waits.
    const worstTotalWaitMs = budget.maxWaitMs * (budget.maxAttempts - 1);
    if (worstTotalWaitMs > MAX_INTERACTIVE_TOTAL_WAIT_MS) {
      throw new Error(
        `${label} is not resumable but could wait ${worstTotalWaitMs}ms on backoff (max ${MAX_INTERACTIVE_TOTAL_WAIT_MS}ms)`,
      );
    }
    if (budget.operationTimeoutMs > MAX_INTERACTIVE_OPERATION_MS) {
      throw new Error(
        `${label} is not resumable but allows a ${budget.operationTimeoutMs}ms operation (max ${MAX_INTERACTIVE_OPERATION_MS}ms)`,
      );
    }
  }
  return budget;
}

/**
 * The per-surface budgets. Webhook ingestion gets the tightest one — the
 * route has to durably accept and ack; interactive loaders/actions get a
 * slightly longer one; workers get a large, resumable one because giving up
 * there just leaves a durable row for the next claim.
 */
export const PROVIDER_CALL_BUDGETS: Readonly<
  Record<ProviderCallSurface, ProviderCallBudget>
> = Object.freeze({
  WEBHOOK: Object.freeze({
    attemptTimeoutMs: 3_000,
    operationTimeoutMs: 5_000,
    maxAttempts: 2,
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    maxWaitMs: 400,
    resumable: false,
  }),
  INTERACTIVE: Object.freeze({
    attemptTimeoutMs: 8_000,
    operationTimeoutMs: 15_000,
    maxAttempts: 3,
    backoffBaseMs: 250,
    backoffMaxMs: 750,
    maxWaitMs: 750,
    resumable: false,
  }),
  WORKER: Object.freeze({
    attemptTimeoutMs: 20_000,
    operationTimeoutMs: 120_000,
    maxAttempts: 5,
    backoffBaseMs: 1_000,
    backoffMaxMs: 30_000,
    maxWaitMs: 30_000,
    resumable: true,
  }),
});

for (const [surface, budget] of Object.entries(PROVIDER_CALL_BUDGETS)) {
  assertProviderBudget(budget, `PROVIDER_CALL_BUDGETS.${surface}`);
}

/** Resolve a surface (or an explicit override) to a validated budget. */
export function resolveProviderBudget(
  surface: ProviderCallSurface,
  override?: Partial<ProviderCallBudget>,
): ProviderCallBudget {
  const base = PROVIDER_CALL_BUDGETS[surface];
  if (!override) return base;
  return assertProviderBudget({ ...base, ...override }, `${surface} budget`);
}

// -----------------------------------------------------------------------
// Classification
// -----------------------------------------------------------------------

/**
 * How an attempt ended, before idempotency is applied.
 *  - SUCCESS   — nothing to classify.
 *  - THROTTLED — the provider's rate limiter REJECTED the request, so nothing
 *    was applied. Safe to retry at any idempotency level.
 *  - AMBIGUOUS — the request may or may not have been applied (5xx, timeout,
 *    socket error, INTERNAL_SERVER_ERROR). Retried only when a repeat cannot
 *    double-apply.
 *  - AUTH      — credentials were rejected. A retry with the same credentials
 *    cannot help; the caller must refresh or reconnect.
 *  - TERMINAL  — a definitive rejection, or an error code this policy does not
 *    recognise. Fails closed: never retried.
 */
type ProviderOutcomeClass =
  | "SUCCESS"
  | "THROTTLED"
  | "AMBIGUOUS"
  | "AUTH"
  | "TERMINAL";

/** Shopify's `extensions.cost.throttleStatus` (Admin API 2026-07). */
export interface ShopifyThrottleStatus {
  maximumAvailable?: number | null;
  currentlyAvailable?: number | null;
  restoreRate?: number | null;
}

/** The raw, provider-agnostic facts about one finished attempt. Adapters
 *  (P2-9.2/P2-9.3) translate a Response or a thrown error into this; the
 *  policy never parses provider payloads itself. Carries no tokens and no
 *  request/response bodies. */
export interface ProviderOutcomeSignal {
  httpStatus?: number | null;
  /** Top-level GraphQL `errors[].extensions.code` values. */
  graphqlErrorCodes?: readonly string[] | null;
  /** How the attempt failed below HTTP, if it did. */
  transport?: "NETWORK" | "TIMEOUT" | "ABORTED" | null;
  /** `Retry-After`, in seconds, as the provider sent it. */
  retryAfterSeconds?: number | null;
  throttleStatus?: ShopifyThrottleStatus | null;
  requestedQueryCost?: number | null;
  /** `X-Request-Id` / Square request id — an opaque correlation handle. */
  providerRequestId?: string | null;
  /** Short, non-sensitive description for telemetry. */
  message?: string | null;
}

export interface ProviderRetryClassification {
  outcome: ProviderOutcomeClass;
  /** Whether THIS policy will retry, after applying idempotency. */
  retryable: boolean;
  reason: string;
  /** The provider's own wait hint, if it gave one. Not yet clamped. */
  retryAfterMs: number | null;
}

// Documented Admin API 2026-07 top-level codes. Anything not listed here is
// deliberately TERMINAL: guessing that an unknown code is retryable is how a
// non-idempotent write gets applied twice.
const GRAPHQL_AUTH_CODES = new Set(["ACCESS_DENIED", "UNAUTHORIZED"]);
const GRAPHQL_THROTTLE_CODES = new Set(["THROTTLED"]);
const GRAPHQL_AMBIGUOUS_CODES = new Set(["INTERNAL_SERVER_ERROR", "TIMEOUT"]);

/** Time until Shopify's leaky bucket has refilled enough for a query of
 *  `requestedQueryCost`, per `extensions.cost.throttleStatus`. Null when the
 *  status is absent or already sufficient. Exported for P2-9.3. */
export function throttleWaitMs(
  throttleStatus: ShopifyThrottleStatus | null | undefined,
  requestedQueryCost: number | null | undefined,
): number | null {
  if (!throttleStatus) return null;
  const available = throttleStatus.currentlyAvailable;
  const restoreRate = throttleStatus.restoreRate;
  if (
    !Number.isFinite(available ?? NaN) ||
    !Number.isFinite(restoreRate ?? NaN) ||
    (restoreRate as number) <= 0
  ) {
    return null;
  }
  // Without a stated cost, wait for a single restore tick rather than
  // guessing the query's size.
  const cost = Number.isFinite(requestedQueryCost ?? NaN)
    ? (requestedQueryCost as number)
    : (restoreRate as number);
  const deficit = cost - (available as number);
  if (deficit <= 0) return null;
  return Math.ceil((deficit / (restoreRate as number)) * 1000);
}

function graphqlOutcome(
  codes: readonly string[],
): { outcome: ProviderOutcomeClass; code: string } | null {
  let ambiguous: string | null = null;
  let throttled: string | null = null;
  let terminal: string | null = null;
  for (const code of codes) {
    // Auth beats everything: no amount of retrying mints credentials.
    if (GRAPHQL_AUTH_CODES.has(code)) return { outcome: "AUTH", code };
    if (GRAPHQL_THROTTLE_CODES.has(code)) throttled ??= code;
    else if (GRAPHQL_AMBIGUOUS_CODES.has(code)) ambiguous ??= code;
    else terminal ??= code;
  }
  // A recognised terminal/unknown code alongside a THROTTLED one still means
  // the request will not succeed on a resend, so terminal wins over throttled.
  if (terminal) return { outcome: "TERMINAL", code: terminal };
  if (ambiguous) return { outcome: "AMBIGUOUS", code: ambiguous };
  if (throttled) return { outcome: "THROTTLED", code: throttled };
  return null;
}

function httpOutcome(
  status: number,
): { outcome: ProviderOutcomeClass; reason: string } | null {
  if (status < 400) return null;
  if (status === 429) return { outcome: "THROTTLED", reason: "http 429" };
  if (status === 401 || status === 403) {
    return { outcome: "AUTH", reason: `http ${status}` };
  }
  // 408 Request Timeout / 425 Too Early: the request may have been read.
  if (status === 408 || status === 425) {
    return { outcome: "AMBIGUOUS", reason: `http ${status}` };
  }
  if (status >= 500) return { outcome: "AMBIGUOUS", reason: `http ${status}` };
  return { outcome: "TERMINAL", reason: `http ${status}` };
}

/**
 * Classify one attempt's outcome and decide whether THIS policy may retry it.
 * Pure: the same signal always classifies the same way.
 *
 * Precedence is transport -> HTTP status -> GraphQL codes, because a 200 body
 * is only trustworthy once the transport and the status say so.
 */
export function classifyProviderOutcome(
  signal: ProviderOutcomeSignal,
  idempotency: ProviderCallIdempotency,
): ProviderRetryClassification {
  const retryAfterMs =
    Number.isFinite(signal.retryAfterSeconds ?? NaN) &&
    (signal.retryAfterSeconds as number) >= 0
      ? Math.round((signal.retryAfterSeconds as number) * 1000)
      : throttleWaitMs(signal.throttleStatus, signal.requestedQueryCost);

  const decide = (
    outcome: ProviderOutcomeClass,
    reason: string,
  ): ProviderRetryClassification => ({
    outcome,
    // THROTTLED means the provider refused to execute, so nothing landed and
    // even a non-idempotent write may be resent. AMBIGUOUS means we do not
    // know; only a repeat that cannot double-apply is allowed.
    retryable:
      outcome === "THROTTLED" ||
      (outcome === "AMBIGUOUS" && idempotency !== "NON_IDEMPOTENT"),
    reason,
    retryAfterMs,
  });

  if (signal.transport === "ABORTED") {
    // Our own deadline (or the caller) cut the attempt off after the request
    // went out: the provider may still have applied it.
    return decide("AMBIGUOUS", "aborted");
  }
  if (signal.transport === "TIMEOUT") return decide("AMBIGUOUS", "timeout");
  if (signal.transport === "NETWORK") return decide("AMBIGUOUS", "network");

  if (Number.isFinite(signal.httpStatus ?? NaN)) {
    const http = httpOutcome(signal.httpStatus as number);
    if (http) return decide(http.outcome, http.reason);
  }

  const codes = signal.graphqlErrorCodes ?? [];
  if (codes.length > 0) {
    const gql = graphqlOutcome(codes);
    if (gql) return decide(gql.outcome, `graphql ${gql.code}`);
  }

  return decide("SUCCESS", "ok");
}

// -----------------------------------------------------------------------
// Backoff
// -----------------------------------------------------------------------

/**
 * Equal-jitter exponential backoff, clamped by the budget. Half the capped
 * exponential is fixed and half is randomized (the same envelope the webhook
 * inbox worker uses), then a provider-supplied `Retry-After` / throttle hint
 * raises the floor, then `budget.maxWaitMs` caps the result — which is what
 * turns Square's 30s Retry-After into a 400ms wait on a webhook surface.
 *
 * @param attempt 1-based index of the attempt that just failed.
 */
export function computeProviderBackoffMs(input: {
  budget: ProviderCallBudget;
  attempt: number;
  retryAfterMs?: number | null;
  random?: () => number;
}): number {
  const { budget } = input;
  const random = input.random ?? Math.random;
  const exponent = Math.max(0, input.attempt - 1);
  const capped = Math.min(budget.backoffMaxMs, budget.backoffBaseMs * 2 ** exponent);
  const half = capped / 2;
  const jittered = Math.round(half + random() * half);
  const hinted =
    Number.isFinite(input.retryAfterMs ?? NaN) &&
    (input.retryAfterMs as number) > jittered
      ? Math.round(input.retryAfterMs as number)
      : jittered;
  return Math.min(budget.maxWaitMs, hinted);
}

// -----------------------------------------------------------------------
// Driver
// -----------------------------------------------------------------------

export interface ProviderCallAttemptContext {
  /** 1-based. */
  attempt: number;
  /** Aborts at the per-attempt deadline, when the operation deadline is
   *  reached, or when the caller's own signal aborts. */
  signal: AbortSignal;
  /** Milliseconds this attempt is allowed. */
  attemptDeadlineMs: number;
  /** Milliseconds left in the whole operation when the attempt started. */
  remainingMs: number;
}

/** One structured telemetry record per attempt. Deliberately free of tokens,
 *  request bodies and response bodies. P2-9.4 extends the sink, not the
 *  shape's safety rules. */
export interface ProviderCallLogRecord {
  provider: ProviderName;
  operation: string;
  surface: ProviderCallSurface;
  shop?: string;
  attempt: number;
  maxAttempts: number;
  outcome: ProviderOutcomeClass;
  reason: string;
  latencyMs: number;
  elapsedMs: number;
  remainingMs: number;
  attemptDeadlineMs: number;
  operationDeadlineMs: number;
  waitMs: number;
  httpStatus?: number | null;
  graphqlErrorCodes?: readonly string[] | null;
  providerRequestId?: string | null;
  throttleAvailable?: number | null;
  throttleRestoreRate?: number | null;
  terminal: boolean;
}

export type ProviderCallLog = (record: ProviderCallLogRecord) => void;

// The policy's own fallback sink routes through the shared, redacting
// telemetry emitter (provider-telemetry, P2-9.4) so the token/payload
// allowlist applies even when a caller passes no `log`. `verbose` keeps the
// historical "record every attempt" behaviour of the bare default; the
// provider adapters pass their own noise-filtering sink instead. Importing a
// value from provider-telemetry is not a runtime cycle: that module imports
// only a TYPE from this one, which erases at compile time.
function defaultLog(record: ProviderCallLogRecord): void {
  emitProviderCallTelemetry(record, { verbose: true });
}

/** Cancels a scheduled timeout. */
type CancelTimeout = () => void;

function defaultScheduleTimeout(ms: number, onTimeout: () => void): CancelTimeout {
  const handle: ReturnType<typeof setTimeout> = setTimeout(onTimeout, ms);
  // Never hold the process open for a deadline we always clear anyway.
  (handle as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(handle);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sleep for `ms`, but yield the moment the caller's `signal` aborts. Returns
 * true when the wait ended because the caller cancelled (so the driver stops
 * instead of starting another attempt), false when the wait completed normally.
 *
 * The abort listener is registered SYNCHRONOUSLY before the sleep starts, so an
 * abort that fires during the wait — a worker-shutdown signal arriving in the
 * middle of a 30s backoff — is observed immediately rather than after the full
 * sleep plus one further attempt. Adding a listener to an already-aborted
 * signal never dispatches, which is exactly the pre-attempt case the top-of-loop
 * check handles; here we also fast-path it.
 */
async function abortableSleep(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!signal) {
    await sleep(ms);
    return false;
  }
  if (signal.aborted) return true;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([Promise.resolve(sleep(ms)), aborted]);
    // True if the caller aborted at any point during the wait, regardless of
    // whether the sleep or the abort settled the race first.
    return signal.aborted;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export interface RunProviderCallOptions<T> {
  provider: ProviderName;
  /** Stable operation name for telemetry, e.g. "inventorySetQuantities". */
  operation: string;
  surface: ProviderCallSurface;
  idempotency: ProviderCallIdempotency;
  shop?: string;
  /** Narrow the surface budget (never widen past the invariants). */
  budget?: Partial<ProviderCallBudget>;
  /** Perform exactly ONE attempt. Must pass `ctx.signal` to fetch. */
  attempt: (ctx: ProviderCallAttemptContext) => Promise<T>;
  /** Turn a RESOLVED value into a signal. Return null/undefined for success.
   *  Without it every resolved value is a success. */
  classifyResult?: (value: T) => ProviderOutcomeSignal | null | undefined;
  /** Turn a THROWN error into a signal. Defaults to signalFromThrown. */
  classifyError?: (error: unknown) => ProviderOutcomeSignal;
  /** Caller-side cancellation (request aborted, worker shutting down). */
  signal?: AbortSignal;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  scheduleTimeout?: (ms: number, onTimeout: () => void) => CancelTimeout;
  log?: ProviderCallLog;
}

interface ProviderCallStats {
  attempts: number;
  totalWaitMs: number;
  elapsedMs: number;
}

export type ProviderCallResult<T> =
  | ({ ok: true; value: T } & ProviderCallStats)
  | ({
      ok: false;
      /** DEADLINE_EXCEEDED means the operation budget ran out before any
       *  attempt could be classified. */
      outcome: ProviderOutcomeClass | "DEADLINE_EXCEEDED";
      reason: string;
      error?: unknown;
      signal: ProviderOutcomeSignal;
      /** Whether a LATER attempt could still succeed — true when we stopped
       *  because of the budget rather than because of the provider. */
      retryable: boolean;
      /** Whether this surface's caller can itself resume. False here plus
       *  retryable true is the "hand this to the durable worker" answer. */
      resumable: boolean;
    } & ProviderCallStats);

/** Default error->signal translation: an abort is AMBIGUOUS (the request may
 *  have landed), anything else thrown out of fetch is a network failure. */
export function signalFromThrown(error: unknown): ProviderOutcomeSignal {
  const name = (error as { name?: string } | null)?.name;
  const message = error instanceof Error ? error.message : String(error);
  if (name === "AbortError" || name === "TimeoutError") {
    return { transport: "ABORTED", message };
  }
  return { transport: "NETWORK", message };
}

class ProviderCallDeadlineError extends Error {
  constructor() {
    super("provider call deadline exceeded");
    this.name = "ProviderCallDeadlineError";
  }
}

/**
 * Run one logical provider call under the shared policy: bounded attempts,
 * a per-attempt AbortSignal, an overall deadline, jittered backoff, and
 * idempotency-aware retry classification.
 *
 * Never sleeps past the operation deadline, and never starts a wait a
 * non-resumable surface cannot afford — it stops and reports the handoff
 * instead. See the file header for the full contract.
 */
export async function runProviderCall<T>(
  options: RunProviderCallOptions<T>,
): Promise<ProviderCallResult<T>> {
  const budget = resolveProviderBudget(options.surface, options.budget);
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
  const log = options.log ?? defaultLog;
  const classifyError = options.classifyError ?? signalFromThrown;

  const startedAt = now();
  const deadlineAt = startedAt + budget.operationTimeoutMs;
  let attempts = 0;
  let totalWaitMs = 0;

  const stats = (): ProviderCallStats => ({
    attempts,
    totalWaitMs,
    elapsedMs: now() - startedAt,
  });

  const fail = (
    outcome: ProviderOutcomeClass | "DEADLINE_EXCEEDED",
    reason: string,
    signal: ProviderOutcomeSignal,
    retryable: boolean,
    error?: unknown,
  ): ProviderCallResult<T> => ({
    ok: false,
    outcome,
    reason,
    error,
    signal,
    retryable,
    resumable: budget.resumable,
    ...stats(),
  });

  if (options.signal?.aborted) {
    return fail("TERMINAL", "caller aborted before first attempt", {
      transport: "ABORTED",
    }, false);
  }

  for (;;) {
    // Re-check on every iteration: a caller abort that arrived during the
    // previous backoff (or in the gap before this attempt) must stop the
    // operation before another attempt is started. addEventListener never
    // dispatches on an already-aborted signal, so this explicit check — not a
    // freshly registered listener — is what catches it.
    if (options.signal?.aborted) {
      return fail(
        "TERMINAL",
        "caller aborted before attempt",
        { transport: "ABORTED", message: "caller aborted" },
        false,
      );
    }

    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) {
      return fail(
        "DEADLINE_EXCEEDED",
        "operation deadline exceeded before attempt",
        { transport: "TIMEOUT" },
        true,
      );
    }

    attempts += 1;
    const attemptNumber = attempts;
    const attemptDeadlineMs = Math.min(budget.attemptTimeoutMs, remainingMs);

    const controller = new AbortController();
    let timedOut = false;
    const cancelTimeout = scheduleTimeout(attemptDeadlineMs, () => {
      timedOut = true;
      controller.abort(new ProviderCallDeadlineError());
    });
    const onCallerAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    const attemptStartedAt = now();
    let value: T | undefined;
    let thrown: unknown;
    let raised = false;
    try {
      value = await options.attempt({
        attempt: attemptNumber,
        signal: controller.signal,
        attemptDeadlineMs,
        remainingMs,
      });
    } catch (error) {
      raised = true;
      thrown = error;
    } finally {
      cancelTimeout();
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
    const latencyMs = now() - attemptStartedAt;

    // A caller abort that is not our own deadline is a hard stop: nothing may
    // be resent on a request that no longer has anyone waiting for it.
    if (raised && options.signal?.aborted && !timedOut) {
      return fail(
        "TERMINAL",
        "caller aborted",
        { transport: "ABORTED", message: "caller aborted" },
        false,
        thrown,
      );
    }

    const outcomeSignal: ProviderOutcomeSignal = raised
      ? timedOut
        ? { transport: "TIMEOUT", message: "attempt deadline exceeded" }
        : classifyError(thrown)
      : (options.classifyResult?.(value as T) ?? {});

    const classification = classifyProviderOutcome(
      outcomeSignal,
      options.idempotency,
    );

    // A resolved value that classifies clean is the success path. A THROWN
    // error is never a success even if its signal happens to look empty.
    if (!raised && classification.outcome === "SUCCESS") {
      log({
        provider: options.provider,
        operation: options.operation,
        surface: options.surface,
        shop: options.shop,
        attempt: attemptNumber,
        maxAttempts: budget.maxAttempts,
        outcome: "SUCCESS",
        reason: classification.reason,
        latencyMs,
        elapsedMs: now() - startedAt,
        remainingMs: deadlineAt - now(),
        attemptDeadlineMs,
        operationDeadlineMs: budget.operationTimeoutMs,
        waitMs: 0,
        httpStatus: outcomeSignal.httpStatus ?? null,
        graphqlErrorCodes: outcomeSignal.graphqlErrorCodes ?? null,
        providerRequestId: outcomeSignal.providerRequestId ?? null,
        throttleAvailable: outcomeSignal.throttleStatus?.currentlyAvailable ?? null,
        throttleRestoreRate: outcomeSignal.throttleStatus?.restoreRate ?? null,
        terminal: true,
      });
      return { ok: true, value: value as T, ...stats() };
    }

    // A thrown error whose signal classifies SUCCESS (a classifyError that
    // returned nothing useful) must not be treated as retryable noise.
    const outcome: ProviderOutcomeClass =
      classification.outcome === "SUCCESS" ? "TERMINAL" : classification.outcome;
    const retryableOutcome =
      classification.outcome === "SUCCESS" ? false : classification.retryable;

    const attemptsExhausted = attemptNumber >= budget.maxAttempts;
    let waitMs = 0;
    let stopReason: string | null = null;

    if (!retryableOutcome) {
      stopReason = classification.reason;
    } else if (attemptsExhausted) {
      stopReason = `${classification.reason}: attempt budget exhausted`;
    } else {
      waitMs = computeProviderBackoffMs({
        budget,
        attempt: attemptNumber,
        retryAfterMs: classification.retryAfterMs,
        random,
      });
      // The whole point of P2-9.1: a wait that does not fit inside what is
      // left of this surface's budget is NOT taken. On a non-resumable
      // surface that means the request returns now and the durable worker
      // picks the operation up, instead of a merchant (or a webhook ack)
      // sitting through a 30s provider backoff.
      const remainingAfterAttempt = deadlineAt - now();
      if (waitMs + budget.backoffBaseMs > remainingAfterAttempt) {
        stopReason = `${classification.reason}: retry does not fit the ${options.surface} budget`;
        waitMs = 0;
      }
    }

    log({
      provider: options.provider,
      operation: options.operation,
      surface: options.surface,
      shop: options.shop,
      attempt: attemptNumber,
      maxAttempts: budget.maxAttempts,
      outcome,
      reason: classification.reason,
      latencyMs,
      elapsedMs: now() - startedAt,
      remainingMs: deadlineAt - now(),
      attemptDeadlineMs,
      operationDeadlineMs: budget.operationTimeoutMs,
      waitMs,
      httpStatus: outcomeSignal.httpStatus ?? null,
      graphqlErrorCodes: outcomeSignal.graphqlErrorCodes ?? null,
      providerRequestId: outcomeSignal.providerRequestId ?? null,
      throttleAvailable: outcomeSignal.throttleStatus?.currentlyAvailable ?? null,
      throttleRestoreRate: outcomeSignal.throttleStatus?.restoreRate ?? null,
      terminal: stopReason != null,
    });

    if (stopReason != null) {
      return fail(
        outcome,
        stopReason,
        outcomeSignal,
        // Only budget exhaustion leaves the operation genuinely worth
        // retrying later; a provider-terminal outcome does not.
        retryableOutcome,
        raised ? thrown : undefined,
      );
    }

    const abortedDuringWait = await abortableSleep(sleep, waitMs, options.signal);
    if (abortedDuringWait) {
      // A worker-shutdown (or request-cancel) signal arrived mid-backoff: yield
      // now instead of finishing the sleep and running one more attempt. The
      // idempotency-gated retry rules already held, so nothing is left half
      // done — the durable ledger row (if any) is re-claimed on the next run.
      return fail(
        "TERMINAL",
        "caller aborted during backoff",
        { transport: "ABORTED", message: "caller aborted" },
        false,
      );
    }
    totalWaitMs += waitMs;
  }
}
