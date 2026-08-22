import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// getSyncConfig folds the App Pricing entitlement into `enabled`. These stand
// in for the billing module and the offline-session resolver so the gate's
// three states (allowed / denied / unverifiable) can each be driven directly.
const { billingCheck, cachedBilling, pricingConfig, unauthenticatedAdmin } =
  vi.hoisted(() => ({
    billingCheck: vi.fn(),
    cachedBilling: vi.fn(),
    pricingConfig: vi.fn(),
    unauthenticatedAdmin: vi.fn(),
  }));

vi.mock("../app/.server/shopify/app-pricing", () => ({
  checkShopifyBillingAccess: billingCheck,
  cachedShopifyBillingAccess: cachedBilling,
  shopifyAppPricingConfig: pricingConfig,
}));

vi.mock("../app/shopify.server", () => ({
  unauthenticated: { admin: unauthenticatedAdmin },
}));

import prisma from "../app/db.server";
import {
  getSyncConfig,
  invalidateSyncConfig,
} from "../app/.server/shopify/inventory-sync";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";

const GRANTED = {
  hasAccess: true,
  source: "shopify-app-pricing" as const,
  planHandle: "quadru-standard",
  trialEndsAt: null,
  stale: false,
};

const DENIED = {
  hasAccess: false,
  source: "shopify-app-pricing" as const,
  planHandle: null,
  trialEndsAt: null,
  stale: false,
};

beforeEach(() => {
  // The config cache is an in-process Map keyed by shop, outliving any one
  // test — every test needs a clean slate.
  invalidateSyncConfig(SHOP);

  // The default is the gate turned OFF (SHOPIFY_APP_PRICING_ENABLED unset),
  // which is what every pre-billing test in this file and every other suite
  // that imports getSyncConfig transitively runs under.
  pricingConfig.mockReset();
  pricingConfig.mockReturnValue(null);
  cachedBilling.mockReset();
  cachedBilling.mockReturnValue(null);
  billingCheck.mockReset();
  unauthenticatedAdmin.mockReset();
  unauthenticatedAdmin.mockResolvedValue({ admin: { graphql: vi.fn() } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("getSyncConfig — gating", () => {
  it("is enabled when the toggle is on and both locations are mapped", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());

    const config = await getSyncConfig(SHOP);

    expect(config.enabled).toBe(true);
    expect(config.squareLocationId).toBe("LOC1");
    expect(config.shopifyLocationGid).toBe("gid://shopify/Location/1");
  });

  it("is disabled when the toggle itself is off", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
  });

  it("is disabled when the Square location isn't mapped", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ squareSyncLocationId: null }),
    );

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
  });

  it("is disabled when the Shopify location isn't mapped", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ shopifyLocationGid: null }),
    );

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
  });

  it("defaults to disabled when no ShopSettings row exists yet", async () => {
    db.shopSettings.findUnique.mockResolvedValue(null);

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
  });
});

describe("getSyncConfig — billing entitlement", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    // The gate logs one JSON line per denial and per unverifiable check; the
    // assertions are on `enabled`, not on the journal.
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("skips the gate entirely when App Pricing is switched off", async () => {
    pricingConfig.mockReturnValue(null);

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
    expect(unauthenticatedAdmin).not.toHaveBeenCalled();
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("disables sync on a CONFIRMED denial", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    billingCheck.mockResolvedValue(DENIED);

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    expect(billingCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        shop: SHOP,
        adminGraphql: expect.anything(),
      }),
    );
  });

  it("leaves sync enabled on a confirmed grant", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    billingCheck.mockResolvedValue(GRANTED);

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
  });

  // The three fail-open edges. A Partner API outage, a lost offline session, or
  // a misconfigured gate proves nothing about entitlement, and must never
  // dead-letter a webhook delivery or halt a paying merchant's sync
  // (api-billing-gate.ts, commit a2509b0).
  it("keeps sync enabled when the billing check REJECTS", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    billingCheck.mockRejectedValue(new Error("Partner API unreachable"));

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
  });

  it("keeps sync enabled when the pricing config THROWS", async () => {
    pricingConfig.mockImplementation(() => {
      throw new Error("SHOPIFY_APP_PRICING_ENABLED=true requires credentials");
    });

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("keeps sync enabled when the offline session is gone", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    // unauthenticated.admin throws a BARE Response in this case.
    unauthenticatedAdmin.mockRejectedValue(new Response(null, { status: 302 }));

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("answers a cached denial with zero I/O", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    cachedBilling.mockReturnValue(DENIED);

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    expect(unauthenticatedAdmin).not.toHaveBeenCalled();
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("answers a cached grant with zero I/O", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    cachedBilling.mockReturnValue(GRANTED);

    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
    expect(unauthenticatedAdmin).not.toHaveBeenCalled();
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("never spends a billing lookup on a shop whose toggle is off", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    expect(pricingConfig).not.toHaveBeenCalled();
    expect(unauthenticatedAdmin).not.toHaveBeenCalled();
    expect(billingCheck).not.toHaveBeenCalled();
  });

  it("caches the denial for the config TTL like any other outcome", async () => {
    pricingConfig.mockReturnValue({ organizationId: "1", accessToken: "t" });
    billingCheck.mockResolvedValue(DENIED);

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    expect((await getSyncConfig(SHOP)).enabled).toBe(false);

    expect(billingCheck).toHaveBeenCalledTimes(1);
  });
});

describe("getSyncConfig — authority", () => {
  it("resolves an unset authority to SHOPIFY — the column's default", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: null }),
    );

    expect((await getSyncConfig(SHOP)).authority).toBe("SHOPIFY");
  });

  it("resolves a missing ShopSettings row to SHOPIFY", async () => {
    db.shopSettings.findUnique.mockResolvedValue(null);

    expect((await getSyncConfig(SHOP)).authority).toBe("SHOPIFY");
  });

  it("passes a chosen SHOPIFY authority through", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SHOPIFY" }),
    );

    expect((await getSyncConfig(SHOP)).authority).toBe("SHOPIFY");
  });

  it("passes a chosen SQUARE authority through", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SQUARE" }),
    );

    expect((await getSyncConfig(SHOP)).authority).toBe("SQUARE");
  });
});

describe("getSyncConfig — canWriteSquareInventory", () => {
  it("is true when the Square connection was granted INVENTORY_WRITE", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });

    expect((await getSyncConfig(SHOP)).canWriteSquareInventory).toBe(true);
  });

  it("is false when INVENTORY_WRITE hasn't been granted", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ",
    });

    expect((await getSyncConfig(SHOP)).canWriteSquareInventory).toBe(false);
  });

  it("is false when there is no Square connection at all", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue(null);

    expect((await getSyncConfig(SHOP)).canWriteSquareInventory).toBe(false);
  });

  it("does not fold into `enabled` — the forward push needs no Square write scope", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: "" });

    const config = await getSyncConfig(SHOP);
    expect(config.canWriteSquareInventory).toBe(false);
    expect(config.enabled).toBe(true);
  });
});

describe("getSyncConfig — caching", () => {
  it("caches the config across calls within the TTL", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());

    await getSyncConfig(SHOP);
    await getSyncConfig(SHOP);

    expect(db.shopSettings.findUnique).toHaveBeenCalledTimes(1);
  });

  it("re-reads immediately after invalidateSyncConfig", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());

    await getSyncConfig(SHOP);
    invalidateSyncConfig(SHOP);
    await getSyncConfig(SHOP);

    expect(db.shopSettings.findUnique).toHaveBeenCalledTimes(2);
  });

  it("re-reads once the 30s TTL has elapsed", async () => {
    vi.useFakeTimers();
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());

    await getSyncConfig(SHOP);
    vi.advanceTimersByTime(31_000);
    await getSyncConfig(SHOP);

    expect(db.shopSettings.findUnique).toHaveBeenCalledTimes(2);
  });

  it("keeps separate cache entries per shop", async () => {
    db.shopSettings.findUnique.mockImplementation(
      async (args: { where: { shop: string } }) =>
        shopSettingsRow({ squareSyncLocationId: args.where.shop }),
    );

    const configA = await getSyncConfig("shop-a.myshopify.com");
    const configB = await getSyncConfig("shop-b.myshopify.com");

    expect(configA.squareLocationId).toBe("shop-a.myshopify.com");
    expect(configB.squareLocationId).toBe("shop-b.myshopify.com");

    invalidateSyncConfig("shop-b.myshopify.com");
  });
});
