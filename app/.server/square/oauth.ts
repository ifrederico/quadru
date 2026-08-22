import crypto from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { describeThrownSync } from "../error-detail";
import {
  isDeadlineFailure,
  readSquareResponse,
  runSquareCall,
  SquareCallTimeoutError,
  squareOperationName,
  type SquareCallOptions,
} from "./call";

// SQUARE_ENVIRONMENT=sandbox points every Square API call at Square's
// sandbox, for development/QA against Square sandbox test accounts —
// anything else (including unset) targets production.
export const SQUARE_BASE_URL =
  process.env.SQUARE_ENVIRONMENT === "sandbox"
    ? "https://connect.squareupsandbox.com"
    : "https://connect.squareup.com";

export const SQUARE_CATALOG_WRITE_SCOPES = ["ITEMS_WRITE"] as const;
export const SQUARE_INVENTORY_WRITE_SCOPES = ["INVENTORY_WRITE"] as const;
// Read-only: the Analytics sales ingest searches completed orders. Kept as its
// own const so the ingest can gate per shop with hasSquareScopes — a
// connection from before this scope simply reports "reconnect to enable
// analytics" instead of erroring.
export const SQUARE_ORDERS_READ_SCOPES = ["ORDERS_READ"] as const;
// Gift-card transfers (gift-card-transfer.ts): register/read a physical card
// by GAN and write the ACTIVATE activity.
export const SQUARE_GIFT_CARDS_SCOPES = [
  "GIFTCARDS_READ",
  "GIFTCARDS_WRITE",
] as const;

// Existing connections must reconnect once when this list gains a scope so
// Square can show the merchant the updated grant before the app uses it.
export const SQUARE_SCOPES = [
  "ITEMS_READ",
  ...SQUARE_CATALOG_WRITE_SCOPES,
  "INVENTORY_READ",
  ...SQUARE_INVENTORY_WRITE_SCOPES,
  "MERCHANT_PROFILE_READ",
  ...SQUARE_ORDERS_READ_SCOPES,
  ...SQUARE_GIFT_CARDS_SCOPES,
];

const STATE_TTL_MS = 10 * 60 * 1000;

function stateSecret(): string {
  const secret = process.env.SQUARE_STATE_SECRET;
  if (!secret) throw new Error("SQUARE_STATE_SECRET is not set");
  return secret;
}

function appCredentials() {
  const clientId = process.env.SQUARE_APPLICATION_ID;
  const clientSecret = process.env.SQUARE_APPLICATION_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "SQUARE_APPLICATION_ID / SQUARE_APPLICATION_SECRET not set",
    );
  }
  return { clientId, clientSecret };
}

function sign(payload: string): string {
  return crypto
    .createHmac("sha256", stateSecret())
    .update(payload)
    .digest("base64url");
}

function hashNonce(nonce: string): string {
  return crypto.createHash("sha256").update(nonce).digest("base64url");
}

// Accepts the base client or an interactive-transaction client, mirroring the
// WebhookInboxDb alias, so a caller can persist/consume inside an enclosing
// transaction when it has one.
type OAuthStateDb = PrismaClient | Prisma.TransactionClient;

interface SignedState {
  shop: string;
  nonce: string;
  exp: number;
}

// The context bound to an authorize-time nonce and recovered by consuming it.
export interface ConsumedAuthorizationState {
  /** The AUTHORITATIVE target of the Square link: the shop that started the
   *  flow from an authenticated Shopify admin session. Never the shop claimed
   *  by the URL/state payload alone. */
  shop: string;
  sessionId: string;
  userId: string | null;
  returnPath: string | null;
}

export interface CreateAuthorizationStateInput {
  /** The authenticated Shopify admin session's shop — the authoritative link
   *  target. */
  shop: string;
  /** The initiating Shopify session id, for binding the flow to its origin. */
  sessionId: string;
  /** The associated Shopify user id when the token is online; null otherwise. */
  userId?: string | null;
  /** Where to send the browser back inside the admin after the callback. */
  returnPath?: string | null;
}

// base64url({shop, nonce, exp}).hmac — the signed, expiring CSRF token that
// survives the top-level breakout from the Shopify admin iframe without
// cookies. Kept as defense in depth ON TOP OF the server-side single-use nonce
// below: the signature and expiry are checked before the DB is even touched.
function encodeSignedState(state: SignedState): string {
  const payload = Buffer.from(JSON.stringify(state)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

// Verify the HMAC and expiry and decode the payload. Pure crypto — no DB. A
// tampered payload or signature, an expired token, or garbage all return null.
// This is the FIRST gate; consumeAuthorizationState adds the single-use DB
// gate on top.
export function verifySignedState(state: string): SignedState | null {
  const dotIndex = state.lastIndexOf(".");
  if (dotIndex < 0) return null;
  const payload = state.slice(0, dotIndex);
  const signature = state.slice(dotIndex + 1);
  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (
      typeof decoded.shop !== "string" ||
      typeof decoded.nonce !== "string" ||
      typeof decoded.exp !== "number"
    ) {
      return null;
    }
    if (Date.now() > decoded.exp) return null;
    return { shop: decoded.shop, nonce: decoded.nonce, exp: decoded.exp };
  } catch {
    return null;
  }
}

// Best-effort garbage collection of stale nonce rows (to-do.md V9.2). Detached
// from the authorize path, mirroring catalog-history's prune: a failed sweep
// must never block a merchant from starting a connect. Removes anything past
// its expiry — a consumed-but-unexpired row is harmless (the guarded consume
// already rejects it) and is swept once it expires.
function pruneExpiredAuthorizationStates(db: OAuthStateDb): void {
  void db.squareOAuthState
    .deleteMany({ where: { expiresAt: { lt: new Date() } } })
    .catch((error: unknown) => {
      console.error(
        JSON.stringify({
          type: "square-oauth",
          level: "error",
          event: "state-prune-failed",
          message: describeThrownSync(error),
          stack: error instanceof Error ? error.stack : undefined,
        }),
      );
    });
}

// Mint a single-use authorization state: persist the HASH of a fresh random
// nonce bound to the initiating shop/session/user (and return path) with an
// expiry, then hand back the signed state token carrying the RAW nonce. The
// callback recovers the binding by consuming the row (see
// consumeAuthorizationState); the raw nonce never touches the database.
export async function createAuthorizationState(
  input: CreateAuthorizationStateInput,
  db: OAuthStateDb = prisma,
): Promise<string> {
  const nonce = crypto.randomBytes(32).toString("base64url");
  const exp = Date.now() + STATE_TTL_MS;
  await db.squareOAuthState.create({
    data: {
      nonceHash: hashNonce(nonce),
      shop: input.shop,
      sessionId: input.sessionId,
      userId: input.userId ?? null,
      returnPath: input.returnPath ?? null,
      expiresAt: new Date(exp),
    },
  });
  pruneExpiredAuthorizationStates(db);
  return encodeSignedState({ shop: input.shop, nonce, exp });
}

// Atomically consume an authorization state exactly once and return the bound
// context (to-do.md V9.2). Gates, in order:
//   1. HMAC signature + expiry (verifySignedState) — cheap, no DB.
//   2. The nonce hash must match a stored, unexpired row.
//   3. The payload's shop must match the row's bound shop (defense in depth).
//   4. A guarded updateMany (consumedAt IS NULL) flips consumedAt; it matches
//      exactly one row on the winning call and ZERO on any replay or a
//      concurrent double-callback, so the state is honored at most once.
// Returns null on any failure — the caller must treat null as "reject". The
// returned shop is always the SERVER-STORED shop, never the payload's.
export async function consumeAuthorizationState(
  state: string,
  db: OAuthStateDb = prisma,
): Promise<ConsumedAuthorizationState | null> {
  const verified = verifySignedState(state);
  if (!verified) return null;

  const row = await db.squareOAuthState.findUnique({
    where: { nonceHash: hashNonce(verified.nonce) },
  });
  if (!row) return null;
  if (row.consumedAt) return null;
  if (row.expiresAt.getTime() < Date.now()) return null;
  // The signed payload is server-issued, but never trust it over the stored
  // binding: a shop mismatch means the token doesn't belong to this row.
  if (row.shop !== verified.shop) return null;

  const consumed = await db.squareOAuthState.updateMany({
    where: { nonceHash: row.nonceHash, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  if (consumed.count !== 1) return null;

  return {
    shop: row.shop,
    sessionId: row.sessionId,
    userId: row.userId,
    returnPath: row.returnPath,
  };
}

export async function buildAuthorizeUrl(
  input: CreateAuthorizationStateInput,
  db: OAuthStateDb = prisma,
): Promise<string> {
  const { clientId } = appCredentials();
  const redirectUrl = process.env.SQUARE_REDIRECT_URL;
  const params = new URLSearchParams({
    client_id: clientId,
    scope: SQUARE_SCOPES.join(" "),
    session: "false",
    state: await createAuthorizationState(input, db),
  });
  if (redirectUrl) {
    params.set("redirect_uri", redirectUrl);
  }
  return `${SQUARE_BASE_URL}/oauth2/authorize?${params.toString()}`;
}

export interface SquareTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_at: string; // ISO 8601
  merchant_id: string;
  scope?: string;
}

// Typed so callers can tell "Square refused this grant" (4xx — revoked or
// rotated-away refresh token, deauthorized app) from a transient network or
// Square-side failure. Only the refusal means the connection is dead.
export class SquareTokenError extends Error {
  status: number;

  constructor(status: number, detail: string) {
    super(`Square token request failed (${status}): ${detail}`);
    this.name = "SquareTokenError";
    this.status = status;
  }
}

// The Square token endpoint under the shared deadline/retry policy (P2-9.2).
// Deliberately NON_IDEMPOTENT: an authorization code is single-use and a
// refresh ROTATES the refresh token, so resending a request that may already
// have been applied is how a connection strands itself on a token Square has
// already invalidated. Only a THROTTLED rejection — where Square provably did
// not execute the request — is retried.
//
// The request body carries the application secret; it is built here and never
// handed to the policy, whose telemetry records status and timing only.
async function tokenRequest(
  body: Record<string, string>,
  options: SquareCallOptions,
): Promise<SquareTokenResponse> {
  const { clientId, clientSecret } = appCredentials();
  const payload = JSON.stringify({
    client_id: clientId,
    client_secret: clientSecret,
    ...body,
  });
  const operation = options.operation ?? "POST /oauth2/token";

  const { result, last } = await runSquareCall({
    operation,
    idempotency: "NON_IDEMPOTENT",
    options,
    attempt: async (ctx) =>
      readSquareResponse(
        await fetch(`${SQUARE_BASE_URL}/oauth2/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          signal: ctx.signal,
        }),
      ),
  });

  if (result.ok)
    return JSON.parse(result.value.bodyText) as SquareTokenResponse;

  // Square answered and refused: keep the typed 4xx/5xx split callers use to
  // tell a dead grant from a transient failure.
  if (last) throw new SquareTokenError(last.status, last.bodyText);
  if (isDeadlineFailure(result)) {
    throw new SquareCallTimeoutError(operation, result.elapsedMs);
  }
  throw result.error instanceof Error
    ? result.error
    : new Error(`Square token request failed: ${result.reason}`);
}

export function exchangeCode(
  code: string,
  // Only ever reached from the authenticated OAuth completion loader, with the
  // merchant watching a spinner: the tight, non-resumable budget is correct.
  options: SquareCallOptions = { surface: "INTERACTIVE" },
): Promise<SquareTokenResponse> {
  return tokenRequest(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: process.env.SQUARE_REDIRECT_URL || "",
    },
    { operation: "POST /oauth2/token (exchange)", ...options },
  );
}

// The surface is threaded from whatever call needed the token, since a
// refresh-on-use happens inside someone else's deadline.
export function refreshAccessToken(
  refreshToken: string,
  options: SquareCallOptions = {},
): Promise<SquareTokenResponse> {
  return tokenRequest(
    { grant_type: "refresh_token", refresh_token: refreshToken },
    { operation: "POST /oauth2/token (refresh)", ...options },
  );
}

// Revoking twice is a no-op (the second call 404s, which we already treat as
// success), so this one IS safe to resend after an ambiguous failure.
export async function revokeAccess(
  merchantId: string,
  // Called from the disconnect action and from the uninstall/redact webhook
  // teardown; both are request-bound, so the default is the interactive
  // budget and the webhook path narrows it further.
  options: SquareCallOptions = { surface: "INTERACTIVE" },
): Promise<void> {
  const { clientId, clientSecret } = appCredentials();
  const operation = squareOperationName("POST", "/oauth2/revoke");

  const { result, last } = await runSquareCall({
    operation,
    idempotency: "IDEMPOTENT",
    options,
    attempt: async (ctx) =>
      readSquareResponse(
        await fetch(`${SQUARE_BASE_URL}/oauth2/revoke`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Client ${clientSecret}`,
          },
          body: JSON.stringify({
            client_id: clientId,
            merchant_id: merchantId,
          }),
          signal: ctx.signal,
        }),
      ),
  });

  if (result.ok) return;
  // Treat 404 (already revoked) as success; surface anything else.
  if (last) {
    if (last.status === 404) return;
    throw new Error(`Square revoke failed (${last.status}): ${last.bodyText}`);
  }
  if (isDeadlineFailure(result)) {
    throw new SquareCallTimeoutError(operation, result.elapsedMs);
  }
  throw result.error instanceof Error
    ? result.error
    : new Error(`Square revoke failed: ${result.reason}`);
}
