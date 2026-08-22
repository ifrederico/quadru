// app/scopes_update is at-least-once, and Shopify retries a failed delivery
// eight times over four hours WITH THE ORIGINAL PAYLOAD. A grant→revoke pair
// can therefore arrive grant-last. ShopSettings.shopifyGrantedScopes is what
// the inventory write hot path gates on, so re-persisting a superseded (wider)
// grant re-authorizes writes the merchant already revoked. These tests pin the
// ordering guard that stops that.
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: vi.fn() },
}));

vi.mock("../app/.server/shopify/access-scopes", () => ({
  invalidateShopifyScopes: vi.fn(),
}));

import prisma from "../app/db.server";
import { authenticate } from "../app/shopify.server";
import { invalidateShopifyScopes } from "../app/.server/shopify/access-scopes";
import { action as scopesUpdateAction } from "../app/routes/webhooks.app.scopes_update";

const db = prisma as unknown as PrismaMock;
const authenticateWebhookMock = vi.mocked(authenticate.webhook);

const SHOP = "shop-a.myshopify.com";

function actionArgs(headers: Record<string, string> = {}): ActionFunctionArgs {
  const request = new Request("https://example.com/webhooks", {
    method: "POST",
    headers,
  });
  return { request, params: {}, context: {} } as unknown as ActionFunctionArgs;
}

beforeEach(() => {
  authenticateWebhookMock.mockResolvedValue({
    topic: "APP_SCOPES_UPDATE",
    shop: SHOP,
    session: { id: "offline_shop-a", scope: "read_products" },
    payload: { current: ["read_products", "write_inventory"] },
  } as never);
});

describe("webhooks.app.scopes_update", () => {
  it("applies a grant gated on the delivery's trigger time", async () => {
    db.shopSettings.updateMany.mockResolvedValue({ count: 1 });

    const response = await scopesUpdateAction(
      actionArgs({ "x-shopify-triggered-at": "2026-06-02T00:00:00.000Z" }),
    );

    expect(response.status).toBe(200);
    expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        OR: [
          { shopifyScopesCheckedAt: null },
          {
            shopifyScopesCheckedAt: {
              lt: new Date("2026-06-02T00:00:00.000Z"),
            },
          },
        ],
      },
      data: {
        shopifyGrantedScopes: "read_products,write_inventory",
        // The trigger time is stored, not `new Date()`, so successive
        // deliveries compare on the same monotonic clock.
        shopifyScopesCheckedAt: new Date("2026-06-02T00:00:00.000Z"),
      },
    });
    // Session.scope rides in the same transaction as the recency decision —
    // updateMany so a torn-down session cannot roll the decision back.
    expect(db.session.updateMany).toHaveBeenCalledWith({
      where: { id: "offline_shop-a" },
      data: { scope: "read_products,write_inventory" },
    });
    expect(invalidateShopifyScopes).toHaveBeenCalledWith(SHOP);
  });

  it("ignores a retried older delivery and leaves the newer grant in place", async () => {
    // No row matched the "older than this delivery" guard, and the settings row
    // exists — i.e. the stored observation is at least as new as this one.
    db.shopSettings.updateMany.mockResolvedValue({ count: 0 });
    db.shopSettings.findUnique.mockResolvedValue({ shop: SHOP });

    const response = await scopesUpdateAction(
      actionArgs({ "x-shopify-triggered-at": "2026-06-01T00:00:00.000Z" }),
    );

    expect(response.status).toBe(200);
    // Session.scope is gated on the same decision: writing a superseded, wider
    // scope string there would suppress the library's reauthorization prompt.
    expect(db.session.update).not.toHaveBeenCalled();
    // The cache is still dropped — costing one re-read, and guaranteeing no
    // process keeps serving a grant it read before the newer one landed.
    expect(invalidateShopifyScopes).toHaveBeenCalledWith(SHOP);
  });

  it("still records a delivery that arrives without a trigger-time header", async () => {
    db.shopSettings.updateMany.mockResolvedValue({ count: 1 });
    const before = Date.now();

    await scopesUpdateAction(actionArgs());

    const observedAt = db.shopSettings.updateMany.mock.calls[0][0].data
      .shopifyScopesCheckedAt as Date;
    expect(observedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});
