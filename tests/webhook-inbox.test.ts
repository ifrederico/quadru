// Proves the durable webhook inbox (to-do.md P1-2.1) records a webhook
// delivery atomically, deduplicates a redelivery onto the ORIGINAL row
// without overwriting it, preserves the exact payload bytes, and fails
// closed on a database failure or an identity-mismatched redelivery. Route
// wiring (P1-2.2) and the worker (P1-2.3) are out of scope and not exercised
// here.
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
  type EnqueueWebhookDeliveryInput,
} from "../app/.server/webhook-inbox";

const db = prisma as unknown as PrismaMock;

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`provider`,`deliveryId`)",
    { code: "P2002", clientVersion: "6.16.3" },
  );
}

function delivery(
  overrides: Partial<EnqueueWebhookDeliveryInput> = {},
): EnqueueWebhookDeliveryInput {
  return {
    provider: "SHOPIFY",
    deliveryId: "delivery-1",
    shopOrMerchantId: "shop-a.myshopify.com",
    topic: "inventory_levels/update",
    payload: '{"inventory_item_id":1,"available":7}',
    ...overrides,
  };
}

describe("enqueueWebhookDelivery — insertion", () => {
  it("creates a new row with the given fields and returns isDuplicate: false", async () => {
    const result = await enqueueWebhookDelivery(delivery());

    expect(db.webhookInbox.create).toHaveBeenCalledTimes(1);
    expect(db.webhookInbox.create.mock.calls[0][0].data).toMatchObject({
      provider: "SHOPIFY",
      deliveryId: "delivery-1",
      shopOrMerchantId: "shop-a.myshopify.com",
      topic: "inventory_levels/update",
      payload: '{"inventory_item_id":1,"available":7}',
    });
    expect(result.isDuplicate).toBe(false);
    expect(result.record.deliveryId).toBe("delivery-1");
    // No read-back needed on the fast (non-conflicting) insert path.
    expect(db.webhookInbox.findUnique).not.toHaveBeenCalled();
  });

  it("stores sourceOccurredAt when given, and null when omitted", async () => {
    const occurredAt = new Date("2026-07-23T00:00:00.000Z");
    await enqueueWebhookDelivery(delivery({ sourceOccurredAt: occurredAt }));
    expect(db.webhookInbox.create.mock.calls[0][0].data.sourceOccurredAt).toBe(
      occurredAt,
    );

    await enqueueWebhookDelivery(delivery({ deliveryId: "delivery-2" }));
    expect(db.webhookInbox.create.mock.calls[1][0].data.sourceOccurredAt).toBe(
      null,
    );
  });
});

describe("enqueueWebhookDelivery — defaults", () => {
  it("a freshly created row defaults to PENDING status and zero attempts", async () => {
    const result = await enqueueWebhookDelivery(delivery());
    expect(result.record.status).toBe("PENDING");
    expect(result.record.attempts).toBe(0);
  });
});

describe("enqueueWebhookDelivery — tenant metadata", () => {
  it("carries the Shopify shop domain through as shopOrMerchantId", async () => {
    const result = await enqueueWebhookDelivery(
      delivery({ shopOrMerchantId: "another-shop.myshopify.com" }),
    );
    expect(result.record.shopOrMerchantId).toBe("another-shop.myshopify.com");
  });

  it("carries a Square merchant id through as shopOrMerchantId", async () => {
    const result = await enqueueWebhookDelivery(
      delivery({
        provider: "SQUARE",
        deliveryId: "sq-event-1",
        shopOrMerchantId: "MERCHANT123",
        topic: "inventory.count.updated",
        payload: '{"merchant_id":"MERCHANT123","type":"inventory.count.updated"}',
      }),
    );
    expect(result.record.provider).toBe("SQUARE");
    expect(result.record.shopOrMerchantId).toBe("MERCHANT123");
  });
});

describe("enqueueWebhookDelivery — duplicate delivery", () => {
  it("a redelivery (P2002 on create) reads back and returns the ORIGINAL row, isDuplicate: true", async () => {
    const input = delivery();
    const existingRow = {
      id: "existing-row-1",
      provider: input.provider,
      deliveryId: input.deliveryId,
      shopOrMerchantId: input.shopOrMerchantId,
      topic: input.topic,
      payload: input.payload,
      sourceOccurredAt: null,
      receivedAt: new Date("2026-07-23T00:00:00.000Z"),
      status: "PENDING",
      attempts: 0,
    };
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce(existingRow);

    const result = await enqueueWebhookDelivery(input);

    expect(db.webhookInbox.findUnique).toHaveBeenCalledWith({
      where: {
        provider_deliveryId: {
          provider: input.provider,
          deliveryId: input.deliveryId,
        },
      },
    });
    expect(result.isDuplicate).toBe(true);
    expect(result.record.id).toBe("existing-row-1");
  });

  it("does not create a second row or mutate the original on redelivery", async () => {
    const input = delivery();
    const existingRow = {
      id: "existing-row-1",
      provider: input.provider,
      deliveryId: input.deliveryId,
      shopOrMerchantId: input.shopOrMerchantId,
      topic: input.topic,
      payload: input.payload,
      sourceOccurredAt: null,
      receivedAt: new Date("2026-07-23T00:00:00.000Z"),
      status: "PROCESSING",
      attempts: 1,
    };
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce(existingRow);

    const result = await enqueueWebhookDelivery(input);

    // The already in-flight row's status/attempts are returned untouched —
    // enqueue never reopens or reprocesses a duplicate.
    expect(result.record.status).toBe("PROCESSING");
    expect(result.record.attempts).toBe(1);
    expect(db.webhookInbox.update).not.toHaveBeenCalled();
    expect(db.webhookInbox.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a redelivery whose topic/tenant/payload does not match the original (identity mismatch)", async () => {
    const input = delivery();
    const existingRow = {
      id: "existing-row-1",
      provider: input.provider,
      deliveryId: input.deliveryId,
      shopOrMerchantId: input.shopOrMerchantId,
      topic: input.topic,
      payload: '{"different":"payload"}',
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING",
      attempts: 0,
    };
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce(existingRow);

    await expect(enqueueWebhookDelivery(input)).rejects.toBeInstanceOf(
      WebhookInboxIdentityMismatchError,
    );
  });
});

describe("enqueueWebhookDelivery — exact payload preservation", () => {
  it("stores the payload string byte-for-byte, including key order and whitespace", async () => {
    const oddPayload = '{"b":2,  "a":1,\n"nested":{"z":true}}';
    const result = await enqueueWebhookDelivery(delivery({ payload: oddPayload }));
    expect(result.record.payload).toBe(oddPayload);
    expect(db.webhookInbox.create.mock.calls[0][0].data.payload).toBe(
      oddPayload,
    );
  });

  it("returns the ORIGINAL stored payload on a duplicate, not the caller's re-sent bytes", async () => {
    const original = '{"stored":"original"}';
    const input = delivery({ payload: original });
    const existingRow = {
      id: "existing-row-1",
      provider: input.provider,
      deliveryId: input.deliveryId,
      shopOrMerchantId: input.shopOrMerchantId,
      topic: input.topic,
      payload: original,
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING",
      attempts: 0,
    };
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce(existingRow);

    // Redelivered with byte-identical payload (as a legitimate provider retry
    // would send) — dedupes cleanly and returns the stored original.
    const result = await enqueueWebhookDelivery(delivery({ payload: original }));
    expect(result.record.payload).toBe(original);
  });
});

describe("enqueueWebhookDelivery — database failure", () => {
  it("propagates a non-P2002 create failure (fails closed, does not treat it as accepted)", async () => {
    db.webhookInbox.create.mockRejectedValueOnce(new Error("db down"));

    await expect(enqueueWebhookDelivery(delivery())).rejects.toThrow(
      "db down",
    );
    expect(db.webhookInbox.findUnique).not.toHaveBeenCalled();
  });

  it("propagates a failure reading back the conflicting row after a P2002", async () => {
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockRejectedValueOnce(new Error("read failed"));

    await expect(enqueueWebhookDelivery(delivery())).rejects.toThrow(
      "read failed",
    );
  });

  it("throws (does not silently accept) when a P2002 conflict's row cannot be found on read-back", async () => {
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce(null);

    await expect(enqueueWebhookDelivery(delivery())).rejects.toThrow();
  });
});
