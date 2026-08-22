import type { SquareConnection } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { decryptToken, encryptToken } from "../app/.server/square/crypto";
import { SQUARE_BASE_URL } from "../app/.server/square/oauth";
import {
  SquareApiError,
  SquareNotConnectedError,
  persistTokens,
  squareFetch,
} from "../app/.server/square/client";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";

/** `initial-*` token values rather than the shared helper's: this file asserts
 *  what a refresh REPLACED, so the pre-refresh values have to be nameable. The
 *  shared expiresAt is already far enough in the future that
 *  getSquareAccessToken's proactive refresh-on-use window does not kick in
 *  unless a test wants it to. */
function makeConnection(overrides: Partial<SquareConnection> = {}): SquareConnection {
  return makeSquareConnection(SHOP, {
    id: "conn-1",
    accessToken: encryptToken("initial-access-token"),
    refreshToken: encryptToken("initial-refresh-token"),
    scopes: "ITEMS_READ",
    ...overrides,
  });
}

function tokenRefreshResponse(overrides: Record<string, unknown> = {}) {
  return jsonResponse({
    access_token: "refreshed-access-token",
    refresh_token: "refreshed-refresh-token",
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    merchant_id: "merchant-1",
    scope: "ITEMS_READ",
    ...overrides,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("squareFetch retries", () => {
  it("retries once after a 429 with Retry-After: 0, then succeeds", async () => {
    vi.useFakeTimers();
    db.squareConnection.findUnique.mockResolvedValue(makeConnection());
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ errors: [] }, 429, { "Retry-After": "0" }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

    const promise = squareFetch<{ ok: boolean }>(SHOP, "/v2/foo");
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(`${SQUARE_BASE_URL}/v2/foo`);
  });

  it("throws SquareApiError(429) after exhausting all retries", async () => {
    vi.useFakeTimers();
    db.squareConnection.findUnique.mockResolvedValue(makeConnection());
    const fetchMock = vi.mocked(fetch);
    // A fresh Response per call, as a real fetch gives: the client drains the
    // body inside each attempt so the deadline covers the download too.
    fetchMock.mockImplementation(async () =>
      jsonResponse({ errors: [{ code: "RATE_LIMITED" }] }, 429, { "Retry-After": "0" }),
    );

    const promise = squareFetch(SHOP, "/v2/foo");
    let caught: unknown;
    const settled = promise.catch((error) => {
      caught = error;
    });

    // The shared provider-call policy's worker budget: 5 attempts total, each
    // retry preceded by equal-jitter exponential backoff (P2-9.1/P2-9.2).
    await vi.advanceTimersByTimeAsync(120_000);
    await settled;

    expect(caught).toBeInstanceOf(SquareApiError);
    expect((caught as SquareApiError).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("squareFetch 401 handling", () => {
  it("refreshes the token once on 401 and retries the request", async () => {
    const connection = makeConnection();
    db.squareConnection.findUnique.mockResolvedValue(connection);

    let mainCalls = 0;
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) {
        return tokenRefreshResponse();
      }
      mainCalls += 1;
      return mainCalls === 1
        ? jsonResponse({ errors: [{ code: "UNAUTHORIZED" }] }, 401)
        : jsonResponse({ ok: true }, 200);
    });

    const result = await squareFetch<{ ok: boolean }>(SHOP, "/v2/foo");

    expect(result).toEqual({ ok: true });

    const tokenCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes("/oauth2/token"),
    );
    expect(tokenCalls).toHaveLength(1);
    expect(mainCalls).toBe(2);

    // Every connection lookup during this flow must be scoped to this shop.
    for (const [args] of db.squareConnection.findUnique.mock.calls) {
      expect(args.where).toEqual({ shop: SHOP });
    }
    expect(db.squareConnection.upsert).toHaveBeenCalledTimes(1);
    expect(db.squareConnection.upsert.mock.calls[0][0].where).toEqual({ shop: SHOP });
  });
});

describe("squareFetch concurrent refresh mutex", () => {
  it("shares a single in-flight refresh across concurrent calls for the same shop", async () => {
    const shop = "shop-concurrent.myshopify.com";
    // Inside the 7-day refresh-on-use window, so getSquareAccessToken
    // proactively refreshes before either request ever calls the endpoint.
    const nearExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
    db.squareConnection.findUnique.mockResolvedValue(
      makeConnection({ shop, expiresAt: nearExpiry }),
    );

    let resolveToken!: (response: Response) => void;
    const tokenResponsePromise = new Promise<Response>((resolve) => {
      resolveToken = resolve;
    });
    let tokenCallCount = 0;

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) {
        tokenCallCount += 1;
        return tokenResponsePromise;
      }
      return jsonResponse({ ok: true }, 200);
    });

    const p1 = squareFetch<{ ok: boolean }>(shop, "/v2/one");
    const p2 = squareFetch<{ ok: boolean }>(shop, "/v2/two");

    resolveToken(tokenRefreshResponse({ merchant_id: "merchant-1" }));

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(tokenCallCount).toBe(1);
  });
});

describe("markAuthFailed staleness guard", () => {
  it("stamps authFailedAt as a compare-and-set on the row the failing credentials were read from", async () => {
    // A reconnect can race an in-flight call: persistTokens writes NEW tokens
    // (clearing authFailedAt) while a 401 earned by the OLD tokens is still on
    // its way to a verdict. An unguarded stamp would latch authFailedAt back
    // onto the healthy row — and the refresh drain's authFailedAt gate would
    // then clear catalog triggers for a shop whose credentials work. Pin that
    // every stamp on the 401 path carries the read row's updatedAt, so a
    // racing write makes the stale stamp miss instead of landing.
    const readAt = new Date("2026-07-27T10:00:00.000Z");
    const connection = makeConnection({ updatedAt: readAt });
    db.squareConnection.findUnique.mockResolvedValue(connection);

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      // The grant is revoked: the API rejects the access token, and the
      // forced refresh's token endpoint rejects the refresh token too.
      if (url.includes("/oauth2/token")) {
        return jsonResponse({ message: "revoked" }, 401);
      }
      return jsonResponse({ errors: [{ code: "UNAUTHORIZED" }] }, 401);
    });

    await expect(squareFetch(SHOP, "/v2/foo")).rejects.toBeInstanceOf(
      SquareNotConnectedError,
    );

    // Both stamp sites fire on this flow — the token-endpoint 4xx inside
    // refreshConnection and the terminal 401 at the squareResponse tail — and
    // each must be guarded on the pre-refresh row it read. NO call may carry a
    // bare { shop } where clause.
    const stamps = db.squareConnection.updateMany.mock.calls;
    expect(stamps.length).toBeGreaterThan(0);
    for (const [args] of stamps) {
      expect(args.where).toEqual({ shop: SHOP, updatedAt: readAt });
      expect(args.data.authFailedAt).toBeInstanceOf(Date);
    }
  });
});

describe("transient token-endpoint failures (Codex adversarial review)", () => {
  it("does NOT latch authFailedAt when the token endpoint throttles (429)", async () => {
    // A 429 is 4xx by status but transient by nature. Latching it would tell a
    // merely throttled shop to reconnect while the drain gate deletes its
    // catalog triggers — a valid grant permanently suspended by rate limiting.
    const connection = makeConnection();
    db.squareConnection.findUnique.mockResolvedValue(connection);

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) {
        // Retry-After: 0 keeps the token endpoint's own retry loop fast, the
        // same convention the 429-exhaustion test above uses.
        return jsonResponse({ message: "throttled" }, 429, {
          "Retry-After": "0",
        });
      }
      return jsonResponse({ errors: [{ code: "UNAUTHORIZED" }] }, 401);
    });

    vi.useFakeTimers();
    let caught: unknown;
    const call = squareFetch(SHOP, "/v2/catalog/search", {
      method: "POST",
    }).catch((error: unknown) => {
      caught = error;
    });
    await vi.runAllTimersAsync();
    await call;
    expect(caught).toBeDefined();
    // The transient failure keeps its own identity instead of being converted
    // into "please reconnect Square"…
    expect(caught).not.toBeInstanceOf(SquareNotConnectedError);
    // …and, the property under test: no stamp landed anywhere.
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
  });

  it("a thrown connection lookup does not burn the single forced refresh (no bare stamp path)", async () => {
    // refreshedOnce is latched only after a connection row is read. If the
    // read throws, the policy retry must re-enter the refresh branch — the old
    // ordering skipped it, reached the terminal-401 tail with no row in hand,
    // and stamped authFailedAt by shop alone.
    const connection = makeConnection();
    let lookups = 0;
    db.squareConnection.findUnique.mockImplementation(async () => {
      lookups += 1;
      if (lookups === 2) throw new Error("transient lookup failure");
      return connection;
    });

    let mainCalls = 0;
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) return tokenRefreshResponse();
      mainCalls += 1;
      // 401 until a refresh has happened (two 401s: attempt 1's branch dies on
      // the lookup, attempt 2's branch refreshes), then 200.
      return mainCalls <= 2
        ? jsonResponse({ errors: [{ code: "UNAUTHORIZED" }] }, 401)
        : jsonResponse({ ok: true }, 200);
    });

    // Fake timers: the retry after the thrown lookup waits out a real backoff
    // otherwise.
    vi.useFakeTimers();
    const call = squareFetch<{ ok: boolean }>(SHOP, "/v2/foo");
    await vi.runAllTimersAsync();
    const result = await call;
    expect(result).toEqual({ ok: true });
    const tokenCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes("/oauth2/token"),
    );
    expect(tokenCalls).toHaveLength(1);
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
  });
});

describe("persistTokens durable make-up refresh (Codex adversarial review)", () => {
  const tokens = {
    access_token: "new-access",
    refresh_token: "new-refresh",
    expires_at: new Date(Date.now() + 1000).toISOString(),
    merchant_id: "merchant-1",
    scope: "ITEMS_READ",
  };

  it("enqueues a durable SquareRefreshTrigger in the same transaction when clearing a latch", async () => {
    // While the latch was set the drain gate cleared every trigger without
    // contacting Square, and the reconnect callback's startDeltaRefresh is
    // detached and best-effort. The durable row is the crash-safe record that
    // catalog work is owed.
    db.squareConnection.findUnique.mockResolvedValue(
      makeConnection({ authFailedAt: new Date("2026-07-27T01:52:00.000Z") }),
    );
    await persistTokens(SHOP, tokens);

    expect(db.squareRefreshTrigger.upsert).toHaveBeenCalledTimes(1);
    const args = db.squareRefreshTrigger.upsert.mock.calls[0][0];
    expect(args.where).toEqual({ shop: SHOP });
    expect(args.create.runAfter).toBeInstanceOf(Date);
  });

  it("does not enqueue one on an ordinary token rotation (no latch to clear)", async () => {
    db.squareConnection.findUnique.mockResolvedValue(makeConnection());
    await persistTokens(SHOP, tokens);
    expect(db.squareRefreshTrigger.upsert).not.toHaveBeenCalled();
  });
});

describe("persistTokens", () => {
  it("stores encrypted tokens and the granted scopes", async () => {
    const tokens = {
      access_token: "plaintext-access-token",
      refresh_token: "plaintext-refresh-token",
      expires_at: new Date(Date.now() + 1000).toISOString(),
      merchant_id: "merchant-9",
      scope: "ITEMS_READ INVENTORY_READ",
    };

    await persistTokens(SHOP, tokens);

    expect(db.squareConnection.upsert).toHaveBeenCalledTimes(1);
    const args = db.squareConnection.upsert.mock.calls[0][0];
    expect(args.where).toEqual({ shop: SHOP });

    expect(args.create.accessToken).not.toBe(tokens.access_token);
    expect(args.create.refreshToken).not.toBe(tokens.refresh_token);
    expect(decryptToken(args.create.accessToken)).toBe(tokens.access_token);
    expect(decryptToken(args.create.refreshToken)).toBe(tokens.refresh_token);
    expect(args.create.scopes).toBe(tokens.scope);
    expect(db.sidekickReadState.upsert).toHaveBeenCalledWith({
      where: { shop: SHOP },
      create: { shop: SHOP, squareConnected: true },
      update: { squareConnected: true },
    });
  });
});
