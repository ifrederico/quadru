import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { SquareCallTimeoutError } from "../app/.server/square/call";
import { SquareApiError, squareFetch } from "../app/.server/square/client";
import { exchangeCode, revokeAccess } from "../app/.server/square/oauth";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/**
 * A request that NEVER answers on its own — the failure mode a deadline
 * exists for. It settles only when the caller's AbortSignal fires, exactly
 * like undici's fetch. A call site that plumbs no signal therefore hangs
 * forever, which is what these tests are here to prevent.
 */
function hangingFetch() {
  return vi.fn(
    (_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        signal.addEventListener("abort", () => reject(abortError()), {
          once: true,
        });
      }),
  );
}

/** Fake-clock milliseconds between `from` and when `promise` settled. */
async function settledAfterMs(
  promise: Promise<unknown>,
  from: number,
  advanceMs: number,
): Promise<{ elapsedMs: number; error: unknown }> {
  let elapsedMs = -1;
  let error: unknown;
  const watched = promise
    .then(() => {
      elapsedMs = Date.now() - from;
    })
    .catch((caught: unknown) => {
      elapsedMs = Date.now() - from;
      error = caught;
    });
  await vi.advanceTimersByTimeAsync(advanceMs);
  await watched;
  return { elapsedMs, error };
}

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Square REST calls are deadline-bounded", () => {
  it("aborts a Square request that never answers, instead of hanging forever", async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const started = Date.now();
    const { elapsedMs, error } = await settledAfterMs(
      squareFetch(SHOP, "/v2/foo"),
      started,
      600_000,
    );

    expect(error).toBeInstanceOf(SquareCallTimeoutError);
    // The worker budget: five bounded attempts inside one 120s operation
    // deadline. Without a per-attempt AbortSignal this never settles at all.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(elapsedMs).toBeLessThanOrEqual(120_000);

    // Every attempt was handed a signal — that is the deadline's teeth.
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as { signal?: AbortSignal }).signal).toBeInstanceOf(
        AbortSignal,
      );
    }
  });

  it("does not make a merchant wait through Square's 30-second Retry-After", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ errors: [{ code: "RATE_LIMITED" }] }, 429, {
        "Retry-After": "30",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const started = Date.now();
    const { elapsedMs, error } = await settledAfterMs(
      squareFetch(SHOP, "/v2/foo", {}, { surface: "INTERACTIVE" }),
      started,
      600_000,
    );

    expect(error).toBeInstanceOf(SquareApiError);
    expect((error as SquareApiError).status).toBe(429);
    // Square asked for 30s per retry; an interactive surface caps every wait
    // at 750ms and the whole operation at 15s. The old client honoured the
    // 30s verbatim, three times over.
    expect(elapsedMs).toBeLessThan(3_000);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("never resends a non-idempotent write after an ambiguous 503", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ errors: [{ code: "API_ERROR" }] }, 503),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { error } = await settledAfterMs(
      squareFetch(SHOP, "/v2/inventory/changes/batch-create", {
        method: "POST",
        body: "{}",
      }),
      Date.now(),
      600_000,
    );

    expect(error).toBeInstanceOf(SquareApiError);
    expect((error as SquareApiError).status).toBe(503);
    // A 503 may have been applied. The old client resent it three more times;
    // the ProviderOperation ledger owns recovery for these now.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries a read after an ambiguous 503, since a repeat cannot double-apply", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ errors: [] }, 503))
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 200));
    vi.stubGlobal("fetch", fetchMock);

    const promise = squareFetch<{ ok: boolean }>(SHOP, "/v2/foo");
    await vi.advanceTimersByTimeAsync(600_000);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Square OAuth calls are deadline-bounded", () => {
  it("aborts a token exchange that never answers", async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const started = Date.now();
    const { elapsedMs, error } = await settledAfterMs(
      exchangeCode("auth-code"),
      started,
      600_000,
    );

    expect(error).toBeInstanceOf(SquareCallTimeoutError);
    // Minting/rotating credentials is not idempotent, so an ambiguous
    // timeout is terminal: one attempt, inside the interactive budget.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(elapsedMs).toBeLessThanOrEqual(15_000);
  });

  it("aborts a revoke that never answers, without holding up the webhook ack", async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const started = Date.now();
    const { elapsedMs, error } = await settledAfterMs(
      revokeAccess("merchant-1", { surface: "WEBHOOK" }),
      started,
      600_000,
    );

    expect(error).toBeInstanceOf(SquareCallTimeoutError);
    // Revoking twice is a no-op, so a timeout IS retried — but the webhook
    // budget bounds the whole thing to 5s so the route can still ack.
    expect(elapsedMs).toBeLessThanOrEqual(5_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("still treats an already-revoked merchant (404) as success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ errors: [] }, 404)),
    );

    await expect(revokeAccess("merchant-1")).resolves.toBeUndefined();
  });
});
