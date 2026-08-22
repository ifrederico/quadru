import type { SquareConnection } from "@prisma/client";
import prisma from "../../db.server";
import { describeThrownSync } from "../error-detail";
import { signalFromThrown } from "../provider-call-policy";
import {
  DEFAULT_SQUARE_CALL_SURFACE,
  defaultSquareIdempotency,
  isDeadlineFailure,
  readSquareResponse,
  runSquareCall,
  SquareCallTimeoutError,
  squareOperationName,
  type SquareCallOptions,
  type SquareHttpAttempt,
} from "./call";
import { decryptToken, encryptToken } from "./crypto";
import {
  SQUARE_BASE_URL,
  SQUARE_SCOPES,
  SquareTokenError,
  refreshAccessToken,
  type SquareTokenResponse,
} from "./oauth";

export type { SquareCallOptions };

// Refresh-on-use window: Square access tokens live ~30 days; refresh whenever
// we're within 7 days of expiry so a token can never go stale between visits.
const REFRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// Process-global kill switch for operator scripts that advertise themselves as
// read-only. Square rotates the refresh token on EVERY use, so a refresh made
// by a process pointed at a COPY of the production database invalidates the
// refresh token production still holds — bricking the live connection until the
// merchant reconnects. A blocked process fails its Square reads closed instead
// of touching a token. Deliberately one-way: nothing clears it, so it cannot be
// flipped back off part-way through a run.
let tokenWritesBlocked = false;

/** Disables every token rotation and connection-health write in this process.
 *  Call it before any Square read in a read-only CLI; it cannot be undone. */
export function setSquareTokenWritesBlocked(): void {
  tokenWritesBlocked = true;
}

/** Thrown instead of rotating a token when this process is blocked. Reaches the
 *  operator through the caller's existing read-error handling, which fails the
 *  affected shop closed rather than concluding anything from a read it could
 *  not make. */
export class SquareTokenRefreshBlockedError extends Error {
  constructor(shop: string) {
    super(
      `Square token refresh is disabled in read-only script mode (${shop}): the access token is near expiry or was rejected. Run against the authoritative database, or reconnect Square, rather than rotating tokens from this tool.`,
    );
    this.name = "SquareTokenRefreshBlockedError";
  }
}

export class SquareNotConnectedError extends Error {
  constructor(message = "Square is not connected for this shop") {
    super(message);
    this.name = "SquareNotConnectedError";
  }
}

export class SquareApiError extends Error {
  status: number;
  errors: unknown;

  constructor(status: number, errors: unknown) {
    super(`Square API error (${status}): ${JSON.stringify(errors)}`);
    this.name = "SquareApiError";
    this.status = status;
    this.errors = errors;
  }
}

/** First human-readable detail from a Square error payload, with a generic
 *  save-failure fallback — shared by every route that surfaces catalog write
 *  errors to the merchant. */
export function squareApiErrorMessage(error: SquareApiError): string {
  const payload = error.errors as
    { errors?: Array<{ detail?: string; code?: string }> } | undefined;
  return (
    payload?.errors?.find((entry) => entry.detail)?.detail ??
    "Square could not save this item. Review the fields and try again."
  );
}

export function getSquareConnection(shop: string) {
  return prisma.squareConnection.findUnique({ where: { shop } });
}

export function hasSquareScopes(
  grantedScopes: string | null | undefined,
  requiredScopes: readonly string[],
): boolean {
  const granted = new Set((grantedScopes ?? "").split(/\s+/).filter(Boolean));
  return requiredScopes.every((scope) => granted.has(scope));
}

export async function persistTokens(
  shop: string,
  tokens: SquareTokenResponse,
  extra: {
    merchantName?: string | null;
    mainLocationId?: string | null;
    scopes?: string | null;
  } = {},
): Promise<SquareConnection> {
  const data = {
    merchantId: tokens.merchant_id,
    accessToken: encryptToken(tokens.access_token),
    refreshToken: encryptToken(tokens.refresh_token),
    expiresAt: new Date(tokens.expires_at),
    scopes: extra.scopes ?? tokens.scope ?? SQUARE_SCOPES.join(" "),
    merchantName: extra.merchantName,
    mainLocationId: extra.mainLocationId,
    // Any successful token write proves the connection works again — both a
    // successful refresh and a full reconnect land here.
    authFailedAt: null,
  };
  return prisma.$transaction(async (tx) => {
    const previous = await tx.squareConnection.findUnique({
      where: { shop },
      select: { authFailedAt: true },
    });
    const connection = await tx.squareConnection.upsert({
      where: { shop },
      create: { shop, ...data },
      update: data,
    });
    // A connected source with no snapshot must degrade as insufficient_data,
    // not be mistaken for a Shopify-only shop whose uniqueness check is
    // complete. Preserve an existing snapshot on ordinary token rotation.
    await tx.sidekickReadState.upsert({
      where: { shop },
      create: { shop, squareConnected: true },
      update: { squareConnected: true },
    });
    if (previous?.authFailedAt) {
      // Clearing a latch owes the shop a DURABLE make-up refresh. While the
      // latch was set, the drain gate cleared every catalog trigger without
      // contacting Square, so the trigger table holds no record of the changes
      // that accumulated during the outage — and the reconnect callback's
      // startDeltaRefresh (app.square-auth-complete.tsx) is detached and
      // best-effort: a crash or transient failure after this commit would
      // strand those changes until the next webhook or reconcile. Enqueued in
      // the SAME transaction as the token write, so recovery survives whatever
      // happens next. Same coalescing row and debounce shape as
      // scheduleDeltaRefresh (refresh.ts, DELTA_DEBOUNCE_MS); written inline
      // because client.ts is upstream of refresh.ts in the import graph.
      const runAfter = new Date(Date.now() + 5_000);
      await tx.squareRefreshTrigger.upsert({
        where: { shop },
        create: { shop, runAfter },
        update: { runAfter },
      });
    }
    return connection;
  });
}

/** A token-endpoint failure that CONCLUSIVELY means the grant is dead —
 *  revoked in the Square dashboard, or the refresh token rotated away. 408
 *  (timeout) and 429 (throttle) are 4xx by status but transient by nature: the
 *  provider policy classifies them retryable, and latching authFailedAt on one
 *  would tell a merely throttled shop to reconnect while the drain gate stops
 *  its catalog refresh outright. */
function isConclusiveGrantRejection(error: unknown): error is SquareTokenError {
  return (
    error instanceof SquareTokenError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

// Square rotates the refresh token on every use, so two concurrent refreshes
// for the same shop would race: the loser's persistTokens upsert can clobber
// the winner's newer tokens with a refresh_token Square already invalidated.
// Every caller for a given shop shares a single in-flight refresh promise
// instead of each starting its own.
const refreshesInFlight = new Map<string, Promise<SquareConnection>>();

/** Records that Square definitively rejected our credentials for this shop.
 *  updateMany (not update) so a concurrent disconnect deleting the row can't
 *  turn a health stamp into a crash; callers fire this on paths that already
 *  throw, so it must never add its own failure mode.
 *
 *  `asReadAt` is the `updatedAt` of the connection row the FAILING credentials
 *  came from, making the stamp a compare-and-set: if a reconnect's
 *  persistTokens (or any other write) landed after that read, the where clause
 *  misses and the stale verdict is discarded — a 401 earned by old tokens must
 *  not latch authFailedAt onto a row that now holds new ones. The drain gate in
 *  refresh.ts clears catalog triggers on this flag without contacting Square,
 *  so a stale latch would silently stop webhook-driven refresh until the next
 *  token write. The trade is deliberately one-sided: a legitimate stamp lost to
 *  the guard recurs on the next attempt with a fresh read, ~5s later, while a
 *  stale stamp used to persist until the merchant reconnected again.
 *
 *  REQUIRED, not optional: a caller with no row in hand has no verdict to
 *  record — an unguarded update-by-shop is exactly the stale overwrite the
 *  guard exists to prevent. */
async function markAuthFailed(shop: string, asReadAt: Date): Promise<void> {
  // Read-only script mode: a health stamp is still a database write, and this
  // latch gates the LIVE shop's refresh drain (refresh.ts clears its catalog
  // triggers without contacting Square while it is set). A verdict earned by a
  // script reading a database copy must never suspend the real connection.
  if (tokenWritesBlocked) return;
  await prisma.squareConnection
    .updateMany({
      where: { shop, updatedAt: asReadAt },
      data: { authFailedAt: new Date() },
    })
    .catch((error) => {
      console.error(
        JSON.stringify({
          type: "square-auth",
          level: "error",
          event: "auth-failure-stamp-failed",
          shop,
          message: describeThrownSync(error),
          stack: error instanceof Error ? error.stack : undefined,
        }),
      );
    });
}

// `options` carries the calling surface so the refresh runs under the same
// class of deadline as the call that needed it. The FIRST caller's options win
// for everyone sharing the in-flight promise — deliberately, since the
// alternative is the concurrent refresh this map exists to prevent.
async function refreshConnection(
  connection: SquareConnection,
  options: SquareCallOptions = {},
): Promise<SquareConnection> {
  const shop = connection.shop;
  const inFlight = refreshesInFlight.get(shop);
  if (inFlight) return inFlight;

  const promise = (async () => {
    let tokens: SquareTokenResponse;
    try {
      tokens = await refreshAccessToken(decryptToken(connection.refreshToken), {
        surface: options.surface ?? DEFAULT_SQUARE_CALL_SURFACE,
        signal: options.signal,
        budget: options.budget,
        shop,
      });
    } catch (error) {
      // Only a conclusive 4xx from the token endpoint means the grant itself
      // is dead — see isConclusiveGrantRejection for why 408/429 are excluded.
      // A 5xx or network failure is transient and must not flag the connection.
      if (isConclusiveGrantRejection(error)) {
        // Guarded on the row the rejected refresh token was read from: a
        // reconnect that raced this refresh already replaced the credentials
        // this 4xx is a verdict on.
        await markAuthFailed(shop, connection.updatedAt);
      }
      throw error;
    }
    return persistTokens(shop, tokens, {
      scopes: tokens.scope ?? connection.scopes,
    });
  })();

  refreshesInFlight.set(shop, promise);
  try {
    return await promise;
  } finally {
    refreshesInFlight.delete(shop);
  }
}

async function getSquareAccessToken(
  shop: string,
  options: SquareCallOptions = {},
): Promise<string> {
  let connection = await getSquareConnection(shop);
  if (!connection) throw new SquareNotConnectedError();

  if (connection.expiresAt.getTime() < Date.now() + REFRESH_WINDOW_MS) {
    // Fail closed rather than rotate: see setSquareTokenWritesBlocked. Thrown
    // from OUTSIDE runSquareCall (squareResponse calls this before the retry
    // driver), so it propagates straight to the caller without burning attempts.
    if (tokenWritesBlocked) throw new SquareTokenRefreshBlockedError(shop);
    connection = await refreshConnection(connection, options);
  }
  return decryptToken(connection.accessToken);
}

function authHeaders(accessToken: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  // Optional pin; when unset, Square uses the app's dashboard API version.
  if (process.env.SQUARE_API_VERSION) {
    headers["Square-Version"] = process.env.SQUARE_API_VERSION;
  }
  return headers;
}

// Every Square REST call funnels through here, and therefore through the
// shared provider-call policy (to-do.md P2-9.1/P2-9.2): a per-attempt
// AbortSignal deadline, one overall deadline covering attempts AND backoff,
// bounded jittered retries, and a `Retry-After` clamped to what the calling
// surface can afford. Replaces the hand-rolled loop that could sleep up to
// 30s per retry inside whatever request happened to be running, on top of an
// attempt that had no timeout at all.
//
// Retry classification now comes from the policy rather than a local status
// list: a 429 means Square REFUSED to execute and is always safe to resend,
// while a 5xx / timeout / socket failure is AMBIGUOUS and is only resent when
// the call site proved a repeat cannot double-apply (a GET, or an explicit
// `idempotency: "IDEMPOTENT"`). That is stricter than the old loop, which
// resent every 503 including inventory and catalog writes; those now surface
// the ambiguity to the ProviderOperation ledger, which owns their recovery.
async function squareResponse(
  shop: string,
  path: string,
  init: RequestInit = {},
  buildHeaders: (accessToken: string) => Record<string, string>,
  options: SquareCallOptions = {},
): Promise<SquareHttpAttempt> {
  const surface = options.surface ?? DEFAULT_SQUARE_CALL_SURFACE;
  const operation = options.operation ?? squareOperationName(init.method, path);
  const callOptions: SquareCallOptions = { ...options, surface, operation, shop };

  let token = await getSquareAccessToken(shop, callOptions);
  // At most one forced refresh per logical call, however many attempts it
  // takes: a token a fresh refresh still cannot authenticate is gone.
  let refreshedOnce = false;
  // The freshest connection row this call has seen, for the compare-and-set in
  // markAuthFailed below: a terminal 401's stamp must be a verdict on THESE
  // credentials, not on whatever a concurrent reconnect may have written since.
  // Boxed because closure assignments don't reset a let's control-flow
  // narrowing (microsoft/TypeScript#9998) — a plain `let` reads as `null` at
  // the stamp site below.
  const lastRead: { connection: SquareConnection | null } = { connection: null };

  const { result, last } = await runSquareCall({
    operation,
    shop,
    idempotency: options.idempotency ?? defaultSquareIdempotency(init.method),
    options: callOptions,
    // A connection that vanished (or credentials Square keeps rejecting) is
    // an auth failure, not the retryable transport failure the policy's
    // default mapping would infer from an arbitrary throw.
    classifyError: (error) =>
      error instanceof SquareNotConnectedError
        ? { httpStatus: 401, message: error.message }
        : signalFromThrown(error),
    attempt: async (ctx) => {
      // Closes over `token` so a refresh below is picked up by later calls
      // without threading the token through every branch. ctx.signal is what
      // stops a hung Square socket from outliving the operation.
      const send = async () =>
        readSquareResponse(
          await fetch(`${SQUARE_BASE_URL}${path}`, {
            ...init,
            headers: { ...buildHeaders(token), ...init.headers },
            signal: ctx.signal,
          }),
        );

      let response = await send();

      // A 401 with an unexpired-looking token means it was revoked or rotated
      // out from under us — force one refresh and retry, inside this attempt's
      // deadline, before giving up.
      //
      // Blocked processes skip the branch entirely and fall through to the
      // terminal-401 tail below: a 401 classifies AUTH, which the provider
      // policy never retries, so the call ends after this one attempt with no
      // token rotated. `lastRead.connection` also stays null, which independently
      // suppresses the tail's stamp.
      if (response.status === 401 && !refreshedOnce && !tokenWritesBlocked) {
        const connection = await getSquareConnection(shop);
        if (!connection) throw new SquareNotConnectedError();
        lastRead.connection = connection;
        // Latched only after a connection row is in hand: a lookup that threw
        // above leaves the flag unset, so the policy's retry re-enters this
        // branch instead of skipping the refresh and letting the terminal-401
        // tail stamp without a row to guard on.
        refreshedOnce = true;
        let refreshed: SquareConnection;
        try {
          refreshed = await refreshConnection(connection, {
            ...callOptions,
            signal: ctx.signal,
          });
        } catch (error) {
          // A refresh the token endpoint REFUSED is an auth failure — the
          // conclusive-4xx path in refreshConnection has already stamped the
          // latch — and is reported as one. A refresh that failed transiently
          // (throttle, timeout, network, 5xx) proves nothing about the grant:
          // rethrow the original failure so the policy classifies it on its
          // own merits and the caller retries, instead of converting a busy
          // token endpoint into "please reconnect Square".
          if (
            isConclusiveGrantRejection(error) ||
            error instanceof SquareNotConnectedError
          ) {
            throw new SquareNotConnectedError(
              "Square rejected our credentials — please reconnect Square",
            );
          }
          throw error;
        }
        lastRead.connection = refreshed;
        token = decryptToken(refreshed.accessToken);
        response = await send();
      }

      return response;
    },
  });

  if (result.ok) return result.value;

  if (last) {
    if (last.status === 401) {
      // A 401 that survived the forced refresh above: the freshly minted
      // token is being rejected, so the authorization itself is gone. When the
      // refresh itself failed, refreshConnection already stamped (guarded on
      // the pre-refresh row), and this guard — the same pre-refresh row —
      // makes the second stamp a no-op rather than an unguarded overwrite.
      // No row in hand means NO stamp, never a bare update-by-shop: a verdict
      // that cannot name the credentials it convicts is discarded, and the
      // next attempt re-reads and re-earns it.
      if (lastRead.connection) {
        await markAuthFailed(shop, lastRead.connection.updatedAt);
      }
      throw new SquareNotConnectedError(
        "Square rejected our credentials — please reconnect Square",
      );
    }
    // The body was drained inside the attempt, so — unlike the old path,
    // where a failed json() left the body unusable — the raw text is still
    // available as a fallback.
    let errors: unknown;
    try {
      errors = JSON.parse(last.bodyText) as { errors?: unknown };
    } catch {
      errors = last.bodyText;
    }
    throw new SquareApiError(last.status, errors);
  }

  if (isDeadlineFailure(result)) {
    throw new SquareCallTimeoutError(operation, result.elapsedMs);
  }
  // The final attempt threw: propagate the original error (a
  // SquareNotConnectedError, an abort, a socket failure) exactly as callers
  // saw it before the policy existed.
  throw result.error instanceof Error
    ? result.error
    : new Error(`Square call ${operation} failed: ${result.reason}`);
}

export async function squareFetch<T>(
  shop: string,
  path: string,
  init: RequestInit = {},
  options: SquareCallOptions = {},
): Promise<T> {
  const response = await squareResponse(
    shop,
    path,
    init,
    (token) => ({
      ...authHeaders(token),
      "Content-Type": "application/json",
    }),
    options,
  );

  return JSON.parse(response.bodyText) as T;
}

// For multipart endpoints (e.g. catalog image upload). No Content-Type
// override here — fetch sets the multipart boundary itself from the
// FormData body, same as authHeaders is used bare everywhere else.
export async function squareFetchForm<T>(
  shop: string,
  path: string,
  body: FormData,
  options: SquareCallOptions = {},
): Promise<T> {
  const response = await squareResponse(
    shop,
    path,
    { method: "POST", body },
    authHeaders,
    options,
  );

  return JSON.parse(response.bodyText) as T;
}
