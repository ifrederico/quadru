// -----------------------------------------------------------------------
// square/call — the Square-side adapter onto the shared provider-call policy
// (to-do.md P2-9.2).
//
// EVERY outbound Square request runs through here: the shared REST client
// (square/client.ts), the OAuth token exchange/refresh/revoke
// (square/oauth.ts), and the direct image fetch behind a publish
// (square/publish.ts). That is what makes the P2-9.1 guarantees real rather
// than available:
//   - a per-attempt AbortSignal deadline, so a hung socket can never outlive
//     the operation (before this, a Square call had no timeout at all);
//   - one overall deadline covering every attempt AND every backoff wait;
//   - bounded, equal-jitter retries classified from Square's own HTTP status;
//   - a wait clamped to what the calling surface can afford, so a merchant
//     request never sits through Square's 30-second `Retry-After`.
//
// The response BODY is read inside the attempt (see SquareHttpAttempt), not
// after it: a deadline that covers only the response headers still lets a
// slow body stream forever.
//
// This module holds no credentials and never logs request or response bodies.
// -----------------------------------------------------------------------

import {
  runProviderCall,
  signalFromThrown,
  type ProviderCallAttemptContext,
  type ProviderCallBudget,
  type ProviderCallIdempotency,
  type ProviderCallLogRecord,
  type ProviderCallResult,
  type ProviderCallSurface,
  type ProviderOutcomeSignal,
} from "../provider-call-policy";
import { emitProviderCallTelemetry } from "../provider-telemetry";

/**
 * Where a Square call is being made from, plus the knobs a caller may need to
 * override. Threaded from the call site because only the call site knows
 * whether a merchant is waiting on the answer.
 */
export interface SquareCallOptions {
  /** Picks the deadline/retry budget. See DEFAULT_SQUARE_CALL_SURFACE. */
  surface?: ProviderCallSurface;
  /** Stable telemetry name; defaults to the request's method and path shape. */
  operation?: string;
  /** The shop the call is made on behalf of, for telemetry correlation. */
  shop?: string;
  /** What a retry would mean at Square. Defaults to READ for GET/HEAD and
   *  NON_IDEMPOTENT for everything else, so an ambiguous write is never
   *  resent unless a call site can prove a repeat cannot double-apply. */
  idempotency?: ProviderCallIdempotency;
  /** Caller-side cancellation (request aborted, worker shutting down). */
  signal?: AbortSignal;
  /** Narrow the surface budget. Never widens past the policy invariants. */
  budget?: Partial<ProviderCallBudget>;
}

/**
 * The surface assumed when a call site does not say.
 *
 * WORKER, because the shared client's traffic is dominated by the background
 * paths — the catalog refresh engine, the inventory sync engine, the webhook
 * inbox worker and the reconciliation drain — all of which page through
 * Square and are re-claimed if the process gives up. It is also the budget
 * closest to the pre-policy behaviour, so no background path gets *less*
 * headroom than it had.
 *
 * The request-bound call sites pass their surface explicitly: the OAuth
 * callback, the disconnect/uninstall revoke, the publish flow, the catalog
 * mutations and the item/settings loaders. Those are the calls a merchant (or
 * a Shopify webhook ack) is waiting on, and they get the tight, non-resumable
 * budgets that refuse to wait through a long provider backoff.
 */
export const DEFAULT_SQUARE_CALL_SURFACE: ProviderCallSurface = "WORKER";

/** Shared options for a Square call a merchant is waiting on. */
export const INTERACTIVE_SQUARE_CALL: SquareCallOptions = Object.freeze({
  surface: "INTERACTIVE",
});

/** One finished Square HTTP attempt, body already drained. */
export interface SquareHttpAttempt {
  status: number;
  ok: boolean;
  headers: Headers;
  /** The full response body as text. Parsed by the caller — reading it here
   *  keeps the download inside the attempt deadline, and keeps the error path
   *  able to fall back to the raw text (a consumed body cannot be re-read). */
  bodyText: string;
}

export type SquareCallFailure = Extract<
  ProviderCallResult<unknown>,
  { ok: false }
>;

export interface SquareCallOutcome {
  result: ProviderCallResult<SquareHttpAttempt>;
  /** The response of the FINAL attempt, or null when that attempt threw
   *  before producing one. Callers build their provider error from this. */
  last: SquareHttpAttempt | null;
}

/** Square echoes a per-request correlation id; carrying it into telemetry is
 *  what makes a Square support ticket answerable. Header casing has varied
 *  across Square's REST surfaces, so check both spellings. */
function providerRequestId(headers: Headers): string | null {
  return (
    headers.get("Square-Request-Id") ??
    headers.get("X-Square-Request-Id") ??
    null
  );
}

/** Translate a finished Square response into the policy's provider-agnostic
 *  signal. Carries status, Square's own wait hint and the request id — never
 *  a body and never a token. */
export function squareOutcomeSignal(
  attempt: SquareHttpAttempt,
): ProviderOutcomeSignal {
  const header = attempt.headers.get("Retry-After");
  const retryAfterSeconds = header ? Number(header) : NaN;
  return {
    httpStatus: attempt.status,
    // Square documents Retry-After in seconds. The policy clamps it to what
    // the surface can afford; it is never honoured verbatim.
    retryAfterSeconds:
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
        ? retryAfterSeconds
        : null,
    providerRequestId: providerRequestId(attempt.headers),
  };
}

/** Fail closed: a body-changing request is assumed to double-apply on a
 *  repeat unless its call site proves otherwise. */
export function defaultSquareIdempotency(
  method: string | undefined,
): ProviderCallIdempotency {
  const verb = (method ?? "GET").toUpperCase();
  return verb === "GET" || verb === "HEAD" ? "READ" : "NON_IDEMPOTENT";
}

/** A stable, low-cardinality telemetry name: object ids and cursors are
 *  collapsed so "GET /v2/catalog/object/:id" aggregates instead of minting a
 *  new series per Square object. */
export function squareOperationName(
  method: string | undefined,
  path: string,
): string {
  const pathname = path.split("?")[0];
  const shape = pathname
    .split("/")
    .filter(Boolean)
    .map((segment) =>
      /^v\d+$/.test(segment) || /^[a-z][a-z-]*$/.test(segment)
        ? segment
        : ":id",
    )
    .join("/");
  return `${(method ?? "GET").toUpperCase()} /${shape}`;
}

/**
 * Attempt-level telemetry sink for provider calls made from the Square paths.
 * A thin binding onto the shared, redacting sink (provider-telemetry, P2-9.4):
 * a clean first attempt is suppressed and every other attempt emits one
 * allowlist-projected JSON line that carries no tokens and no payloads.
 */
export function logProviderCallAttempt(record: ProviderCallLogRecord): void {
  emitProviderCallTelemetry(record);
}

export interface RunSquareCallInput {
  /** Stable telemetry name. */
  operation: string;
  shop?: string;
  idempotency: ProviderCallIdempotency;
  options?: SquareCallOptions;
  /** Perform exactly ONE attempt, passing ctx.signal to fetch. */
  attempt: (ctx: ProviderCallAttemptContext) => Promise<SquareHttpAttempt>;
  /** Map a THROWN error to a signal; defaults to the policy's own mapping. */
  classifyError?: (error: unknown) => ProviderOutcomeSignal;
}

/**
 * Run one logical Square HTTP call under the shared policy and hand back both
 * the policy result and the final attempt's response, so the caller can build
 * its own provider error (SquareApiError, SquareTokenError, ...) from the
 * body it would have parsed anyway.
 */
export async function runSquareCall(
  input: RunSquareCallInput,
): Promise<SquareCallOutcome> {
  const options = input.options ?? {};
  let last: SquareHttpAttempt | null = null;

  const result = await runProviderCall<SquareHttpAttempt>({
    provider: "SQUARE",
    operation: input.operation,
    surface: options.surface ?? DEFAULT_SQUARE_CALL_SURFACE,
    idempotency: input.idempotency,
    shop: input.shop ?? options.shop,
    budget: options.budget,
    signal: options.signal,
    log: logProviderCallAttempt,
    classifyError: input.classifyError ?? signalFromThrown,
    attempt: async (ctx) => {
      // Cleared per attempt so `last` is the FINAL attempt's response, and
      // null when that attempt threw instead of answering.
      last = null;
      const attempt = await input.attempt(ctx);
      last = attempt;
      return attempt;
    },
    classifyResult: (attempt) =>
      attempt.ok ? null : squareOutcomeSignal(attempt),
  });

  return { result, last };
}

/** Read a response into the shape the policy classifies, draining the body
 *  inside the attempt so the deadline covers the download too. */
export async function readSquareResponse(
  response: Response,
): Promise<SquareHttpAttempt> {
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    bodyText: await response.text(),
  };
}

/** Raised when a Square call ran out of deadline. Distinct from
 *  SquareApiError (Square answered) and from a socket failure: nobody knows
 *  whether Square applied the request, which is exactly how the callers'
 *  ambiguous-outcome handling already treats an unrecognised throw. */
export class SquareCallTimeoutError extends Error {
  operation: string;

  constructor(operation: string, elapsedMs: number) {
    super(`Square did not respond in time (${operation}, ${elapsedMs}ms)`);
    this.name = "SquareCallTimeoutError";
    this.operation = operation;
  }
}

/** True when the policy stopped because time ran out rather than because
 *  Square answered. */
export function isDeadlineFailure(failure: SquareCallFailure): boolean {
  return (
    failure.outcome === "DEADLINE_EXCEEDED" ||
    failure.signal.transport === "TIMEOUT"
  );
}
