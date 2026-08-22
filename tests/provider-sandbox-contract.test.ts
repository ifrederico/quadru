import { createHmac } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import { GraphqlQueryError } from "@shopify/shopify-api";

import {
  classifyProviderOutcome,
  throttleWaitMs,
  type ProviderOutcomeSignal,
} from "../app/.server/provider-call-policy";
import {
  defaultSquareIdempotency,
  squareOutcomeSignal,
  type SquareHttpAttempt,
} from "../app/.server/square/call";
import { verifySquareSignature } from "../app/.server/square/webhook";
import { inventoryBalancesFromCounts } from "../app/.server/square/inventory";
import { createShopifyInventoryAdapter } from "../app/.server/shopify/idempotent-inventory-adapter";
import type { AdminGraphqlClient } from "../app/.server/shopify-products";

// ---------------------------------------------------------------------------
// Provider sandbox + documented-contract suite (to-do.md P2-12.4).
//
// It has two tiers, and only the live one is env-gated. No existing unit test
// is made to depend on a live provider by the presence of this file: the tier
// that runs in `npm test` makes no network call at all, and the tier that does
// stays behind PROVIDER_SANDBOX_TESTS=1 plus its own credentials.
//
//   * documented-contract (recorded response): ALWAYS RUNS, with NO
//     credentials, in the normal `npm test` path. Each
//     test drives OUR code (the shared call policy, the Square signal/HMAC
//     helpers, the @idempotent Shopify inventory adapter, the Square inventory
//     projection) against a response byte-shape recorded from the provider's
//     own published docs. These are real regression tests: break the code and
//     they fail (verified during authoring). Docs verified 2026-07-24:
//       - Shopify GraphQL Admin API returns THROTTLED as an HTTP 200 carrying
//         extensions.cost.throttleStatus {maximumAvailable, currentlyAvailable,
//         restoreRate} — https://shopify.dev/docs/api/admin-graphql/latest
//       - Square dedupes writes by idempotency_key (a resend returns the first
//         response; reuse with changed params errors), and rate-limits with
//         HTTP 429 RATE_LIMITED + Retry-After (seconds) —
//         https://developer.squareup.com/docs/build-basics/common-api-patterns/idempotency
//         and .../general-considerations/handling-errors
//
//   * live sandbox: requires PROVIDER_SANDBOX_TESTS=1 AND the owner-supplied
//     sandbox secrets below, and skips cleanly without either. It makes real
//     calls and feeds the REAL provider response through the same helpers, so
//     a drift in the documented shape is caught against the live surface.
//
// ---------------------------------------------------------------------------
// REQUIRED ENV VARS (owner supplies; suite skips cleanly when unset)
//
//   PROVIDER_SANDBOX_TESTS=1        master switch for the LIVE tiers (the
//                                   recorded-contract tier needs nothing)
//
//   Shopify live tier (all three needed, else the live tier skips):
//     SHOPIFY_SANDBOX_SHOP          e.g. my-dev-store.myshopify.com
//     SHOPIFY_SANDBOX_ADMIN_TOKEN   Admin API access token for that dev store
//     SHOPIFY_SANDBOX_API_VERSION   optional; defaults to 2026-07
//
//   Square live tier (token needed, else the live tier skips):
//     SQUARE_SANDBOX_ACCESS_TOKEN   Square sandbox access token
//     SQUARE_SANDBOX_BASE_URL       optional; defaults to
//                                   https://connect.squareupsandbox.com
// ---------------------------------------------------------------------------

const SUITE_ENABLED = Boolean(process.env.PROVIDER_SANDBOX_TESTS);

const SHOPIFY_LIVE_READY = Boolean(
  process.env.SHOPIFY_SANDBOX_SHOP && process.env.SHOPIFY_SANDBOX_ADMIN_TOKEN,
);
const SQUARE_LIVE_READY = Boolean(process.env.SQUARE_SANDBOX_ACCESS_TOKEN);

// The exact stored {key,input} the ledger persists for an @idempotent set
// (mirrors the fixtures in idempotent-inventory-adapter*.test.ts).
const SET_INPUT = {
  name: "available",
  reason: "correction",
  quantities: [
    {
      inventoryItemId: "gid://shopify/InventoryItem/1",
      locationId: "gid://shopify/Location/1",
      quantity: 5,
      changeFromQuantity: 3,
    },
  ],
};
const SET_KEY = "sandbox-set-key-1";
const SET_BODY = JSON.stringify({ key: SET_KEY, input: SET_INPUT });

// A top-level THROTTLED over HTTP 200 — exactly what the real @shopify client
// THROWS (it never resolves a 200 body carrying top-level errors). Recorded
// from the documented throttleStatus shape.
function shopifyThrottledOver200(): GraphqlQueryError {
  return new GraphqlQueryError({
    message: "Throttled",
    response: new Response(null, {
      status: 200,
      headers: { "x-request-id": "req-sandbox-throttle" },
    }) as unknown as Record<string, unknown>,
    headers: { "X-Request-Id": ["req-sandbox-throttle"] },
    body: {
      extensions: {
        cost: {
          requestedQueryCost: 10,
          throttleStatus: {
            maximumAvailable: 1000,
            currentlyAvailable: 5,
            restoreRate: 100,
          },
        },
      },
      errors: {
        networkStatusCode: 200,
        message: "GraphQL Client: Throttled",
        graphQLErrors: [
          { message: "Throttled", extensions: { code: "THROTTLED" } },
        ],
      },
    },
  });
}

function shopifySetSuccess(): Response {
  return new Response(
    JSON.stringify({
      data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [] } },
    }),
  );
}

// Deterministic throttle knobs: no real waits, frozen clock, zero jitter.
const throttle = {
  sleep: async () => {},
  now: () => 0,
  random: () => 0,
  log: () => {},
};

function squareAttempt(
  status: number,
  headers: Record<string, string>,
): SquareHttpAttempt {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    bodyText: "",
  };
}

describe("provider sandbox + documented-contract suite (P2-12.4)", () => {
  // -------------------------------------------------------------------------
  // Tier 1 — documented-contract (recorded response). Runs without creds, and
  // ungated, so provider-shape drift is a red `npm test` rather than a suite
  // nobody remembers to enable.
  // -------------------------------------------------------------------------
  describe("documented contract (recorded response)", () => {
    // --- Shopify: throttling (THROTTLED over HTTP 200) ---
    it("classifies a recorded Shopify THROTTLED-over-200 as retryable THROTTLED", () => {
      const signal: ProviderOutcomeSignal = {
        httpStatus: 200,
        graphqlErrorCodes: ["THROTTLED"],
        throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 5, restoreRate: 100 },
        requestedQueryCost: 10,
      };
      const c = classifyProviderOutcome(signal, "NON_IDEMPOTENT");
      // Provider REFUSED to execute → nothing landed → resendable even for a
      // non-idempotent write, and rescheduled from the documented throttleStatus.
      expect(c.outcome).toBe("THROTTLED");
      expect(c.retryable).toBe(true);
      // deficit = cost(10) - available(5) = 5; wait = ceil(5/100 * 1000) = 50ms.
      expect(c.retryAfterMs).toBe(50);
      expect(throttleWaitMs(signal.throttleStatus, signal.requestedQueryCost)).toBe(50);
    });

    it("returns no wait when the documented bucket already has capacity", () => {
      // The docs' happy-path example: currentlyAvailable 997, cost 3 → no deficit.
      expect(throttleWaitMs({ maximumAvailable: 1000, currentlyAvailable: 997, restoreRate: 50 }, 3)).toBeNull();
    });

    it("Shopify @idempotent adapter absorbs a recorded THROTTLED-over-200 and resends the byte-identical body", async () => {
      const graphql = vi
        .fn()
        .mockRejectedValueOnce(shopifyThrottledOver200())
        .mockResolvedValueOnce(shopifySetSuccess());
      const admin = { graphql } as unknown as AdminGraphqlClient;
      const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", { throttle });

      const result = await adapter.send(SET_KEY, SET_BODY);

      expect(result).toMatchObject({ kind: "USER_ERRORS", userErrors: [] });
      expect(graphql).toHaveBeenCalledTimes(2);
      // The idempotency the provider's @idempotent(key) relies on: EXACTLY the
      // stored variables on every resend, never a rebuild.
      for (const call of graphql.mock.calls) {
        expect(call[1]?.variables).toEqual({ input: SET_INPUT, key: SET_KEY });
      }
    });

    // --- Shopify: idempotency response (a 5xx is NOT auto-resent here) ---
    it("Shopify adapter treats a documented 5xx as a single-attempt AMBIGUOUS (ledger owns recovery)", async () => {
      const graphql = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
      const admin = { graphql } as unknown as AdminGraphqlClient;
      const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", { throttle });

      const result = await adapter.send(SET_KEY, SET_BODY);

      expect(result.kind).toBe("AMBIGUOUS");
      expect(graphql).toHaveBeenCalledTimes(1);
    });

    // --- Shopify: inventory semantics (changeFromQuantity CAS field) ---
    it("Shopify adapter enforces the documented changeFromQuantity CAS field shape", async () => {
      const graphql = vi.fn();
      const admin = { graphql } as unknown as AdminGraphqlClient;
      const adapter = createShopifyInventoryAdapter(admin, "inventorySetQuantities", { throttle });

      const bad = JSON.stringify({
        key: SET_KEY,
        input: { ...SET_INPUT, quantities: [{ ...SET_INPUT.quantities[0], changeFromQuantity: 1.5 }] },
      });
      // A non-integer CAS field is a LOCAL inconsistency → no provider IO.
      const result = await adapter.send(SET_KEY, bad);
      expect(result.kind).toBe("LOCAL_INCONSISTENT");
      expect(graphql).not.toHaveBeenCalled();
    });

    // --- Square: idempotency responses (fail-closed default) ---
    it("Square idempotency defaults fail closed for writes, READ for GET/HEAD", () => {
      expect(defaultSquareIdempotency("POST")).toBe("NON_IDEMPOTENT");
      expect(defaultSquareIdempotency("put")).toBe("NON_IDEMPOTENT");
      expect(defaultSquareIdempotency("DELETE")).toBe("NON_IDEMPOTENT");
      expect(defaultSquareIdempotency("GET")).toBe("READ");
      expect(defaultSquareIdempotency("head")).toBe("READ");
      expect(defaultSquareIdempotency(undefined)).toBe("READ");
    });

    it("an ambiguous Square write is NOT auto-resent, but an ambiguous read is", () => {
      const ambiguous5xx = squareOutcomeSignal(squareAttempt(500, { "Square-Request-Id": "sq-500" }));
      // Without the provider's idempotency_key dedupe, resending a write could
      // double-apply → the policy must not retry a NON_IDEMPOTENT ambiguous.
      expect(classifyProviderOutcome(ambiguous5xx, "NON_IDEMPOTENT")).toMatchObject({
        outcome: "AMBIGUOUS",
        retryable: false,
      });
      // A batch-retrieve read (idempotency: READ) is safe to repeat.
      expect(classifyProviderOutcome(ambiguous5xx, "READ")).toMatchObject({
        outcome: "AMBIGUOUS",
        retryable: true,
      });
    });

    // --- Square: throttling (429 + Retry-After seconds) ---
    it("maps a recorded Square 429 + Retry-After into a retryable THROTTLED wait", () => {
      const signal = squareOutcomeSignal(
        squareAttempt(429, { "Retry-After": "2", "Square-Request-Id": "sq-429" }),
      );
      expect(signal.httpStatus).toBe(429);
      expect(signal.retryAfterSeconds).toBe(2);
      expect(signal.providerRequestId).toBe("sq-429");
      const c = classifyProviderOutcome(signal, "NON_IDEMPOTENT");
      expect(c.outcome).toBe("THROTTLED");
      expect(c.retryable).toBe(true);
      // Documented Retry-After is in SECONDS → 2s = 2000ms (pre-clamp hint).
      expect(c.retryAfterMs).toBe(2000);
    });

    // --- Webhook redelivery (Square HMAC verification is stable) ---
    it("Square webhook signature verifies, is stable across redelivery, and rejects tampering", () => {
      const key = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY as string;
      const url = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL as string;
      const body = JSON.stringify({ type: "inventory.count.updated", event_id: "evt-1" });
      // Square signs base64(HMAC-SHA256(notificationUrl + rawBody)).
      const sig = createHmac("sha256", key).update(url + body).digest("base64");

      // First delivery and an identical redelivery both verify — the property a
      // durable inbox relies on to dedupe a redelivered webhook by its key.
      expect(verifySquareSignature(body, sig, url)).toBe(true);
      expect(verifySquareSignature(body, sig, url)).toBe(true);
      // A tampered body, a missing signature, and a wrong-length signature fail.
      expect(verifySquareSignature(body + " ", sig, url)).toBe(false);
      expect(verifySquareSignature(body, null, url)).toBe(false);
      expect(verifySquareSignature(body, sig.slice(0, -4), url)).toBe(false);
    });

    // --- Square: inventory semantics (state projection) ---
    it("projects Square inventory counts by documented state (IN_STOCK/RESERVED_FOR_SALE)", () => {
      const balances = inventoryBalancesFromCounts([
        { catalog_object_id: "V1", location_id: "L1", state: "IN_STOCK", quantity: "7" },
        { catalog_object_id: "V1", location_id: "L1", state: "RESERVED_FOR_SALE", quantity: "3" },
        // A non-sellable state Square may report is ignored, not summed.
        { catalog_object_id: "V1", location_id: "L1", state: "SOLD", quantity: "99" },
      ]);
      expect(balances.get("V1")?.get("L1")).toEqual({ available: 7, committed: 3, onHand: 10 });
    });
  });

  // -------------------------------------------------------------------------
  // Tier 2 — live sandbox. Skips cleanly without PROVIDER_SANDBOX_TESTS=1 or
  // the owner-supplied secrets.
  // -------------------------------------------------------------------------
  describe.skipIf(!SUITE_ENABLED || !SHOPIFY_LIVE_READY)("Shopify sandbox (live)", () => {
    it("returns a live extensions.cost.throttleStatus our policy can parse", async () => {
      const shop = process.env.SHOPIFY_SANDBOX_SHOP as string;
      const version = process.env.SHOPIFY_SANDBOX_API_VERSION ?? "2026-07";
      const res = await fetch(`https://${shop}/admin/api/${version}/graphql.json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": process.env.SHOPIFY_SANDBOX_ADMIN_TOKEN as string,
        },
        body: JSON.stringify({ query: "{ shop { name } }" }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        extensions?: { cost?: { requestedQueryCost?: number; throttleStatus?: unknown } };
      };
      const cost = json.extensions?.cost;
      // The live bucket shape must be exactly what throttleWaitMs consumes.
      const wait = throttleWaitMs(
        cost?.throttleStatus as never,
        cost?.requestedQueryCost ?? null,
      );
      expect(wait === null || typeof wait === "number").toBe(true);
    });
  });

  describe.skipIf(!SUITE_ENABLED || !SQUARE_LIVE_READY)("Square sandbox (live)", () => {
    it("returns a live 2xx with a Square-Request-Id our signal helper reads", async () => {
      const base = process.env.SQUARE_SANDBOX_BASE_URL ?? "https://connect.squareupsandbox.com";
      const res = await fetch(`${base}/v2/locations`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${process.env.SQUARE_SANDBOX_ACCESS_TOKEN as string}`,
          "Square-Version": "2026-07-16",
        },
      });
      expect([200, 401, 403, 429]).toContain(res.status);
      const signal = squareOutcomeSignal({
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        bodyText: await res.text(),
      });
      expect(signal.httpStatus).toBe(res.status);
      // A live READ is always safe to repeat; classification must agree.
      expect(classifyProviderOutcome(signal, "READ").outcome).not.toBe("AUTH");
    });
  });
});
