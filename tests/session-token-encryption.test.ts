import { Session } from "@shopify/shopify-app-react-router/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EncryptedSessionStorage } from "../app/.server/shopify/encrypted-session-storage";
import type { SessionStorageLike } from "../app/.server/shopify/encrypted-session-storage";
import {
  assertSessionEncryptionBootConfig,
  decryptSessionToken,
  encryptSessionToken,
  isSessionEncryptionConfigured,
  rewrapSessionToken,
  sessionEncryptionReadiness,
  sessionTokenKeyIdOf,
} from "../app/.server/shopify/session-crypto";
import {
  backfillSessionTokenEncryption,
  verifySessionTokensUnderKey,
  type SessionTokenRow,
} from "../app/.server/shopify/session-token-backfill";

// Shopify session tokens encrypted at rest. No DB and no network: the delegate
// session store and the session table are in-memory fakes, so this exercises the
// envelope, the storage seam, and the backfill sweep directly.
//
// The test env sets SHOPIFY_SESSION_ENCRYPTION_KEY (tests/setup.ts) and leaves
// SHOPIFY_SESSION_ENCRYPTION_KEY_ID unset, so the current key id is "default".

const ACCESS = "shpua_0123456789abcdef0123456789abcdef";
const REFRESH = "shprt_fedcba9876543210fedcba9876543210";
const OTHER_KEY = "a".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
});

function offlineSession(overrides: Partial<Session> = {}): Session {
  return new Session({
    id: "offline_test-shop.myshopify.com",
    shop: "test-shop.myshopify.com",
    state: "",
    isOnline: false,
    scope: "read_products,write_inventory",
    accessToken: ACCESS,
    refreshToken: REFRESH,
    ...overrides,
  });
}

/** An in-memory stand-in for PrismaSessionStorage: it stores whatever Session
 *  object it is handed, so a test can inspect exactly what hit the database. */
function fakeStore() {
  const rows = new Map<string, Session>();
  const storage: SessionStorageLike = {
    async storeSession(session) {
      rows.set(session.id, session);
      return true;
    },
    async loadSession(id) {
      const stored = rows.get(id);
      // The real adapter rebuilds a Session from columns on every read; copying
      // here keeps the fake honest about that (a test can't accidentally pass by
      // mutating the stored object).
      return stored ? new Session(stored.toObject()) : undefined;
    },
    async deleteSession(id) {
      rows.delete(id);
      return true;
    },
    async deleteSessions(ids) {
      ids.forEach((id) => rows.delete(id));
      return true;
    },
    async findSessionsByShop(shop) {
      return [...rows.values()]
        .filter((session) => session.shop === shop)
        .map((session) => new Session(session.toObject()));
    },
  };
  return { rows, storage };
}

// --------------------------------------------------------------------------
// Envelope
// --------------------------------------------------------------------------

describe("session token envelope", () => {
  it("writes a versioned envelope and round-trips it", () => {
    const stored = encryptSessionToken(ACCESS);

    expect(stored).toMatch(/^v1:default:/);
    expect(stored.split(":")).toHaveLength(5);
    expect(stored).not.toContain(ACCESS);
    expect(decryptSessionToken(stored)).toBe(ACCESS);
  });

  it("produces a different ciphertext each time (random IV)", () => {
    expect(encryptSessionToken(ACCESS)).not.toBe(encryptSessionToken(ACCESS));
  });

  it("returns a pre-encryption plaintext token unchanged", () => {
    // The whole point of the passthrough: rows written before this shipped must
    // keep working instead of logging every merchant out on deploy.
    expect(decryptSessionToken(ACCESS)).toBe(ACCESS);
    expect(sessionTokenKeyIdOf(ACCESS)).toBeNull();
  });

  it("rejects a tampered envelope instead of returning garbage", () => {
    const stored = encryptSessionToken(ACCESS);
    const parts = stored.split(":");
    const ciphertext = Buffer.from(parts[4], "base64");
    ciphertext[0] ^= 0xff;
    parts[4] = ciphertext.toString("base64");

    expect(() => decryptSessionToken(parts.join(":"))).toThrow();
  });

  it("reads a token written under a PREVIOUS key while writing under the current one", () => {
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY_ID", "old");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEYS", JSON.stringify({ old: OTHER_KEY }));
    const underOld = encryptSessionToken(ACCESS);

    // Rotate: new key is current, old key stays readable (dual read).
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv(
      "SHOPIFY_SESSION_ENCRYPTION_KEYS",
      JSON.stringify({ old: OTHER_KEY, new: "b".repeat(64) }),
    );

    expect(sessionTokenKeyIdOf(underOld)).toBe("old");
    expect(decryptSessionToken(underOld)).toBe(ACCESS);
    expect(sessionTokenKeyIdOf(encryptSessionToken(ACCESS))).toBe("new");
  });

  it("refuses a token whose key id is no longer in the registry", () => {
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY_ID", "old");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEYS", JSON.stringify({ old: OTHER_KEY }));
    const underOld = encryptSessionToken(ACCESS);

    // Key retired too early: the token must fail loudly, not silently.
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY_ID", "new");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEYS", JSON.stringify({ new: OTHER_KEY }));

    expect(() => decryptSessionToken(underOld)).toThrow(
      /Unknown Shopify session token encryption key id: old/,
    );
  });

  it("stores plaintext, loudly, only outside production when no key is configured", () => {
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY", "");
    // console.ERROR, not warn: the line stamps `level: "error"` and journald
    // takes its priority from the stream, so a warn here would hide the app's
    // loudest configuration failure from `journalctl -p err`.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(isSessionEncryptionConfigured()).toBe(false);
    // Local/test development retains the pre-encryption behavior explicitly;
    // production is covered by the fail-closed test below.
    expect(encryptSessionToken(ACCESS)).toBe(ACCESS);
    // A backfill, by contrast, must never report success while changing nothing.
    expect(() => rewrapSessionToken(ACCESS)).toThrow(
      /set SHOPIFY_SESSION_ENCRYPTION_KEY/,
    );

    const written = errors.mock.calls.map((call) => String(call[0]));
    errors.mockRestore();

    // The structured event remains useful for local/test diagnostics.
    const line = JSON.parse(written[0]);
    expect(line).toMatchObject({
      type: "config",
      level: "error",
      event: "session-encryption-key-missing",
    });
  });

  it("fails production boot, readiness, and writes without losing legacy reads", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY", "");
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEYS", "");

    expect(sessionEncryptionReadiness()).toEqual({
      required: true,
      configured: false,
      ok: false,
    });
    expect(() => assertSessionEncryptionBootConfig()).toThrow(
      /required in production/,
    );
    expect(() => encryptSessionToken(ACCESS)).toThrow(
      /refusing to boot or store Shopify session tokens in plaintext/,
    );

    // Migration compatibility is read-only: pre-encryption rows remain usable
    // until scripts/encrypt-session-tokens.ts re-wraps them.
    expect(decryptSessionToken(ACCESS)).toBe(ACCESS);
    expect(sessionTokenKeyIdOf(ACCESS)).toBeNull();
  });

  it("rejects key material that is not 32 bytes", () => {
    vi.stubEnv("SHOPIFY_SESSION_ENCRYPTION_KEY", "abc123");

    expect(() => encryptSessionToken(ACCESS)).toThrow(/must be 64 hex chars/);
  });

  it("rejects whitespace-padded key material consistently in readiness", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv(
      "SHOPIFY_SESSION_ENCRYPTION_KEY",
      ` ${process.env.SHOPIFY_SESSION_ENCRYPTION_KEY} `,
    );

    expect(sessionEncryptionReadiness()).toEqual({
      required: true,
      configured: false,
      ok: false,
    });
    expect(() => assertSessionEncryptionBootConfig()).toThrow(
      /required in production/,
    );
    expect(() => encryptSessionToken(ACCESS)).toThrow(/must be 64 hex chars/);
  });
});

// --------------------------------------------------------------------------
// Storage seam
// --------------------------------------------------------------------------

describe("EncryptedSessionStorage", () => {
  it("stores ciphertext for both tokens and leaves the caller's session alone", async () => {
    const { rows, storage } = fakeStore();
    const session = offlineSession();

    await new EncryptedSessionStorage(storage).storeSession(session);

    const stored = rows.get(session.id)!;
    expect(stored.accessToken).toMatch(/^v1:default:/);
    expect(stored.refreshToken).toMatch(/^v1:default:/);
    expect(decryptSessionToken(stored.accessToken!)).toBe(ACCESS);
    expect(decryptSessionToken(stored.refreshToken!)).toBe(REFRESH);
    // afterAuth and every authenticated request keep using this object to call
    // the Admin API, so it must still hold the real token.
    expect(session.accessToken).toBe(ACCESS);
    expect(session.refreshToken).toBe(REFRESH);
  });

  it("preserves every non-token field through the copy", async () => {
    const { rows, storage } = fakeStore();
    const expires = new Date("2026-08-01T00:00:00.000Z");
    const session = offlineSession({
      isOnline: true,
      state: "nonce-123",
      expires,
      onlineAccessInfo: {
        expires_in: 86_400,
        associated_user_scope: "read_products",
        associated_user: {
          id: 42,
          first_name: "Ada",
          last_name: "Lovelace",
          email: "ada@example.com",
          email_verified: true,
          account_owner: true,
          locale: "en",
          collaborator: false,
        },
      },
    } as Partial<Session>);

    await new EncryptedSessionStorage(storage).storeSession(session);

    const stored = rows.get(session.id)!;
    expect(stored.id).toBe(session.id);
    expect(stored.shop).toBe(session.shop);
    expect(stored.state).toBe("nonce-123");
    expect(stored.isOnline).toBe(true);
    expect(stored.scope).toBe(session.scope);
    expect(stored.expires).toEqual(expires);
    expect(stored.onlineAccessInfo).toEqual(session.onlineAccessInfo);
  });

  it("round-trips a stored session back to its plaintext tokens", async () => {
    const { storage } = fakeStore();
    const encrypted = new EncryptedSessionStorage(storage);
    const session = offlineSession();

    await encrypted.storeSession(session);
    const loaded = await encrypted.loadSession(session.id);

    expect(loaded?.accessToken).toBe(ACCESS);
    expect(loaded?.refreshToken).toBe(REFRESH);
  });

  it("loads a pre-encryption row unchanged", async () => {
    const { rows, storage } = fakeStore();
    const legacy = offlineSession();
    rows.set(legacy.id, legacy); // plaintext, as written before this shipped

    const loaded = await new EncryptedSessionStorage(storage).loadSession(
      legacy.id,
    );

    expect(loaded?.accessToken).toBe(ACCESS);
    expect(loaded?.refreshToken).toBe(REFRESH);
  });

  it("decrypts every session returned by findSessionsByShop", async () => {
    const { storage } = fakeStore();
    const encrypted = new EncryptedSessionStorage(storage);
    await encrypted.storeSession(offlineSession());
    await encrypted.storeSession(
      offlineSession({ id: "online_test-shop.myshopify.com", isOnline: true }),
    );

    const found = await encrypted.findSessionsByShop("test-shop.myshopify.com");

    expect(found).toHaveLength(2);
    found.forEach((session) => {
      expect(session.accessToken).toBe(ACCESS);
      expect(session.refreshToken).toBe(REFRESH);
    });
  });

  // Offline access tokens now expire, and the library refreshes them silently.
  // A shop whose stored token is already expired AND has no refresh token
  // cannot self-heal — the library's refresh path turns that into a bare 500
  // that error-detail.ts can only record as an opaque failure. This one line is
  // the difference between "needs re-auth" and an anonymous error (docs/
  // monitoring.md, L15).
  describe("unrefreshable offline token signal", () => {
    const EXPIRED = new Date(Date.now() - 60_000);
    const FRESH = new Date(Date.now() + 30 * 60_000);

    /** Load one session through the wrapper and return whatever it logged. */
    async function loadWith(session: Session): Promise<string[]> {
      const { rows, storage } = fakeStore();
      rows.set(session.id, session);
      const lines: string[] = [];
      const spy = vi
        .spyOn(console, "error")
        .mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
      try {
        await new EncryptedSessionStorage(storage).loadSession(session.id);
      } finally {
        spy.mockRestore();
      }
      return lines;
    }

    it("reports an expired offline session that has no refresh token", async () => {
      const lines = await loadWith(
        offlineSession({ refreshToken: undefined, expires: EXPIRED }),
      );

      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        type: "auth",
        level: "error",
        event: "shopify-offline-token-unrefreshable",
        shop: "test-shop.myshopify.com",
      });
    });

    it("stays silent for a session the library can still refresh", async () => {
      // Near-expiry WITH a refresh token is the normal, self-healing case the
      // library handles thousands of times a day; logging it would drown L15.
      expect(await loadWith(offlineSession({ expires: EXPIRED }))).toEqual([]);
      expect(
        await loadWith(offlineSession({ refreshToken: undefined, expires: FRESH })),
      ).toEqual([]);
      // A non-expiring legacy token records no expiry at all.
      expect(
        await loadWith(offlineSession({ refreshToken: undefined })),
      ).toEqual([]);
      // Online sessions are per-user and re-minted on the next request.
      expect(
        await loadWith(
          offlineSession({
            id: "online_test-shop.myshopify.com",
            isOnline: true,
            refreshToken: undefined,
            expires: EXPIRED,
          }),
        ),
      ).toEqual([]);
    });
  });

  it("passes deletes through to the delegate", async () => {
    const { rows, storage } = fakeStore();
    const encrypted = new EncryptedSessionStorage(storage);
    await encrypted.storeSession(offlineSession());
    await encrypted.storeSession(offlineSession({ id: "second" }));

    await encrypted.deleteSession("second");
    expect(rows.has("second")).toBe(false);

    await encrypted.deleteSessions(["offline_test-shop.myshopify.com"]);
    expect(rows.size).toBe(0);
  });

  it("stores a session that has no refresh token", async () => {
    const { rows, storage } = fakeStore();
    const session = offlineSession({ refreshToken: undefined });

    await new EncryptedSessionStorage(storage).storeSession(session);

    expect(rows.get(session.id)!.refreshToken).toBeUndefined();
  });
});

// --------------------------------------------------------------------------
// Backfill sweep
// --------------------------------------------------------------------------

/** In-memory session table with the same keyset/guarded-update contract the
 *  Prisma defaults implement. */
function fakeSessionTable(seed: SessionTokenRow[]) {
  const rows = new Map(seed.map((row) => [row.id, { ...row }]));
  return {
    rows,
    deps: {
      listSessions: async (afterId: string | null, take: number) =>
        [...rows.values()]
          .filter((row) => (afterId === null ? true : row.id > afterId))
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, take)
          .map((row) => ({ ...row })),
      updateSessionTokens: async (
        row: SessionTokenRow,
        next: { access: string | null; refresh: string | null },
      ) => {
        const current = rows.get(row.id);
        if (!current) return 0;
        // Guard on the exact prior values: a live request that stored the
        // session mid-sweep races us out instead of being clobbered.
        if (next.access !== null && current.accessToken !== row.accessToken) return 0;
        if (next.refresh !== null && current.refreshToken !== row.refreshToken) return 0;
        if (next.access !== null) current.accessToken = next.access;
        if (next.refresh !== null) current.refreshToken = next.refresh;
        return 1;
      },
    },
  };
}

const NO_DB = null as never;

describe("session token backfill", () => {
  it("encrypts plaintext rows and leaves already-current rows untouched", async () => {
    const alreadyEncrypted = encryptSessionToken("shpua_already");
    const table = fakeSessionTable([
      { id: "a", accessToken: ACCESS, refreshToken: REFRESH },
      { id: "b", accessToken: alreadyEncrypted, refreshToken: null },
      // An empty token is the adapter's "no token" sentinel in a NOT NULL
      // column; encrypting it would turn a falsy value into a truthy one.
      { id: "c", accessToken: "", refreshToken: null },
    ]);

    const result = await backfillSessionTokenEncryption(NO_DB, table.deps);

    expect(result).toMatchObject({
      scanned: 3,
      encrypted: 1,
      alreadyCurrent: 2,
      raced: 0,
      targetKeyId: "default",
    });
    const a = table.rows.get("a")!;
    expect(a.accessToken).toMatch(/^v1:default:/);
    expect(decryptSessionToken(a.accessToken)).toBe(ACCESS);
    expect(decryptSessionToken(a.refreshToken!)).toBe(REFRESH);
    expect(table.rows.get("b")!.accessToken).toBe(alreadyEncrypted);
    expect(table.rows.get("c")!.accessToken).toBe("");
  });

  it("is idempotent across runs", async () => {
    const table = fakeSessionTable([
      { id: "a", accessToken: ACCESS, refreshToken: REFRESH },
    ]);

    await backfillSessionTokenEncryption(NO_DB, table.deps);
    const afterFirst = { ...table.rows.get("a")! };
    const second = await backfillSessionTokenEncryption(NO_DB, table.deps);

    expect(second).toMatchObject({ scanned: 1, encrypted: 0, alreadyCurrent: 1 });
    expect(table.rows.get("a")).toEqual(afterFirst);
  });

  it("yields to a session stored concurrently instead of clobbering it", async () => {
    const table = fakeSessionTable([
      { id: "a", accessToken: ACCESS, refreshToken: null },
    ]);
    const live = encryptSessionToken("shpua_stored-by-a-live-request");
    const deps = {
      ...table.deps,
      rewrap: (stored: string) => {
        // Simulate the live request landing between the read and the write.
        table.rows.get("a")!.accessToken = live;
        return rewrapSessionToken(stored);
      },
    };

    const result = await backfillSessionTokenEncryption(NO_DB, deps);

    expect(result).toMatchObject({ encrypted: 0, raced: 1 });
    expect(table.rows.get("a")!.accessToken).toBe(live);
  });

  it("paginates past the batch size", async () => {
    const table = fakeSessionTable(
      Array.from({ length: 5 }, (_, index) => ({
        id: `s${index}`,
        accessToken: `${ACCESS}-${index}`,
        refreshToken: null,
      })),
    );

    const result = await backfillSessionTokenEncryption(NO_DB, {
      ...table.deps,
      batchSize: 2,
    });

    expect(result).toMatchObject({ scanned: 5, encrypted: 5 });
  });

  it("verifies remaining rows before and after the sweep", async () => {
    const table = fakeSessionTable([
      { id: "a", accessToken: ACCESS, refreshToken: REFRESH },
      { id: "b", accessToken: encryptSessionToken("shpua_b"), refreshToken: null },
    ]);

    const before = await verifySessionTokensUnderKey("default", NO_DB, table.deps);
    expect(before).toMatchObject({ total: 2, underTarget: 1, remaining: 1, complete: false });

    await backfillSessionTokenEncryption(NO_DB, table.deps);

    const after = await verifySessionTokensUnderKey("default", NO_DB, table.deps);
    expect(after).toMatchObject({ total: 2, remaining: 0, complete: true });
  });

  it("counts a corrupt row as remaining even though its key id looks current", async () => {
    const stored = encryptSessionToken(ACCESS);
    const parts = stored.split(":");
    const ciphertext = Buffer.from(parts[4], "base64");
    ciphertext[0] ^= 0xff;
    parts[4] = ciphertext.toString("base64");
    const table = fakeSessionTable([
      { id: "a", accessToken: parts.join(":"), refreshToken: null },
    ]);

    const verification = await verifySessionTokensUnderKey("default", NO_DB, table.deps);

    expect(verification).toMatchObject({ total: 1, remaining: 1, complete: false });
  });
});
