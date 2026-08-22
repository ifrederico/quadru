import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  backgroundBillingDecision,
  filterBackgroundBillingAllowedShops,
} from "../app/.server/shopify/background-billing";
import {
  clearShopifyAppPricingCache,
  SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES,
} from "../app/.server/shopify/app-pricing";

const env = {
  SHOPIFY_APP_PRICING_ENABLED: "true",
  SHOPIFY_PARTNER_ORGANIZATION_ID: "2468",
  SHOPIFY_PARTNER_ACCESS_TOKEN: "partner-token",
};

function loadAdmin() {
  return vi.fn(async () => ({
    admin: {
      graphql: vi.fn(async () =>
        Response.json({
          data: {
            shop: { id: "gid://shopify/Shop/5678" },
            currentAppInstallation: {
              app: { id: "gid://shopify/App/1234" },
            },
          },
        }),
      ) as unknown as AdminGraphqlClient,
    },
  }));
}

beforeEach(() => {
  clearShopifyAppPricingCache();
});

describe("backgroundBillingDecision", () => {
  it("allows local work when App Pricing is disabled", async () => {
    const admin = loadAdmin();

    await expect(
      backgroundBillingDecision("local.myshopify.com", {
        env: {},
        loadAdmin: admin,
      }),
    ).resolves.toBe("allowed");
    expect(admin).not.toHaveBeenCalled();
  });

  it("allows only a confirmed active contract", async () => {
    const observe = vi.fn(async () => {});

    await expect(
      backgroundBillingDecision("paid.myshopify.com", {
        env,
        loadAdmin: loadAdmin(),
        fetchImpl: vi.fn(async () =>
          Response.json({
            data: {
              activeSubscription: {
                items: [
                  { handle: SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES[0] },
                ],
                trialEndsAt: null,
              },
            },
          }),
        ),
        observe,
      }),
    ).resolves.toBe("allowed");
    await Promise.resolve();
    expect(observe).toHaveBeenCalledWith(
      "paid.myshopify.com",
      expect.objectContaining({ hasAccess: true }),
    );
  });

  it("denies a shop when Shopify confirms no active contract", async () => {
    await expect(
      backgroundBillingDecision("unpaid.myshopify.com", {
        env,
        loadAdmin: loadAdmin(),
        fetchImpl: vi.fn(async () =>
          Response.json({ data: { activeSubscription: null } }),
        ),
        observe: vi.fn(async () => {}),
      }),
    ).resolves.toBe("denied");
  });

  it("defers work when Shopify billing cannot be verified", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      backgroundBillingDecision("unknown.myshopify.com", {
        env,
        loadAdmin: vi.fn(async () => {
          throw new Error("offline token failed");
        }),
      }),
    ).resolves.toBe("unverified");
  });
});

describe("filterBackgroundBillingAllowedShops", () => {
  it("returns only shops with confirmed contracts", async () => {
    const active = new Set(["paid-a.myshopify.com", "paid-b.myshopify.com"]);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const shopId = JSON.parse(String(init?.body)).variables.shopId as string;
      const paid = shopId.endsWith("1") || shopId.endsWith("3");
      return Response.json({
        data: {
          activeSubscription: paid
            ? {
                items: [
                  { handle: SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES[0] },
                ],
              }
            : null,
        },
      });
    });
    let id = 0;
    const admin = vi.fn(async (shop: string) => {
      id += 1;
      const shopId = `gid://shopify/Shop/${id}`;
      expect(active.has(shop)).toBe(id === 1 || id === 3);
      return {
        admin: {
          graphql: vi.fn(async () =>
            Response.json({
              data: {
                shop: { id: shopId },
                currentAppInstallation: {
                  app: { id: "gid://shopify/App/1234" },
                },
              },
            }),
          ) as unknown as AdminGraphqlClient,
        },
      };
    });

    await expect(
      filterBackgroundBillingAllowedShops(
        [
          "paid-a.myshopify.com",
          "unpaid.myshopify.com",
          "paid-b.myshopify.com",
        ],
        { env, loadAdmin: admin, fetchImpl, observe: vi.fn(async () => {}) },
      ),
    ).resolves.toEqual(["paid-a.myshopify.com", "paid-b.myshopify.com"]);
  });
});
