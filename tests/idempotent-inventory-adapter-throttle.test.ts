import { describe, expect, it, vi } from "vitest";
import { GraphqlQueryError, HttpInternalError } from "@shopify/shopify-api";

import {
  createShopifyInventoryAdapter,
  type ShopifyInventoryThrottleOptions,
} from "../app/.server/shopify/idempotent-inventory-adapter";
import type { AdminGraphqlClient } from "../app/.server/shopify-products";

// The exact stored {key,input} body the ledger persists for a set (mirrors the
// fixtures in idempotent-inventory-adapter.test.ts).
const SET_INPUT = {
  name: "available",
  reason: "correction",
  quantities: [
    { inventoryItemId: "gid://shopify/InventoryItem/1", locationId: "gid://shopify/Location/1", quantity: 5, changeFromQuantity: 3 },
  ],
};
const SET_KEY = "set-key-1";
const SET_BODY = JSON.stringify({ key: SET_KEY, input: SET_INPUT });

// A top-level THROTTLED over HTTP 200 → GraphqlQueryError. This is what the real
// @shopify client THROWS; it never resolves a 200 body carrying top-level
// errors. The processed body nests the raw errors under errors.graphQLErrors.
function throttledError(): GraphqlQueryError {
  return new GraphqlQueryError({
    message: "Throttled",
    // The real client passes the raw fetch Response; its typed param is a
    // Record, so cast the faithful Response to match.
    response: new Response(null, {
      status: 200,
      headers: { "x-request-id": "req-throttle" },
    }) as unknown as Record<string, unknown>,
    headers: { "X-Request-Id": ["req-throttle"] },
    body: {
      extensions: {
        cost: {
          requestedQueryCost: 10,
          throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 5, restoreRate: 100 },
        },
      },
      errors: {
        networkStatusCode: 200,
        message: "GraphQL Client: Throttled",
        graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
      },
    },
  });
}

// HTTP 500 → HttpInternalError (a thrown ambiguous outcome).
function internal500(): HttpInternalError {
  return new HttpInternalError({
    message: "Shopify internal error",
    code: 500,
    statusText: "Internal Server Error",
    body: { errors: { networkStatusCode: 500 } },
    headers: {},
  });
}

// The clean-success Response the react-router wrapper resolves.
function successResponse(): Response {
  return new Response(
    JSON.stringify({
      data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [] } },
    }),
  );
}

// Deterministic throttle knobs: no real backoff waits, frozen clock, zero jitter.
const throttle: ShopifyInventoryThrottleOptions = {
  sleep: async () => {},
  now: () => 0,
  random: () => 0,
  log: () => {},
};

describe("createShopifyInventoryAdapter.send — centralized THROTTLED handling (P2-9.3)", () => {
  it("retries a thrown top-level THROTTLED over HTTP 200 and then succeeds", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(throttledError())
      .mockResolvedValueOnce(successResponse());
    const admin = { graphql } as unknown as AdminGraphqlClient;
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      throttle,
    });

    const result = await adapter.send(SET_KEY, SET_BODY);

    // The @idempotent mutation is resent (the THROTTLED request never landed),
    // and the clean second response is a normal USER_ERRORS success.
    expect(result).toMatchObject({ kind: "USER_ERRORS", userErrors: [] });
    expect(graphql).toHaveBeenCalledTimes(2);
    // EXACTLY the stored variables on every resend — never a rebuild.
    for (const call of graphql.mock.calls) {
      expect(call[1]?.variables).toEqual({ input: SET_INPUT, key: SET_KEY });
    }
  });

  it("falls back to AMBIGUOUS when the THROTTLED persists past the budget", async () => {
    const graphql = vi.fn().mockRejectedValue(throttledError());
    const admin = { graphql } as unknown as AdminGraphqlClient;
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      // A tiny budget so the exhaustion path is reached in two attempts.
      throttle: {
        ...throttle,
        budget: { maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 2, maxWaitMs: 2 },
      },
    });

    const result = await adapter.send(SET_KEY, SET_BODY);

    // Nothing landed (the rate limiter rejected every attempt), so the runner
    // reconciles: fail closed to AMBIGUOUS, never a fabricated success/error.
    expect(result.kind).toBe("AMBIGUOUS");
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("still treats a 5xx as a SINGLE-attempt AMBIGUOUS (ledger owns recovery)", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValueOnce(internal500())
      .mockResolvedValueOnce(successResponse());
    const admin = { graphql } as unknown as AdminGraphqlClient;
    const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", {
      throttle,
    });

    const result = await adapter.send(SET_KEY, SET_BODY);

    expect(result.kind).toBe("AMBIGUOUS");
    // A 5xx is NOT retried here — only THROTTLED is absorbed at this layer.
    expect(graphql).toHaveBeenCalledTimes(1);
  });
});
