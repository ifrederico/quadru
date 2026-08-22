import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  SquareNotConnectedError,
  SquareTokenRefreshBlockedError,
  setSquareTokenWritesBlocked,
  squareFetch,
} from "../app/.server/square/client";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-readonly.myshopify.com";

/** The kill switch is process-global and deliberately one-way, so it lives in
 *  its own file rather than in square-client.test.ts: flipping it there would
 *  silently disarm the refresh behaviour every other case in that file asserts.
 *  Vitest isolates module state per test file (default `isolate`), so setting it
 *  at module scope here cannot leak into the rest of the suite. */
setSquareTokenWritesBlocked();

const tokenCalls = (fetchMock: ReturnType<typeof vi.mocked<typeof fetch>>) =>
  fetchMock.mock.calls.filter(([input]) =>
    String(input).includes("/oauth2/token"),
  );

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("read-only script mode blocks Square token rotation", () => {
  it("throws instead of refreshing a near-expiry token, without calling Square at all", async () => {
    // The proactive refresh-on-use window (7 days) is what makes a "read only"
    // script rotate tokens: merely READING through squareFetch is enough. Square
    // invalidates the old refresh token on use, so against a copy of the
    // production database this would brick the live connection.
    const nearExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { expiresAt: nearExpiry }),
    );
    const fetchMock = vi.mocked(fetch);

    await expect(squareFetch(SHOP, "/v2/foo")).rejects.toBeInstanceOf(
      SquareTokenRefreshBlockedError,
    );

    // Nothing was sent anywhere: the throw happens in getSquareAccessToken,
    // before the retry driver and before the first request.
    expect(fetchMock).not.toHaveBeenCalled();
    // …and no token was persisted, in any shape.
    expect(db.squareConnection.upsert).not.toHaveBeenCalled();
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.upsert).not.toHaveBeenCalled();
    expect(db.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("does not force a refresh on 401, and stamps no authFailedAt", async () => {
    // The other rotation path: a 401 mid-call normally forces one refresh. When
    // blocked it must fall through to the terminal path instead — and the
    // health stamp is itself a write that would latch the LIVE shop's
    // authFailedAt, gating its refresh drain.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP),
    );
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () =>
      jsonResponse({ errors: [{ code: "UNAUTHORIZED" }] }, 401),
    );

    await expect(squareFetch(SHOP, "/v2/foo")).rejects.toBeInstanceOf(
      SquareNotConnectedError,
    );

    // A 401 classifies AUTH, which the provider policy never retries, so the
    // call ends after exactly one attempt with no token endpoint contacted.
    expect(tokenCalls(fetchMock)).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
    expect(db.squareConnection.upsert).not.toHaveBeenCalled();
  });

  it("still serves ordinary reads on a healthy token", async () => {
    // The switch must fail closed only on the token-touching paths; a report
    // that could never read anything would be useless.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP),
    );
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }, 200));

    await expect(squareFetch<{ ok: boolean }>(SHOP, "/v2/foo")).resolves.toEqual(
      { ok: true },
    );
    expect(tokenCalls(fetchMock)).toHaveLength(0);
    expect(db.squareConnection.upsert).not.toHaveBeenCalled();
  });
});
