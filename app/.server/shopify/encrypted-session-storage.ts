import { Session } from "@shopify/shopify-app-react-router/server";

import {
  decryptSessionToken,
  encryptSessionToken,
} from "./session-crypto";

// The encryption seam for Shopify session storage. shopify.server.ts hands
// shopifyApp() THIS object instead of PrismaSessionStorage directly, so the
// access token and refresh token are ciphertext for their entire life in the
// database and plaintext only inside a live Session object.
//
// A WRAPPER, NOT A FORK. Everything about how a session becomes a row (the
// upsert, the P2002 retry, the table readiness poll, the online-user columns)
// stays in Shopify's adapter, which owns that mapping and keeps it in step with
// the Session shape. This layer knows one thing: two fields are secret. That is
// also why it is not a Prisma middleware: the adapter is the only writer of
// those columns, and a middleware would have to re-derive which queries touch
// them from raw args.
//
// A SEPARATE COPY IS STORED. storeSession encrypts onto a clone, never onto the
// caller's Session: afterAuth and every authenticated request hold that same
// object and go on using session.accessToken to call the Admin API. Encrypting
// in place would hand them ciphertext.

/** The subset of @shopify/shopify-app-session-storage's SessionStorage that
 *  shopifyApp() uses. Declared structurally so this module doesn't import a
 *  transitive package for a type. */
export interface SessionStorageLike {
  storeSession(session: Session): Promise<boolean>;
  loadSession(id: string): Promise<Session | undefined>;
  deleteSession(id: string): Promise<boolean>;
  deleteSessions(ids: string[]): Promise<boolean>;
  findSessionsByShop(shop: string): Promise<Session[]>;
}

/** Decrypt in place. The Session came from the delegate's own row mapping, so
 *  it is ours to mutate: no caller holds a reference to it yet. */
function decryptInPlace(session: Session): Session {
  if (session.accessToken) {
    session.accessToken = decryptSessionToken(session.accessToken);
  }
  if (session.refreshToken) {
    session.refreshToken = decryptSessionToken(session.refreshToken);
  }
  return session;
}

// -----------------------------------------------------------------------
// Offline-token refresh visibility.
//
// With `future.expiringOfflineAccessTokens` on, an offline access token lives
// about an hour and the library silently refreshes it when a load lands within
// five minutes of expiry. When that refresh CANNOT happen — the stored session
// is already past its expiry and carries no refresh token — the library either
// hands the caller a dead token or, on the refresh path, converts the failure
// into a bare `Response(500)` that error-detail.ts can only record as an opaque
// failure. Shopify's own guidance for expiring offline tokens is to "monitor
// logs and alerts for token refresh failures"
// (https://shopify.dev/changelog/offline-access-tokens-now-support-expiry-and-refresh),
// and this app had no such signal at all.
//
// This is the narrowest place to emit one: every read of a session goes through
// here, and the condition is unambiguous and low-cardinality — a shop in this
// state needs a re-auth, not a retry. Deliberately NOT logged for a session
// that is merely near expiry: that is the normal, self-healing case the library
// handles thousands of times a day.
//
// WHAT THIS DELIBERATELY DOES NOT DO: serialize the refresh itself. The
// library's read-check-refresh-store is unsynchronized (helpers/
// ensure-offline-token-is-not-expired.js), so two worker loops crossing the
// 55-minute mark together can both present the same refresh token and the loser
// gets a 500. Fixing that HERE is not possible without holding a lock across
// two separate calls into this wrapper — loadSession opens the window and the
// library's storeSession closes it — with no `finally` in between, so a refresh
// that throws would leak the lock until a timeout. The alternative, refreshing
// proactively inside loadSession, means reimplementing library internals and
// making an outbound Shopify call while a pooled connection is pinned by an
// advisory lock, which is the exact starvation shape webhooks.products.update.ts
// documents avoiding. Left to a follow-up that can serialize at the CALLER —
// one `unauthenticated.admin(shop)` helper the worker loops share — where a
// try/finally is available. This signal is what makes the failure visible in
// the meantime.
const UNREFRESHABLE_LOG_EVENT = "shopify-offline-token-unrefreshable";

function warnOnUnrefreshableOfflineSession(session: Session): void {
  if (session.isOnline) return;
  if (session.refreshToken) return;
  // No expiry recorded means a non-expiring legacy token, which is fine.
  if (!session.expires) return;
  if (session.expires.getTime() > Date.now()) return;
  console.error(
    JSON.stringify({
      type: "auth",
      level: "error",
      event: UNREFRESHABLE_LOG_EVENT,
      shop: session.shop,
      expiresAt: session.expires.toISOString(),
      message:
        "Offline access token is expired and has no refresh token; this shop needs to re-authorize. " +
        "Background jobs for it will fail until it does.",
    }),
  );
}

export class EncryptedSessionStorage implements SessionStorageLike {
  constructor(private readonly delegate: SessionStorageLike) {}

  async storeSession(session: Session): Promise<boolean> {
    const encrypted = new Session(session.toObject());
    if (session.accessToken) {
      encrypted.accessToken = encryptSessionToken(session.accessToken);
    }
    if (session.refreshToken) {
      encrypted.refreshToken = encryptSessionToken(session.refreshToken);
    }
    return this.delegate.storeSession(encrypted);
  }

  async loadSession(id: string): Promise<Session | undefined> {
    const session = await this.delegate.loadSession(id);
    if (!session) return undefined;
    const decrypted = decryptInPlace(session);
    warnOnUnrefreshableOfflineSession(decrypted);
    return decrypted;
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.delegate.deleteSession(id);
  }

  async deleteSessions(ids: string[]): Promise<boolean> {
    return this.delegate.deleteSessions(ids);
  }

  async findSessionsByShop(shop: string): Promise<Session[]> {
    const sessions = await this.delegate.findSessionsByShop(shop);
    return sessions.map(decryptInPlace);
  }
}
