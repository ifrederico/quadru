import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  notifyConfirmedBillingAccess,
  recordConfirmedBillingAccess,
} from "../app/.server/billing-ping";
import type { ShopifyBillingAccess } from "../app/.server/shopify/app-pricing";

const SHOP = "customer.myshopify.com";
const PING_URL = "https://ntfy.sh/quadru-test";
const db = prisma as unknown as PrismaMock;

function access(
  planHandle: string,
  trialEndsAt: string | null = null,
): ShopifyBillingAccess {
  return {
    hasAccess: true,
    source: "shopify-app-pricing",
    planHandle,
    trialEndsAt,
    stale: false,
  };
}

const denied: ShopifyBillingAccess = {
  hasAccess: false,
  source: null,
  planHandle: null,
  trialEndsAt: null,
  stale: false,
};

beforeEach(() => {
  let state: Record<string, unknown> | null = null;
  db.shopBillingState.findUnique.mockImplementation(async () => state);
  db.shopBillingState.upsert.mockImplementation(async (args: PrismaCallArgs) => {
    const { create, update } = args;
    state = state ? { ...state, ...update } : { ...create };
    return state;
  });
  process.env.QUADRU_INSTALL_PING_URL = PING_URL;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
});

afterEach(() => {
  delete process.env.QUADRU_INSTALL_PING_URL;
  vi.unstubAllGlobals();
});

describe("billing notifications", () => {
  it("claims one trial alert for one subscription activation", async () => {
    const now = new Date("2026-08-07T00:00:00Z");
    const paid = access("quadru-monthly", "2026-08-21T00:00:00Z");

    await expect(
      recordConfirmedBillingAccess(SHOP, paid, {
        claimNotification: true,
        now,
      }),
    ).resolves.toMatchObject({ kind: "trial" });
    await expect(
      recordConfirmedBillingAccess(SHOP, paid, {
        claimNotification: true,
        now,
      }),
    ).resolves.toBeNull();

    expect(db.shopBillingState.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          activationGeneration: 1,
          trialNotifiedGeneration: 1,
          monthlyNotifiedGeneration: 0,
        }),
      }),
    );
  });

  it("claims one monthly alert after the trial ends", async () => {
    const trialEndsAt = "2026-08-21T00:00:00Z";
    const paid = access("quadru-monthly", trialEndsAt);

    await recordConfirmedBillingAccess(SHOP, paid, {
      claimNotification: true,
      now: new Date("2026-08-07T00:00:00Z"),
    });
    await expect(
      recordConfirmedBillingAccess(SHOP, paid, {
        claimNotification: true,
        now: new Date("2026-08-22T00:00:00Z"),
      }),
    ).resolves.toMatchObject({ kind: "monthly" });
    await expect(
      recordConfirmedBillingAccess(SHOP, paid, {
        claimNotification: true,
        now: new Date("2026-08-23T00:00:00Z"),
      }),
    ).resolves.toBeNull();

    expect(db.shopBillingState.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          activationGeneration: 1,
          trialNotifiedGeneration: 1,
          monthlyNotifiedGeneration: 1,
        }),
      }),
    );
  });

  it("does not send customer alerts for the private test plan", async () => {
    await notifyConfirmedBillingAccess(SHOP, access("shopify-test"));

    expect(fetch).not.toHaveBeenCalled();
    expect(db.shopBillingState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          active: true,
          planHandle: "shopify-test",
          activationGeneration: 1,
        }),
      }),
    );
  });

  it("re-arms alerts after Shopify confirms cancellation", async () => {
    const now = new Date("2026-08-07T00:00:00Z");
    const paid = access("quadru-monthly");

    await recordConfirmedBillingAccess(SHOP, paid, {
      claimNotification: true,
      now,
    });
    await recordConfirmedBillingAccess(SHOP, denied, {
      claimNotification: true,
      now,
    });
    await expect(
      recordConfirmedBillingAccess(SHOP, paid, {
        claimNotification: true,
        now,
      }),
    ).resolves.toMatchObject({ kind: "monthly" });

    expect(db.shopBillingState.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          activationGeneration: 2,
          monthlyNotifiedGeneration: 2,
        }),
      }),
    );
  });

  it("sends the claimed trial alert to ntfy", async () => {
    await notifyConfirmedBillingAccess(
      SHOP,
      access("quadru-monthly", "2099-01-01T00:00:00Z"),
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(PING_URL);
    expect(init.headers.Title).toBe("Quadru trial started");
    expect(String(init.body)).toContain(SHOP);
  });
});
