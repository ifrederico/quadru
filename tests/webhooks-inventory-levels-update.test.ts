import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: vi.fn() },
}));

// See tests/inventory-sync-push.test.ts for why this is vi.hoisted rather
// than a plain const. The inbox module is stubbed (with a stand-in identity
// class so the route's `instanceof` check resolves).
const { applyShopifyLevelToSquareMock, enqueueWebhookDeliveryMock, MockIdentityMismatch } =
  vi.hoisted(() => {
    class MockIdentityMismatch extends Error {
      constructor() {
        super("identity mismatch");
        this.name = "WebhookInboxIdentityMismatchError";
      }
    }
    return {
      applyShopifyLevelToSquareMock: vi.fn(),
      enqueueWebhookDeliveryMock: vi.fn(),
      MockIdentityMismatch,
    };
  });
vi.mock("../app/.server/shopify/inventory-sync", () => ({
  applyShopifyLevelToSquare: applyShopifyLevelToSquareMock,
}));
vi.mock("../app/.server/webhook-inbox", () => ({
  enqueueWebhookDelivery: enqueueWebhookDeliveryMock,
  WebhookInboxIdentityMismatchError: MockIdentityMismatch,
}));

import { authenticate } from "../app/shopify.server";
import { action } from "../app/routes/webhooks.inventory_levels.update";

const authenticateWebhookMock = vi.mocked(authenticate.webhook);

const SHOP = "shop-a.myshopify.com";
const WEBHOOK_ID = "webhook-delivery-1";
const PAYLOAD = { inventory_item_id: 1, location_id: 1, available: 3 };

function request(): ActionFunctionArgs {
  return {
    request: new Request("https://example-app.myshopify.io/webhooks/inventory_levels/update", {
      method: "POST",
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

function acceptance(isDuplicate: boolean) {
  return {
    isDuplicate,
    record: {
      id: "inbox-row-1",
      provider: "SHOPIFY",
      deliveryId: WEBHOOK_ID,
      shopOrMerchantId: SHOP,
      topic: "INVENTORY_LEVELS_UPDATE",
      payload: JSON.stringify(PAYLOAD),
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING" as const,
      attempts: 0,
    },
  };
}

beforeEach(() => {
  authenticateWebhookMock.mockResolvedValue({
    shop: SHOP,
    topic: "INVENTORY_LEVELS_UPDATE",
    webhookId: WEBHOOK_ID,
    payload: PAYLOAD,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  enqueueWebhookDeliveryMock.mockResolvedValue(acceptance(false));
});

describe("webhooks.inventory_levels.update", () => {
  it("durably records the delivery and returns 200 without running provider work", async () => {
    const response = await action(request());

    expect(response.status).toBe(200);
    expect(enqueueWebhookDeliveryMock).toHaveBeenCalledWith({
      provider: "SHOPIFY",
      deliveryId: WEBHOOK_ID,
      shopOrMerchantId: SHOP,
      topic: "INVENTORY_LEVELS_UPDATE",
      payload: JSON.stringify(PAYLOAD),
    });
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });

  it("returns a retryable non-2xx WITHOUT applying when the delivery cannot be durably recorded", async () => {
    // Replaces the old "still returns 200 when the DB is down" test: a failed
    // inbox write means the delivery was never durably accepted, so we must let
    // Shopify retry instead of silently swallowing it with a 200.
    enqueueWebhookDeliveryMock.mockRejectedValueOnce(new Error("db down"));

    const response = await action(request());

    expect(response.status).toBe(503);
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });

  it("skips reprocessing a redelivery that dedupes onto an existing row, returning 200", async () => {
    enqueueWebhookDeliveryMock.mockResolvedValueOnce(acceptance(true));

    const response = await action(request());

    expect(response.status).toBe(200);
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });

  it("acknowledges (200) a redelivery whose id conflicts with a different recorded event", async () => {
    enqueueWebhookDeliveryMock.mockRejectedValueOnce(new MockIdentityMismatch());

    const response = await action(request());

    expect(response.status).toBe(200);
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });

  it("does not wait for or invoke provider work after durable acceptance", async () => {
    // A provider call would never settle. The action still completes because
    // only the durable worker is allowed to perform downstream work.
    applyShopifyLevelToSquareMock.mockImplementation(
      () => new Promise(() => {}),
    );

    const response = await action(request());

    expect(response.status).toBe(200);
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });

  it("propagates authenticate.webhook's own rejection (bad HMAC)", async () => {
    authenticateWebhookMock.mockRejectedValue(new Response("Unauthorized", { status: 401 }));

    await expect(action(request())).rejects.toMatchObject({ status: 401 });
    expect(enqueueWebhookDeliveryMock).not.toHaveBeenCalled();
    expect(applyShopifyLevelToSquareMock).not.toHaveBeenCalled();
  });
});
