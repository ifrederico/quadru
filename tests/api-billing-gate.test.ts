import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  apiBillingDecision,
  cachedApiBillingDecision,
} from "../app/.server/shopify/api-billing-gate";
import {
  cachedShopifyBillingAccess,
  checkShopifyBillingAccess,
  clearShopifyAppPricingCache,
} from "../app/.server/shopify/app-pricing";

const SHOP = "managed.myshopify.com";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The Admin half of the check: the constant app and shop ids the Partner API
 *  query needs. Counted as well as stubbed, because "does this cost a round
 *  trip" is the question the cache-only path exists to answer. */
function adminGraphqlWith() {
  return vi.fn(async () =>
    jsonResponse({
      data: {
        shop: { id: "gid://shopify/Shop/5678" },
        currentAppInstallation: { app: { id: "gid://shopify/App/1234" } },
      },
    }),
  );
}

function partnerFetch(activeSubscription: unknown) {
  return vi.fn(async () => jsonResponse({ data: { activeSubscription } }));
}

function enableGate() {
  vi.stubEnv("SHOPIFY_APP_PRICING_ENABLED", "true");
  vi.stubEnv("SHOPIFY_PARTNER_ORGANIZATION_ID", "2468");
  vi.stubEnv("SHOPIFY_PARTNER_ACCESS_TOKEN", "partner-token");
}

beforeEach(() => {
  clearShopifyAppPricingCache();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("cache-only billing lookup", () => {
  it("reports a miss rather than a denial, and never awaits anything", () => {
    enableGate();

    expect(cachedShopifyBillingAccess(SHOP)).toBeNull();
  });

  it("expires a cached contract on its TTL rather than serving it forever", async () => {
    enableGate();
    let clock = 1_000;
    await checkShopifyBillingAccess({
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
      fetchImpl: partnerFetch({ items: [{ handle: "quadru-monthly" }] }),
      now: () => clock,
    });

    expect(cachedShopifyBillingAccess(SHOP, () => clock)?.hasAccess).toBe(true);

    clock += 60_001;
    expect(cachedShopifyBillingAccess(SHOP, () => clock)).toBeNull();
  });

  it("matches the shop domain the way the check stored it", async () => {
    enableGate();
    await checkShopifyBillingAccess({
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
      fetchImpl: partnerFetch({ items: [] }),
    });

    expect(cachedShopifyBillingAccess(` ${SHOP.toUpperCase()} `)).not.toBeNull();
  });
});

describe("cachedApiBillingDecision", () => {
  // The whole point of the cache-only path: Sidekick's budget is 650 ms for the
  // entire request, and the live check is an unbounded Admin GraphQL round trip
  // plus a Partner API call allowed five seconds.
  it("marks a cache miss unverified because entitlement has not been proven", () => {
    enableGate();

    expect(cachedApiBillingDecision(SHOP)).toBe("unverified");
  });

  it("allows every shop while the gate is switched off", () => {
    expect(cachedApiBillingDecision(SHOP, {})).toBe("allowed");
  });

  // A deployment fault must not silently grant paid API work.
  it("marks an enabled but misconfigured gate unverified", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(
      cachedApiBillingDecision(SHOP, { SHOPIFY_APP_PRICING_ENABLED: "true" }),
    ).toBe("unverified");
    expect(error).toHaveBeenCalled();

    error.mockRestore();
  });

  it("allows a shop whose contract is cached", async () => {
    enableGate();
    await checkShopifyBillingAccess({
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
      fetchImpl: partnerFetch({ items: [{ handle: "quadru-monthly" }] }),
    });

    expect(cachedApiBillingDecision(SHOP)).toBe("allowed");
  });
});

describe("cache-only denial (Codex P1: the deny branch must be reachable)", () => {
  it("denies on the API surface once a document route has confirmed no contract", async () => {
    enableGate();
    // A document route runs the enforcing check and gets a definitive deny...
    await checkShopifyBillingAccess({
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
      fetchImpl: partnerFetch(null),
    });

    // ...and the zero-I/O API check can now actually say so, instead of the
    // deny branch being dead because only positives were ever cached.
    expect(cachedShopifyBillingAccess(SHOP)?.hasAccess).toBe(false);
    expect(cachedApiBillingDecision(SHOP)).toBe("denied");
  });

  it("forgets the denial the moment a subscription is confirmed", async () => {
    enableGate();
    const request = {
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
    };
    await checkShopifyBillingAccess({
      ...request,
      fetchImpl: partnerFetch(null),
    });
    expect(cachedApiBillingDecision(SHOP)).toBe("denied");

    // The subscriber's very next confirmed check clears the negative — a new
    // subscriber must not stay locked out of Sidekick for a TTL.
    await checkShopifyBillingAccess({
      ...request,
      fetchImpl: partnerFetch({ items: [{ handle: "quadru-monthly" }] }),
    });
    expect(cachedApiBillingDecision(SHOP)).toBe("allowed");
  });

  it("expires the cached denial on its TTL", async () => {
    enableGate();
    let clock = 1_000;
    await checkShopifyBillingAccess({
      shop: SHOP,
      adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
      config: { organizationId: "2468", accessToken: "partner-token" },
      fetchImpl: partnerFetch(null),
      now: () => clock,
    });
    expect(cachedShopifyBillingAccess(SHOP, () => clock)?.hasAccess).toBe(false);

    clock += 60_001;
    expect(cachedShopifyBillingAccess(SHOP, () => clock)).toBeNull();
  });
});

describe("apiBillingDecision", () => {
  it("denies a shop the Partner API says has no contract", async () => {
    enableGate();
    const adminGraphql = adminGraphqlWith();

    await expect(
      apiBillingDecision({
        shop: SHOP,
        adminGraphql: adminGraphql as unknown as AdminGraphqlClient,
        fetchImpl: partnerFetch(null),
      }),
    ).resolves.toBe("denied");
  });

  it("allows a shop with an active contract, and answers the next call from cache", async () => {
    enableGate();
    const adminGraphql = adminGraphqlWith();
    const fetchImpl = partnerFetch({ items: [{ handle: "quadru-monthly" }] });

    await expect(
      apiBillingDecision({
        shop: SHOP,
        adminGraphql: adminGraphql as unknown as AdminGraphqlClient,
        fetchImpl,
      }),
    ).resolves.toBe("allowed");

    await expect(
      apiBillingDecision({
        shop: SHOP,
        adminGraphql: adminGraphql as unknown as AdminGraphqlClient,
        fetchImpl,
      }),
    ).resolves.toBe("allowed");
    expect(adminGraphql).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // No transport or timeout outcome is proof of an active contract.
  it("marks a Partner API failure unverified", async () => {
    enableGate();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      apiBillingDecision({
        shop: SHOP,
        adminGraphql: adminGraphqlWith() as unknown as AdminGraphqlClient,
        fetchImpl: vi.fn(async () => {
          throw new Error("partners.shopify.com unreachable");
        }),
      }),
    ).resolves.toBe("unverified");
    expect(error).toHaveBeenCalled();

    error.mockRestore();
  });

  it("returns unverified, rather than hanging, when the check outlives its deadline", async () => {
    enableGate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const decision = apiBillingDecision({
      shop: SHOP,
      adminGraphql: (async () => {
        await blocked;
        return jsonResponse({ data: {} });
      }) as unknown as AdminGraphqlClient,
      fetchImpl: partnerFetch(null),
      timeoutMs: 5,
    });

    await expect(decision).resolves.toBe("unverified");
    expect(warn).toHaveBeenCalled();

    // The loser of the race is not cancelled; let it finish so its rejection is
    // handled by the check's own catch rather than by the process.
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    warn.mockRestore();
    error.mockRestore();
  });

  it("allows every shop while the gate is switched off, without any I/O", async () => {
    const adminGraphql = adminGraphqlWith();

    await expect(
      apiBillingDecision({
        shop: SHOP,
        adminGraphql: adminGraphql as unknown as AdminGraphqlClient,
      }),
    ).resolves.toBe("allowed");
    expect(adminGraphql).not.toHaveBeenCalled();
  });
});
