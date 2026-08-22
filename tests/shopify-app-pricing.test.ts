import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertShopifyAppPricingBootConfig,
  checkShopifyBillingAccess,
  checkShopifyBillingAccessForRequest,
  clearShopifyAppPricingCache,
  forgetShopifyAppPricingShop,
  SHOPIFY_APP_PRICING_CACHE_TTL_MS,
  SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES,
  SHOPIFY_APP_PRICING_STALE_GRACE_MS,
  SHOPIFY_PARTNER_API_VERSION,
  shopifyAppPricingConfig,
  shopifyAppPricingPlansUrl,
  shopifyAppPricingReadiness,
} from "../app/.server/shopify/app-pricing";

/** A handle Quadru's Partner Dashboard really entitles. Read from the exported
 *  set so adding a plan cannot silently make this suite assert the old one. */
const ENTITLED_HANDLE = SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES[0];

function subscriptionResponse(
  handle: string,
  trialEndsAt: string | null = null,
): Response {
  return jsonResponse({
    data: { activeSubscription: { items: [{ handle }], trialEndsAt } },
  });
}

/** No sleeping in tests: the retry and post-approval paths are asserted by the
 *  delays they ASK for, not by wall-clock time. */
function recordingSleep(): {
  sleep: (ms: number) => Promise<void>;
  delays: number[];
} {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function adminGraphqlWith(): AdminGraphqlClient {
  return vi.fn(async () =>
    jsonResponse({
      data: {
        shop: { id: "gid://shopify/Shop/5678" },
        currentAppInstallation: {
          app: { id: "gid://shopify/App/1234" },
        },
      },
    }),
  ) as unknown as AdminGraphqlClient;
}

const config = {
  organizationId: "2468",
  accessToken: "partner-token",
};

beforeEach(() => {
  clearShopifyAppPricingCache();
  // The gate's own logging is structured and deliberately loud; silence it so a
  // deliberately failing path does not print a wall of JSON in the suite.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Shopify App Pricing configuration", () => {
  it("disables the billing gate unless the switch is explicitly enabled", () => {
    expect(shopifyAppPricingConfig("shop-a.myshopify.com", {})).toBeNull();
    expect(
      shopifyAppPricingConfig("shop-a.myshopify.com", {
        SHOPIFY_APP_PRICING_ENABLED: "false",
      }),
    ).toBeNull();
  });

  it("can enable the draft flow for only a named development shop", () => {
    const env = {
      SHOPIFY_APP_PRICING_ENABLED: "false",
      SHOPIFY_APP_PRICING_TEST_SHOPS:
        "other.myshopify.com, DEV-STORE.myshopify.com ",
      SHOPIFY_PARTNER_ORGANIZATION_ID: "2468",
      SHOPIFY_PARTNER_ACCESS_TOKEN: "partner-token",
    };

    expect(shopifyAppPricingConfig("merchant.myshopify.com", env)).toBeNull();
    expect(shopifyAppPricingConfig("dev-store.myshopify.com", env)).toEqual(
      config,
    );
  });

  it("requires both Partner API credentials when enabled", () => {
    expect(() =>
      shopifyAppPricingConfig("shop-a.myshopify.com", {
        SHOPIFY_APP_PRICING_ENABLED: "true",
      }),
    ).toThrow(
      "SHOPIFY_PARTNER_ORGANIZATION_ID and SHOPIFY_PARTNER_ACCESS_TOKEN",
    );

    expect(
      shopifyAppPricingConfig("shop-a.myshopify.com", {
        SHOPIFY_APP_PRICING_ENABLED: "true",
        SHOPIFY_PARTNER_ORGANIZATION_ID: "2468",
        SHOPIFY_PARTNER_ACCESS_TOKEN: "partner-token",
      }),
    ).toEqual(config);
  });

  it("builds Shopify's hosted plan-selection URL", () => {
    expect(
      shopifyAppPricingPlansUrl("cool-shop.myshopify.com", "quadru"),
    ).toBe(
      "https://admin.shopify.com/store/cool-shop/charges/quadru/pricing_plans",
    );
    expect(() =>
      shopifyAppPricingPlansUrl("not-a-shop.example", "quadru"),
    ).toThrow("Invalid Shopify shop domain");
  });
});

describe("Shopify App Pricing access checks", () => {
  it("grants access for an active Shopify App Pricing contract", async () => {
    const fetchImpl = vi.fn(
      async (...args: Parameters<typeof fetch>) => {
        void args;
        return subscriptionResponse(ENTITLED_HANDLE);
      },
    );

    await expect(
      checkShopifyBillingAccess({
        shop: "managed.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
      }),
    ).resolves.toEqual({
      hasAccess: true,
      source: "shopify-app-pricing",
      planHandle: ENTITLED_HANDLE,
      trialEndsAt: null,
      stale: false,
    });

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(init).toBeDefined();
    expect(url).toBe(
      `https://partners.shopify.com/2468/api/${SHOPIFY_PARTNER_API_VERSION}/graphql.json`,
    );
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": "partner-token",
    });
    expect(JSON.parse(init?.body as string).variables).toEqual({
      appId: "gid://shopify/App/1234",
      shopId: "gid://shopify/Shop/5678",
    });
  });

  it("returns Shopify's trial end for an active contract", async () => {
    const trialEndsAt = "2026-08-21T12:00:00Z";

    await expect(
      checkShopifyBillingAccess({
        shop: "trial.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl: vi.fn(async () =>
          subscriptionResponse(ENTITLED_HANDLE, trialEndsAt),
        ),
      }),
    ).resolves.toMatchObject({
      hasAccess: true,
      planHandle: ENTITLED_HANDLE,
      trialEndsAt,
    });
  });

  it("fails closed without redirecting paid merchants when the Partner API errors", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        errors: [{ message: "Temporarily unavailable" }],
      }),
    );

    await expect(
      checkShopifyBillingAccess({
        shop: "partner-error.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
      }),
    ).rejects.toThrow(
      "Shopify Partner API billing query failed: Temporarily unavailable",
    );
  });

  it("does not interpret a malformed Partner response as an unpaid merchant", async () => {
    await expect(
      checkShopifyBillingAccess({
        shop: "malformed.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl: vi.fn(async () => jsonResponse({ data: {} })),
      }),
    ).rejects.toThrow(
      "Shopify Partner API billing query returned an invalid response",
    );
  });

  it("caches only confirmed App Pricing access within the Partner rate limit", async () => {
    const adminGraphql = adminGraphqlWith();
    const fetchImpl = vi.fn(async () => subscriptionResponse(ENTITLED_HANDLE));
    const request = {
      shop: "cached.myshopify.com",
      adminGraphql,
      config,
      fetchImpl,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });
    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });

    expect(adminGraphql).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("Shopify App Pricing plan handles", () => {
  it("denies a subscription whose plan this build does not know about", async () => {
    // The old check granted on the mere existence of an activeSubscription, so
    // any plan in the dashboard unlocked everything. An unknown handle is now a
    // deny, and the handle comes back so the caller (and the log) can name it.
    const fetchImpl = vi.fn(async () =>
      subscriptionResponse("some-plan-nobody-shipped-support-for"),
    );

    await expect(
      checkShopifyBillingAccess({
        shop: "unknown-plan.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
      }),
    ).resolves.toEqual({
      hasAccess: false,
      source: null,
      planHandle: "some-plan-nobody-shipped-support-for",
      trialEndsAt: null,
      stale: false,
    });
  });

  it("matches an entitling handle among several subscription items", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        data: {
          activeSubscription: {
            items: [{ handle: "metered-usage" }, { handle: ENTITLED_HANDLE }],
          },
        },
      }),
    );

    await expect(
      checkShopifyBillingAccess({
        shop: "multi-item.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
      }),
    ).resolves.toMatchObject({ hasAccess: true, planHandle: ENTITLED_HANDLE });
  });
});

describe("Shopify App Pricing transient failures", () => {
  it("retries once on HTTP 429 and honours Retry-After", async () => {
    const { sleep, delays } = recordingSleep();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "1" },
        }),
      )
      .mockResolvedValueOnce(subscriptionResponse(ENTITLED_HANDLE));

    await expect(
      checkShopifyBillingAccess({
        shop: "throttled.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).resolves.toMatchObject({ hasAccess: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([1_000]);
  });

  it("retries a THROTTLED GraphQL error delivered on a 200", async () => {
    const { sleep, delays } = recordingSleep();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          errors: [
            { message: "Throttled", extensions: { code: "THROTTLED" } },
          ],
        }),
      )
      .mockResolvedValueOnce(subscriptionResponse(ENTITLED_HANDLE));

    await expect(
      checkShopifyBillingAccess({
        shop: "graphql-throttled.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).resolves.toMatchObject({ hasAccess: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(delays).toHaveLength(1);
  });

  it("retries at most once, then gives up", async () => {
    const { sleep } = recordingSleep();
    const fetchImpl = vi.fn(async () => new Response("", { status: 503 }));

    await expect(
      checkShopifyBillingAccess({
        shop: "down.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).rejects.toThrow("Shopify Partner API returned HTTP 503");

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a definitive GraphQL failure", async () => {
    const { sleep, delays } = recordingSleep();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ errors: [{ message: "Access denied" }] }),
    );

    await expect(
      checkShopifyBillingAccess({
        shop: "denied.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).rejects.toThrow("Access denied");

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(delays).toEqual([]);
  });
});

describe("Shopify App Pricing stale-cache grace", () => {
  const shop = "grace.myshopify.com";

  /** A check that answers with a confirmed subscription, then fails forever. */
  function paidThenBroken() {
    let calls = 0;
    return vi.fn(async () => {
      calls += 1;
      if (calls === 1) return subscriptionResponse(ENTITLED_HANDLE);
      throw new TypeError("fetch failed");
    });
  }

  it("serves the last confirmed positive when the Partner API cannot answer", async () => {
    const fetchImpl = paidThenBroken();
    let clock = 1_000_000;
    const request = {
      shop,
      adminGraphql: adminGraphqlWith(),
      config,
      fetchImpl,
      now: () => clock,
      sleep: recordingSleep().sleep,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
      stale: false,
    });

    // Past the 60s freshness window, inside the grace window: the merchant was
    // provably paid a minute ago, so a dependency outage must not evict them.
    clock += SHOPIFY_APP_PRICING_CACHE_TTL_MS + 1;
    await expect(checkShopifyBillingAccess(request)).resolves.toEqual({
      hasAccess: true,
      source: "shopify-app-pricing",
      planHandle: ENTITLED_HANDLE,
      trialEndsAt: null,
      stale: true,
    });
  });

  it("serves the stale positive to every coalesced caller, not just the one that fired the check", async () => {
    const fetchImpl = paidThenBroken();
    let clock = 1_000_000;
    const request = {
      shop,
      adminGraphql: adminGraphqlWith(),
      config,
      fetchImpl,
      now: () => clock,
      sleep: recordingSleep().sleep,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });

    // Two requests race onto one expired entry. The in-flight promise they
    // coalesce on must already include the stale-grace fallback: before the
    // fix, the joiner received the raw network rejection while the creator
    // was quietly served the stale positive.
    clock += SHOPIFY_APP_PRICING_CACHE_TTL_MS + 1;
    const [first, second] = await Promise.all([
      checkShopifyBillingAccess(request),
      checkShopifyBillingAccess(request),
    ]);
    expect(first).toMatchObject({ hasAccess: true, stale: true });
    expect(second).toMatchObject({ hasAccess: true, stale: true });
    // Coalesced: one shared network attempt for the two callers.
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("stops serving the stale positive once the grace window closes", async () => {
    const fetchImpl = paidThenBroken();
    let clock = 1_000_000;
    const request = {
      shop,
      adminGraphql: adminGraphqlWith(),
      config,
      fetchImpl,
      now: () => clock,
      sleep: recordingSleep().sleep,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });

    clock += SHOPIFY_APP_PRICING_STALE_GRACE_MS + 1;
    await expect(checkShopifyBillingAccess(request)).rejects.toThrow(
      "fetch failed",
    );
  });

  it("hard-fails when there is no prior positive to fall back on", async () => {
    await expect(
      checkShopifyBillingAccess({
        shop: "never-seen.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl: vi.fn(async () => {
          throw new TypeError("fetch failed");
        }),
        sleep: recordingSleep().sleep,
      }),
    ).rejects.toThrow("fetch failed");
  });

  it("lets a definitive no-subscription answer end the grace window", async () => {
    // The grace window must never soften a real deny: the moment Shopify says
    // there is no subscription, the cached positive is gone and a later outage
    // cannot resurrect it.
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return subscriptionResponse(ENTITLED_HANDLE);
      if (calls === 2) return jsonResponse({ data: { activeSubscription: null } });
      throw new TypeError("fetch failed");
    });
    let clock = 1_000_000;
    const request = {
      shop: "cancelled.myshopify.com",
      adminGraphql: adminGraphqlWith(),
      config,
      fetchImpl,
      now: () => clock,
      sleep: recordingSleep().sleep,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });

    clock += SHOPIFY_APP_PRICING_CACHE_TTL_MS + 1;
    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: false,
    });

    await expect(checkShopifyBillingAccess(request)).rejects.toThrow(
      "fetch failed",
    );
  });

  it("forgets a shop's entitlement on uninstall", async () => {
    const fetchImpl = paidThenBroken();
    let clock = 1_000_000;
    const request = {
      shop,
      adminGraphql: adminGraphqlWith(),
      config,
      fetchImpl,
      now: () => clock,
      sleep: recordingSleep().sleep,
    };

    await expect(checkShopifyBillingAccess(request)).resolves.toMatchObject({
      hasAccess: true,
    });

    forgetShopifyAppPricingShop(shop.toUpperCase());
    clock += SHOPIFY_APP_PRICING_CACHE_TTL_MS + 1;
    await expect(checkShopifyBillingAccess(request)).rejects.toThrow(
      "fetch failed",
    );
  });
});

describe("Shopify App Pricing post-approval grace", () => {
  const approvalRequest = new Request(
    "https://app.example.com/app?shop=fresh.myshopify.com&plan_handle=" +
      ENTITLED_HANDLE,
  );

  it("re-checks a shop arriving on the post-approval redirect", async () => {
    // Shopify has redirected the merchant back with plan_handle, but the
    // Partner API has not caught up. Bouncing them to the plan page they just
    // bought from is the failure this grace step exists to prevent.
    const { sleep, delays } = recordingSleep();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls < 2
        ? jsonResponse({ data: { activeSubscription: null } })
        : subscriptionResponse(ENTITLED_HANDLE);
    });

    await expect(
      checkShopifyBillingAccessForRequest({
        request: approvalRequest,
        shop: "fresh.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).resolves.toMatchObject({ hasAccess: true });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([1_000]);
  });

  it("gives up after the bounded re-checks and still denies", async () => {
    const { sleep, delays } = recordingSleep();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: { activeSubscription: null } }),
    );

    await expect(
      checkShopifyBillingAccessForRequest({
        request: approvalRequest,
        shop: "never-paid.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).resolves.toMatchObject({ hasAccess: false });

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1_000, 1_000]);
  });

  it("does not spend re-checks on an ordinary unpaid request", async () => {
    const { sleep, delays } = recordingSleep();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: { activeSubscription: null } }),
    );

    await expect(
      checkShopifyBillingAccessForRequest({
        request: new Request("https://app.example.com/app/library"),
        shop: "unpaid.myshopify.com",
        adminGraphql: adminGraphqlWith(),
        config,
        fetchImpl,
        sleep,
      }),
    ).resolves.toMatchObject({ hasAccess: false });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(delays).toEqual([]);
  });
});

describe("Shopify App Pricing access context caching", () => {
  it("asks the Admin API for the immutable ids once, under a timeout", async () => {
    const adminGraphql = adminGraphqlWith();
    let clock = 1_000_000;
    const request = {
      shop: "ids.myshopify.com",
      adminGraphql,
      config,
      fetchImpl: vi.fn(async () => subscriptionResponse(ENTITLED_HANDLE)),
      now: () => clock,
    };

    await checkShopifyBillingAccess(request);
    clock += SHOPIFY_APP_PRICING_CACHE_TTL_MS + 1;
    await checkShopifyBillingAccess(request);

    // Two Partner checks, one Admin round trip: the app gid and the shop gid
    // are constants and must not be re-fetched on every cache miss.
    expect(adminGraphql).toHaveBeenCalledOnce();
    const [, options] = (adminGraphql as unknown as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("Shopify App Pricing boot validation", () => {
  const PRODUCTION = {
    NODE_ENV: "production",
    SHOPIFY_APP_PRICING_ENABLED: "true",
    SHOPIFY_PARTNER_ORGANIZATION_ID: "2468",
    SHOPIFY_PARTNER_ACCESS_TOKEN: "partner-token",
  };

  it("accepts a correctly configured production process", () => {
    expect(() => assertShopifyAppPricingBootConfig(PRODUCTION)).not.toThrow();
  });

  it("refuses to boot production with the gate off or misspelled", () => {
    for (const value of [undefined, "false", "TRUE", "1", " true"]) {
      expect(() =>
        assertShopifyAppPricingBootConfig({
          ...PRODUCTION,
          SHOPIFY_APP_PRICING_ENABLED: value,
        }),
      ).toThrow("SHOPIFY_APP_PRICING_ENABLED must be exactly");
    }
  });

  it("refuses to boot production without Partner credentials", () => {
    expect(() =>
      assertShopifyAppPricingBootConfig({
        ...PRODUCTION,
        SHOPIFY_PARTNER_ACCESS_TOKEN: undefined,
      }),
    ).toThrow("SHOPIFY_PARTNER_ACCESS_TOKEN");
  });

  it("leaves local development permissive", () => {
    expect(() => assertShopifyAppPricingBootConfig({})).not.toThrow();
    expect(() =>
      assertShopifyAppPricingBootConfig({
        NODE_ENV: "development",
        SHOPIFY_APP_PRICING_ENABLED: "false",
        SHOPIFY_APP_PRICING_TEST_SHOPS: "dev-store.myshopify.com",
      }),
    ).not.toThrow();
  });
});

describe("Shopify App Pricing readiness block", () => {
  it("reports the gate state a monitor needs, and no secret", () => {
    expect(
      shopifyAppPricingReadiness({
        SHOPIFY_APP_PRICING_ENABLED: "true",
        SHOPIFY_PARTNER_ORGANIZATION_ID: "2468",
        SHOPIFY_PARTNER_ACCESS_TOKEN: "partner-token",
        SHOPIFY_APP_PRICING_TEST_SHOPS: "a.myshopify.com, b.myshopify.com",
      }),
    ).toEqual({
      appPricingEnabled: true,
      partnerCredentials: "present",
      testShops: 2,
    });

    expect(shopifyAppPricingReadiness({})).toEqual({
      appPricingEnabled: false,
      partnerCredentials: "missing",
      testShops: 0,
    });
  });
});
