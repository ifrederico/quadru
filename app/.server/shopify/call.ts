// -----------------------------------------------------------------------
// shopify/call — the Shopify Admin GraphQL adapter onto the shared
// provider-call policy (to-do.md P2-9.3).
//
// Shopify's GraphQL Admin API reports rate limiting as a TOP-LEVEL
// `errors[].extensions.code === "THROTTLED"` entry over an HTTP 200 (Admin API
// 2026-07: "Many errors that would typically return a 4xx or 5xx status code
// return an HTTP 200 errors response instead"). Before this module every call
// site invented its own handling — import-from-square.ts had a bespoke 1s/2s/4s
// THROTTLED ladder, and the ledger-backed inventory send treated a 200-level
// THROTTLED as an opaque ambiguous outcome that escalated straight to a
// reconcile+verify cycle.
//
// CRUCIALLY, the real production client (@shopify/shopify-app-react-router ->
// @shopify/shopify-api GraphqlClient.request) does NOT resolve a 200 body that
// carries top-level errors: it THROWS — a GraphqlQueryError for a top-level
// error over an HTTP 200 (including THROTTLED), and an HttpThrottlingError /
// HttpInternalError / HttpResponseError (or, on the react-router INTERACTIVE
// path, a converted `Response`) for a non-2xx. So throttle detection and the
// cost-based reschedule run on the THROWN error, via signalFromShopifyThrown
// wired in as the policy's classifyError. shopifyThrottleSignal (classifyResult)
// stays as the resolved-path guard: a clean 200 passes through as SUCCESS, and a
// hypothetical resolved non-2xx / resolved top-level-error body is still caught.
// This module is the ONE place that:
//   - detects THROTTLED (and AUTH/AMBIGUOUS codes) whether Shopify reports them
//     over an HTTP 200 or a non-2xx, projecting the thrown error's codes / HTTP
//     status into the policy's provider-agnostic signal;
//   - schedules the backoff from `extensions.cost.throttleStatus`
//     (currentlyAvailable / restoreRate), so a resend waits exactly until the
//     leaky bucket has refilled enough for the query's cost;
//   - lets the policy decide whether a resend is SAFE. A THROTTLED request was
//     rejected by the rate limiter before execution, so nothing landed and it
//     is safe to resend at any idempotency level; an AMBIGUOUS outcome (5xx,
//     timeout, socket error) is resent only when the caller can prove a repeat
//     cannot double-apply. The proof for the ledger-backed inventory mutations
//     is their @idempotent(key) directive and the ProviderOperation ledger row
//     recorded before the send — this module never invents its own rule.
//
// When the client DOES resolve (a clean success), the response BODY is drained
// INSIDE the attempt (readShopifyResponse), not after it, so the per-attempt
// deadline covers the download too and the caller reads the bytes it needs.
//
// Two entry points, because a read and a write need different amounts of rope:
//   - runShopifyGraphql — the general one. The CALLER states the idempotency and
//     classifies the final attempt's body itself. Every mutation uses this, so
//     the proof that a resend is safe is written down at the mutation, never
//     inferred here.
//   - runShopifyGraphqlRead — the read-only convenience. Fixes idempotency at
//     READ (a repeat of a read can never double-apply) and collapses the
//     "transport / non-2xx / unparseable" trio into one thrown Error, which is
//     the fail-closed shape every read site already had.
//
// This module holds no credentials and never LOGS a request or response body.
// One deliberate exception to the wider "bodies stay here" rule: the read
// helper's THROWN Error embeds a bounded slice of the error response's body
// (describeResponseBody, capped at MAX_ERROR_DETAIL_LENGTH), because "failed
// (503)" told an operator nothing about which of a dead token, a rejected query
// or a Shopify outage they were looking at. That slice is an error body, never a
// success payload, and it goes into a thrown message, never into the telemetry
// or the structured log lines. Because that message is now provider prose, it is
// NOT a classification surface: callers that need to branch read the structured
// httpStatus / graphqlErrorCodes off ShopifyReadError instead.
// -----------------------------------------------------------------------

import { describeResponseBody } from "../error-detail";
import {
  runProviderCall,
  signalFromThrown,
  type ProviderCallBudget,
  type ProviderCallIdempotency,
  type ProviderCallLog,
  type ProviderCallLogRecord,
  type ProviderCallResult,
  type ProviderCallSurface,
  type ProviderOutcomeSignal,
  type ShopifyThrottleStatus,
} from "../provider-call-policy";
import { emitProviderCallTelemetry } from "../provider-telemetry";
import type { AdminGraphqlClient } from "../shopify-products";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** One finished Shopify Admin GraphQL attempt, body already drained. Reading
 *  the body here (never after) keeps the download inside the attempt deadline
 *  and lets the error path fall back to the raw text — a consumed body cannot
 *  be re-read. `json` is the parsed body, or undefined when the body was not
 *  parseable JSON (in which case `parseError` explains why). */
export interface ShopifyGraphqlAttempt {
  status: number;
  ok: boolean;
  headers: Headers;
  bodyText: string;
  json: unknown;
  parseError: string | null;
}

/** Drain and parse a Shopify Admin GraphQL response into the shape the policy
 *  classifies. Never throws on a malformed body: an unparseable/empty body is
 *  surfaced as `parseError` so the caller can fail closed exactly as it would
 *  have when `response.json()` threw. */
export async function readShopifyResponse(
  response: Response,
): Promise<ShopifyGraphqlAttempt> {
  const bodyText = await response.text();
  let json: unknown;
  let parseError: string | null = null;
  if (bodyText.length === 0) {
    parseError = "empty response body";
  } else {
    try {
      json = JSON.parse(bodyText);
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    bodyText,
    json,
    parseError,
  };
}

/** Read a header without ever throwing (a malformed headers bag => null). */
function headerOrNull(headers: Headers, name: string): string | null {
  try {
    return headers.get(name);
  } catch {
    return null;
  }
}

/** The top-level `errors[].extensions.code` values Shopify returned, in order.
 *  These are present even on an HTTP 200 throttle/auth response, which is
 *  exactly the case the policy must classify. */
export function topLevelGraphqlErrorCodes(json: unknown): string[] {
  if (!isRecord(json)) return [];
  const errors = json.errors;
  if (!Array.isArray(errors)) return [];
  const codes: string[] = [];
  for (const entry of errors) {
    if (
      isRecord(entry) &&
      isRecord(entry.extensions) &&
      typeof entry.extensions.code === "string"
    ) {
      codes.push(entry.extensions.code);
    }
  }
  return codes;
}

/** Project `extensions.cost` into the throttle status + requested cost the
 *  policy schedules the backoff from. Absent/malformed extensions => nulls, so
 *  the policy falls back to plain jittered backoff. */
export function shopifyCostSignal(json: unknown): {
  throttleStatus: ShopifyThrottleStatus | null;
  requestedQueryCost: number | null;
} {
  if (!isRecord(json) || !isRecord(json.extensions) || !isRecord(json.extensions.cost)) {
    return { throttleStatus: null, requestedQueryCost: null };
  }
  const cost = json.extensions.cost;
  const rawStatus = cost.throttleStatus;
  const throttleStatus: ShopifyThrottleStatus | null = isRecord(rawStatus)
    ? {
        maximumAvailable: finiteNumberOrNull(rawStatus.maximumAvailable),
        currentlyAvailable: finiteNumberOrNull(rawStatus.currentlyAvailable),
        restoreRate: finiteNumberOrNull(rawStatus.restoreRate),
      }
    : null;
  return {
    throttleStatus,
    requestedQueryCost: finiteNumberOrNull(cost.requestedQueryCost),
  };
}

/**
 * Translate a finished Shopify attempt into the policy's provider-agnostic
 * signal, but ONLY for the outcomes this adapter is responsible for retrying:
 * a top-level THROTTLED (even over HTTP 200) or any non-2xx HTTP status.
 *
 * A clean 200 whose body carries NON-throttle top-level errors resolves to
 * `null` (a policy SUCCESS), so the caller's own downstream classification —
 * userErrors, access-denied, malformed-shape handling — runs unchanged. The
 * throttle wrapper never usurps a caller's body semantics; it only absorbs the
 * rate-limit rejections and lets HTTP-level failures fall through to the
 * caller's existing fail-closed handling.
 */
export function shopifyThrottleSignal(
  attempt: ShopifyGraphqlAttempt,
): ProviderOutcomeSignal | null {
  const codes = topLevelGraphqlErrorCodes(attempt.json);
  const throttled = codes.includes("THROTTLED");
  if (attempt.ok && !throttled) return null;

  const header = headerOrNull(attempt.headers, "retry-after");
  const retryAfterSeconds = header != null ? Number(header) : NaN;
  const cost = shopifyCostSignal(attempt.json);
  return {
    httpStatus: attempt.status,
    graphqlErrorCodes: codes.length > 0 ? codes : null,
    retryAfterSeconds:
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
        ? retryAfterSeconds
        : null,
    throttleStatus: cost.throttleStatus,
    requestedQueryCost: cost.requestedQueryCost,
    providerRequestId: headerOrNull(attempt.headers, "x-request-id"),
  };
}

/** Values in a Shopify canonical-headers object are `string | string[]`; a raw
 *  `Headers` may also reach us on a thrown `Response`. Read the first value
 *  case-insensitively, never throwing. */
function pickHeaderValue(headers: unknown, name: string): string | null {
  if (headers instanceof Headers) {
    return headerOrNull(headers, name);
  }
  if (!isRecord(headers)) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") return first;
    if (typeof first === "number") return String(first);
    return null;
  }
  return null;
}

/** A `Retry-After` header, in seconds, from a canonical-headers bag or a raw
 *  `Headers`. Negative/non-numeric => null (the policy then jitters). */
function retryAfterSecondsFrom(headers: unknown): number | null {
  const raw = pickHeaderValue(headers, "retry-after");
  if (raw == null) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** The @shopify client's PROCESSED response body nests the raw GraphQL errors
 *  array under `errors.graphQLErrors` (each `{ message, extensions: { code } }`),
 *  unlike a raw Shopify body whose top-level `errors` is that array directly.
 *  Return the extension codes in order, so THROTTLED (and every other code)
 *  classifies identically whether it arrives resolved or thrown. */
function processedGraphqlErrorCodes(body: unknown): string[] {
  if (!isRecord(body) || !isRecord(body.errors)) return [];
  const graphQLErrors = body.errors.graphQLErrors;
  if (!Array.isArray(graphQLErrors)) return [];
  const codes: string[] = [];
  for (const entry of graphQLErrors) {
    if (
      isRecord(entry) &&
      isRecord(entry.extensions) &&
      typeof entry.extensions.code === "string"
    ) {
      codes.push(entry.extensions.code);
    }
  }
  return codes;
}

/**
 * Translate the error the REAL Shopify client THROWS into the policy's
 * provider-agnostic signal. This is the production path P2-9.3 actually runs
 * on: `@shopify/shopify-app-react-router`'s `admin.graphql()` delegates to
 * `@shopify/shopify-api`'s `GraphqlClient.request`, which THROWS on ANY
 * top-level GraphQL error (including THROTTLED over an HTTP 200) and on any
 * non-2xx — it never RESOLVES a 200 body carrying top-level errors. So
 * throttle/auth/ambiguous classification and cost-based backoff have to read the
 * THROWN error, not a resolved body.
 *
 * Three thrown shapes are handled (all documented in @shopify/shopify-api):
 *  - HttpResponseError family (HttpThrottlingError 429, HttpInternalError 5xx,
 *    HttpResponseError 4xx): a numeric `.response.code`, the processed body under
 *    `.response.body`, canonical `.response.headers`, and (throttling) a numeric
 *    `.response.retryAfter` in seconds.
 *  - GraphqlQueryError (a top-level GraphQL error over an HTTP 200 — the ONLY
 *    way THROTTLED-over-200 reaches us): the processed body at `.body` (with
 *    `extensions.cost.throttleStatus`), the raw fetch `Response` at `.response`,
 *    and canonical headers at `.headers`.
 *  - A thrown `Response` (the react-router default `handleClientError` converts
 *    an HttpResponseError into one on the INTERACTIVE surface): classified by
 *    status; its body is unread here (this is synchronous) so throttle scheduling
 *    falls back to jittered backoff, which the status alone still drives right.
 *
 * Anything else (AbortError, socket error) falls through to signalFromThrown.
 */
export function signalFromShopifyThrown(error: unknown): ProviderOutcomeSignal {
  if (isRecord(error)) {
    const response = error.response;
    if (isRecord(response) && typeof response.code === "number") {
      const cost = shopifyCostSignal(response.body);
      const codes = processedGraphqlErrorCodes(response.body);
      const retryAfterSeconds =
        typeof response.retryAfter === "number" &&
        Number.isFinite(response.retryAfter) &&
        response.retryAfter >= 0
          ? response.retryAfter
          : retryAfterSecondsFrom(response.headers);
      return {
        httpStatus: response.code,
        graphqlErrorCodes: codes.length > 0 ? codes : null,
        retryAfterSeconds,
        throttleStatus: cost.throttleStatus,
        requestedQueryCost: cost.requestedQueryCost,
        providerRequestId: pickHeaderValue(response.headers, "x-request-id"),
        message: typeof error.message === "string" ? error.message : null,
      };
    }
    const body = error.body;
    if (
      isRecord(body) &&
      isRecord(body.errors) &&
      Array.isArray(body.errors.graphQLErrors)
    ) {
      const cost = shopifyCostSignal(body);
      const httpStatus =
        isRecord(error.response) && typeof error.response.status === "number"
          ? error.response.status
          : 200;
      return {
        httpStatus,
        graphqlErrorCodes: processedGraphqlErrorCodes(body),
        retryAfterSeconds: retryAfterSecondsFrom(error.headers),
        throttleStatus: cost.throttleStatus,
        requestedQueryCost: cost.requestedQueryCost,
        providerRequestId: pickHeaderValue(error.headers, "x-request-id"),
        message: typeof error.message === "string" ? error.message : null,
      };
    }
  }
  if (error instanceof Response) {
    return {
      httpStatus: error.status,
      retryAfterSeconds: retryAfterSecondsFrom(error.headers),
      providerRequestId: pickHeaderValue(error.headers, "x-request-id"),
    };
  }
  return signalFromThrown(error);
}

/**
 * The surface assumed when a call site does not say. WORKER, because the bulk
 * of Shopify Admin traffic is the background sync/reconciliation/import paths,
 * all of which are re-claimed if the process gives up. Request-bound call sites
 * (the merchant-triggered import) pass INTERACTIVE explicitly so they never sit
 * through a long provider backoff.
 */
const DEFAULT_SHOPIFY_CALL_SURFACE: ProviderCallSurface = "WORKER";

/**
 * Attempt-level telemetry sink for Shopify provider calls. A thin binding onto
 * the shared, redacting sink (provider-telemetry, P2-9.4): a clean first
 * attempt is suppressed and every other attempt emits one allowlist-projected
 * JSON line that carries no tokens and no payloads.
 */
function logShopifyCallAttempt(record: ProviderCallLogRecord): void {
  emitProviderCallTelemetry(record);
}

export interface RunShopifyGraphqlInput {
  admin: AdminGraphqlClient;
  query: string;
  variables?: Record<string, unknown>;
  /** Stable, low-cardinality telemetry name, e.g. "inventorySetQuantities". */
  operation: string;
  shop?: string;
  /** What a retry would mean at Shopify. The ledger/@idempotent proof lives at
   *  the call site; this module never infers idempotency itself. */
  idempotency: ProviderCallIdempotency;
  surface?: ProviderCallSurface;
  /** Narrow the surface budget (never widens past the policy invariants). */
  budget?: Partial<ProviderCallBudget>;
  /** Caller-side cancellation (request aborted, worker shutting down). */
  signal?: AbortSignal;
  /** Override which attempts are treated as retryable signals. Defaults to
   *  shopifyThrottleSignal (throttle + HTTP only). */
  classifyResult?: (
    attempt: ShopifyGraphqlAttempt,
  ) => ProviderOutcomeSignal | null;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  scheduleTimeout?: (ms: number, onTimeout: () => void) => () => void;
  log?: ProviderCallLog;
}

export interface ShopifyCallOutcome {
  result: ProviderCallResult<ShopifyGraphqlAttempt>;
  /** The FINAL attempt's drained response, or null when that attempt threw
   *  before producing one (a socket error, a timeout, a caller abort). */
  last: ShopifyGraphqlAttempt | null;
}

/**
 * Knobs threaded into the shared throttle policy by a call site that owns a
 * Shopify Admin GraphQL call. All optional: production callers set only
 * `shop`/`surface` and rely on the surface budget, while tests inject
 * `budget`/`sleep`/`now`/`random`/`log` to drive the retry loop deterministically
 * without real backoff waits. Kept here (rather than per module) so every
 * throttled call site is configured through ONE shape.
 */
export interface ShopifyCallThrottleOptions {
  surface?: ProviderCallSurface;
  shop?: string;
  budget?: Partial<ProviderCallBudget>;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  scheduleTimeout?: (ms: number, onTimeout: () => void) => () => void;
  log?: ProviderCallLog;
}

/** Describe why the shared throttle policy stopped, without ever leaking a
 *  payload — the HTTP status and the top-level GraphQL error codes (neither is
 *  merchant data, and both are the first thing an operator needs), then the
 *  provider signal's short message (a socket error text, a timeout marker) or,
 *  failing that, the policy's own stop reason. */
export function shopifyCallFailureMessage(
  result: ProviderCallResult<ShopifyGraphqlAttempt>,
): string {
  if (result.ok) return "unknown";
  const parts: string[] = [];
  if (result.signal.httpStatus != null) {
    parts.push(`HTTP ${result.signal.httpStatus}`);
  }
  if (result.signal.graphqlErrorCodes?.length) {
    parts.push(result.signal.graphqlErrorCodes.join(", "));
  }
  parts.push(result.signal.message ?? result.reason);
  return parts.join(": ");
}

/**
 * Run one logical Shopify Admin GraphQL call under the shared policy and hand
 * back both the policy result and the final attempt's drained response, so the
 * caller can run its own body classification (userErrors, payload shape, ...)
 * on the bytes it would have parsed anyway.
 */
export async function runShopifyGraphql(
  input: RunShopifyGraphqlInput,
): Promise<ShopifyCallOutcome> {
  let last: ShopifyGraphqlAttempt | null = null;

  const result = await runProviderCall<ShopifyGraphqlAttempt>({
    provider: "SHOPIFY",
    operation: input.operation,
    surface: input.surface ?? DEFAULT_SHOPIFY_CALL_SURFACE,
    idempotency: input.idempotency,
    shop: input.shop,
    budget: input.budget,
    signal: input.signal,
    now: input.now,
    random: input.random,
    sleep: input.sleep,
    scheduleTimeout: input.scheduleTimeout,
    log: input.log ?? logShopifyCallAttempt,
    // Shopify surfaces throttling (and every other top-level/HTTP error) as a
    // THROWN error, never a resolved 200 error body — so throttle detection and
    // cost-based backoff run HERE, on the thrown error, not via classifyResult.
    classifyError: signalFromShopifyThrown,
    attempt: async (ctx) => {
      // Cleared per attempt so `last` is the FINAL attempt's response, and null
      // when that attempt threw instead of answering.
      last = null;
      const response = await input.admin.graphql(input.query, {
        variables: input.variables,
        signal: ctx.signal,
      });
      const attempt = await readShopifyResponse(response);
      last = attempt;
      return attempt;
    },
    classifyResult: input.classifyResult ?? shopifyThrottleSignal,
  });

  return { result, last };
}

/**
 * The Error every runShopifyGraphqlRead failure throws, carrying the two facts a
 * caller can BRANCH on without reading the message: the HTTP status, and the
 * top-level GraphQL error codes.
 *
 * It exists because the message is not a stable classification surface. It now
 * embeds a slice of the error response's body, so a call site that regex-matched
 * it was matching provider prose: before, "Shopify product list failed (403)"
 * carried no words to match at all; after, an unrelated 5xx whose body mentions
 * a permission can match. Statuses and codes do not drift like that, so a
 * branch reads those. The message stays for humans.
 */
export class ShopifyReadError extends Error {
  /** The final attempt's HTTP status, or null when no attempt ever answered
   *  (transport failure, timeout, exhausted budget). */
  readonly httpStatus: number | null;
  /** Top-level `errors[].extensions.code` values, which Shopify returns over an
   *  HTTP 200 as readily as over a non-2xx. */
  readonly graphqlErrorCodes: string[];

  constructor(
    message: string,
    detail: {
      httpStatus?: number | null;
      graphqlErrorCodes?: readonly string[];
    } = {},
  ) {
    super(message);
    this.name = "ShopifyReadError";
    this.httpStatus = detail.httpStatus ?? null;
    this.graphqlErrorCodes = [...(detail.graphqlErrorCodes ?? [])];
  }
}

/** Shopify's vocabulary for "this app may not read that" on the GraphQL side.
 *  Mirrors provider-call-policy's auth codes; kept as its own list because that
 *  one exists to decide RETRYABILITY, and this one to decide what the merchant
 *  is shown. */
const GRAPHQL_ACCESS_DENIED_CODES = new Set(["ACCESS_DENIED", "UNAUTHORIZED"]);

/**
 * Does this failure mean the app lacks the scope for what it asked for, i.e.
 * should the caller render a "reapprove permissions" banner rather than a
 * generic failure?
 *
 * Only two signals count, and neither is prose: a top-level GraphQL
 * ACCESS_DENIED / UNAUTHORIZED (how Shopify reports a missing scope, over an
 * HTTP 200), or an HTTP 403. Deliberately NOT 401: that is an invalid or
 * expired token, which reapproving scopes does not fix and which the react
 * -router library already handles by re-authenticating.
 */
export function isShopifyAccessDenied(error: unknown): boolean {
  if (error instanceof ShopifyReadError) {
    if (error.httpStatus === 403) return true;
    return error.graphqlErrorCodes.some((code) =>
      GRAPHQL_ACCESS_DENIED_CODES.has(code.toUpperCase()),
    );
  }
  return false;
}

export interface RunShopifyGraphqlReadInput extends ShopifyCallThrottleOptions {
  admin: AdminGraphqlClient;
  query: string;
  variables?: Record<string, unknown>;
  /** Stable, low-cardinality telemetry name, e.g. "locations". */
  operation: string;
  /** Prefix of the single ShopifyReadError this helper throws, e.g. "Shopify
   *  location lookup". The thrown message is
   *  `${failureLabel} failed (${detail})`, which is the shape each read site's
   *  hand-rolled `!response.ok` guard already threw before P2-9.3 routed it
   *  through the policy. `detail` is prose; branch on the error's httpStatus /
   *  graphqlErrorCodes instead. */
  failureLabel: string;
  /** Caller-side cancellation (request aborted, worker shutting down). */
  signal?: AbortSignal;
}

/**
 * Run a READ-only Shopify Admin GraphQL query under the shared policy and hand
 * back the parsed body. A read changes nothing at the provider, so it carries
 * the policy's `READ` idempotency: a THROTTLED resend is rescheduled from
 * `extensions.cost.throttleStatus`, and an AMBIGUOUS attempt (5xx, timeout,
 * socket error) is resent too, because a repeat provably cannot double-apply.
 *
 * Every way the call can fail WITHOUT producing a parseable body — transport,
 * timeout, an exhausted throttle budget, a non-2xx, an unparseable payload —
 * becomes one thrown ShopifyReadError, so a read site's existing fail-closed
 * contract is preserved: a failed read never degrades into an empty result. The
 * error carries the HTTP status and any top-level GraphQL error codes, which is
 * what a caller branches on (isShopifyAccessDenied) instead of the message.
 *
 * Top-level GraphQL errors are deliberately NOT interpreted here. They stay in
 * the returned body so each caller's own classification (access-denied banners,
 * message joining, "no data" handling) keeps running exactly as it did.
 */
export async function runShopifyGraphqlRead<Body>(
  input: RunShopifyGraphqlReadInput,
): Promise<Body> {
  const { result, last } = await runShopifyGraphql({
    admin: input.admin,
    query: input.query,
    variables: input.variables,
    operation: input.operation,
    idempotency: "READ",
    surface: input.surface,
    shop: input.shop,
    budget: input.budget,
    signal: input.signal,
    now: input.now,
    random: input.random,
    sleep: input.sleep,
    scheduleTimeout: input.scheduleTimeout,
    log: input.log,
  });

  if (!last) {
    // No attempt answered, so the only structured facts are the ones the policy
    // projected off the THROWN error (a GraphqlQueryError's top-level codes, an
    // HttpResponseError's status).
    throw new ShopifyReadError(
      `${input.failureLabel} failed (${shopifyCallFailureMessage(result)})`,
      {
        httpStatus: result.ok ? null : result.signal.httpStatus,
        graphqlErrorCodes: result.ok
          ? []
          : (result.signal.graphqlErrorCodes ?? []),
      },
    );
  }
  if (!last.ok) {
    // The status alone told an operator almost nothing: every fail-closed read
    // site folds this message into a report line, and "failed (503)" does not
    // say whether the shop's token is dead, the query was rejected, or Shopify
    // is down. Carry the body's GraphQL error messages (or its text) too,
    // truncated by describeResponseBody so a payload can never dominate.
    const detail = describeResponseBody(last.bodyText);
    throw new ShopifyReadError(
      `${input.failureLabel} failed (HTTP ${last.status}${
        detail ? `: ${detail}` : ""
      })`,
      {
        httpStatus: last.status,
        graphqlErrorCodes: topLevelGraphqlErrorCodes(last.json),
      },
    );
  }
  if (last.parseError) {
    throw new ShopifyReadError(
      `${input.failureLabel} failed (HTTP ${last.status}: ${last.parseError})`,
      { httpStatus: last.status },
    );
  }
  return last.json as Body;
}
