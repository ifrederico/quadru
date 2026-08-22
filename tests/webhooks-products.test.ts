import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: vi.fn() },
}));

// See tests/inventory-sync-push.test.ts for why this is vi.hoisted rather
// than a plain const. The inbox module is stubbed (with a stand-in identity
// class so the route's `instanceof` check resolves) so these route tests
// exercise durable acceptance without a real Prisma client.
const {
  applyProductUpdateWebhookMock,
  applyProductDeleteWebhookMock,
  enqueueWebhookDeliveryMock,
  MockIdentityMismatch,
} = vi.hoisted(() => {
  class MockIdentityMismatch extends Error {
    constructor() {
      super("identity mismatch");
      this.name = "WebhookInboxIdentityMismatchError";
    }
  }
  return {
    applyProductUpdateWebhookMock: vi.fn(),
    applyProductDeleteWebhookMock: vi.fn(),
    enqueueWebhookDeliveryMock: vi.fn(),
    MockIdentityMismatch,
  };
});
vi.mock("../app/.server/shopify/product-webhooks", () => ({
  applyProductUpdateWebhook: applyProductUpdateWebhookMock,
  applyProductDeleteWebhook: applyProductDeleteWebhookMock,
}));
vi.mock("../app/.server/webhook-inbox", () => ({
  enqueueWebhookDelivery: enqueueWebhookDeliveryMock,
  WebhookInboxIdentityMismatchError: MockIdentityMismatch,
}));

import { authenticate } from "../app/shopify.server";
import { action as deleteAction } from "../app/routes/webhooks.products.delete";
import { action as updateAction } from "../app/routes/webhooks.products.update";

const authenticateWebhookMock = vi.mocked(authenticate.webhook);

const SHOP = "shop-a.myshopify.com";
const WEBHOOK_ID = "webhook-delivery-1";

function request(path: string): ActionFunctionArgs {
  return {
    request: new Request(`https://example-app.myshopify.io${path}`, {
      method: "POST",
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

function mockDelivery(topic: string, payload: unknown) {
  authenticateWebhookMock.mockResolvedValue({
    shop: SHOP,
    topic,
    webhookId: WEBHOOK_ID,
    payload,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
}

// The durable row the inbox returns once a delivery is committed. Route code
// only reads `isDuplicate`, so the record is a plausible stand-in.
function acceptance(isDuplicate: boolean) {
  return {
    isDuplicate,
    record: {
      id: "inbox-row-1",
      provider: "SHOPIFY",
      deliveryId: WEBHOOK_ID,
      shopOrMerchantId: SHOP,
      topic: "PRODUCTS_UPDATE",
      payload: "{}",
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING" as const,
      attempts: 0,
    },
  };
}

beforeEach(() => {
  mockDelivery("PRODUCTS_UPDATE", { id: 632910392, title: "Board" });
  enqueueWebhookDeliveryMock.mockResolvedValue(acceptance(false));
});

describe("webhooks.products.update", () => {
  it("durably records the delivery before applying, keyed on the webhook id", async () => {
    const response = await updateAction(request("/webhooks/products/update"));

    expect(response.status).toBe(200);
    // Recorded BEFORE processing: the durable accept is what the 200 attests to.
    expect(enqueueWebhookDeliveryMock).toHaveBeenCalledWith({
      provider: "SHOPIFY",
      deliveryId: WEBHOOK_ID,
      shopOrMerchantId: SHOP,
      topic: "PRODUCTS_UPDATE",
      payload: JSON.stringify({ id: 632910392, title: "Board" }),
    });
    expect(applyProductUpdateWebhookMock).toHaveBeenCalledWith(
      SHOP,
      expect.objectContaining({ id: 632910392 }),
      // "inline", and it is the third argument that carries the whole point:
      // this apply is awaited in front of the 200 above, and its read-model
      // write blocks on the shop's SHOPIFY advisory lock. On the worker path's
      // 55s budget that wait HOLDS one of about five pooled connections, so a
      // few concurrent deliveries for a shop whose index is mid-flip can pin the
      // pool and fail every other transaction in the process. The failure this
      // route already swallows is re-applied by the durable drain on the long
      // budget; the pool starvation would not have been.
      "inline",
    );
  });

  it("returns a retryable non-2xx WITHOUT applying when the delivery cannot be durably recorded", async () => {
    // The old "db down" test asserted 200 even though nothing was recorded.
    // Durable acceptance inverts that: a failed inbox write is a transient
    // failure the provider must retry, so we return non-2xx and never process.
    enqueueWebhookDeliveryMock.mockRejectedValueOnce(new Error("db down"));

    const response = await updateAction(request("/webhooks/products/update"));

    expect(response.status).toBe(503);
    expect(applyProductUpdateWebhookMock).not.toHaveBeenCalled();
  });

  it("skips reprocessing a redelivery that dedupes onto an existing row, returning 200", async () => {
    enqueueWebhookDeliveryMock.mockResolvedValueOnce(acceptance(true));

    const response = await updateAction(request("/webhooks/products/update"));

    expect(response.status).toBe(200);
    expect(applyProductUpdateWebhookMock).not.toHaveBeenCalled();
  });

  it("acknowledges (200) a redelivery whose id conflicts with a different recorded event, without retrying forever", async () => {
    enqueueWebhookDeliveryMock.mockRejectedValueOnce(new MockIdentityMismatch());

    const response = await updateAction(request("/webhooks/products/update"));

    expect(response.status).toBe(200);
    expect(applyProductUpdateWebhookMock).not.toHaveBeenCalled();
  });

  it("still returns 200 when the cache patch throws AFTER the delivery is durably recorded", async () => {
    applyProductUpdateWebhookMock.mockImplementation(() => {
      throw new Error("cache exploded");
    });

    const response = await updateAction(request("/webhooks/products/update"));

    expect(response.status).toBe(200);
  });

  it("propagates authenticate.webhook's own rejection (bad HMAC)", async () => {
    authenticateWebhookMock.mockRejectedValue(
      new Response("Unauthorized", { status: 401 }),
    );

    await expect(
      updateAction(request("/webhooks/products/update")),
    ).rejects.toMatchObject({ status: 401 });
    expect(enqueueWebhookDeliveryMock).not.toHaveBeenCalled();
    expect(applyProductUpdateWebhookMock).not.toHaveBeenCalled();
  });
});

describe("webhooks.products.delete", () => {
  beforeEach(() => {
    mockDelivery("PRODUCTS_DELETE", { id: 632910392 });
  });

  it("durably records the delivery, evicts the product, and returns 200", async () => {
    const response = await deleteAction(request("/webhooks/products/delete"));

    expect(response.status).toBe(200);
    expect(enqueueWebhookDeliveryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "SHOPIFY",
        deliveryId: WEBHOOK_ID,
        shopOrMerchantId: SHOP,
        topic: "PRODUCTS_DELETE",
        payload: JSON.stringify({ id: 632910392 }),
      }),
    );
    expect(applyProductDeleteWebhookMock).toHaveBeenCalledWith(
      SHOP,
      expect.objectContaining({ id: 632910392 }),
      // Same reasoning as the products/update route: awaited in front of a 200
      // Shopify stopped waiting for, blocking on the same advisory lock.
      "inline",
    );
  });

  it("returns a retryable non-2xx WITHOUT evicting when the delivery cannot be durably recorded", async () => {
    enqueueWebhookDeliveryMock.mockRejectedValueOnce(new Error("db down"));

    const response = await deleteAction(request("/webhooks/products/delete"));

    expect(response.status).toBe(503);
    expect(applyProductDeleteWebhookMock).not.toHaveBeenCalled();
  });

  it("skips reprocessing a redelivery and returns 200", async () => {
    enqueueWebhookDeliveryMock.mockResolvedValueOnce(acceptance(true));

    const response = await deleteAction(request("/webhooks/products/delete"));

    expect(response.status).toBe(200);
    expect(applyProductDeleteWebhookMock).not.toHaveBeenCalled();
  });

  it("still returns 200 when the eviction throws AFTER the delivery is durably recorded", async () => {
    applyProductDeleteWebhookMock.mockImplementation(() => {
      throw new Error("cache exploded");
    });

    const response = await deleteAction(request("/webhooks/products/delete"));

    expect(response.status).toBe(200);
  });
});
