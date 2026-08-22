import { createHmac } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { verifySquareSignature } from "../app/.server/square/webhook";
import { action } from "../app/routes/webhooks.square";

// P1-2.4 moved ALL follow-up work off this request. The route's only job is to
// verify the Square signature and durably record the delivery in the webhook
// inbox before returning 2xx; the P1-2.3 worker resolves the merchant to its
// shop(s), applies auto-refresh gating, coalesces catalog.version.updated into a
// durable refresh trigger, and routes inventory counts through the sync engine.
// These tests therefore assert the route RECORDS the delivery and never does any
// inline processing — no merchant→shop resolution, no detached promises.

const db = prisma as unknown as PrismaMock;

const SIGNATURE_KEY = "test-webhook-signature-key";
const NOTIFICATION_URL = "https://example-app.myshopify.io/webhooks/square";
const MERCHANT_ID = "MERCHANT1";

function sign(
  body: string,
  url = NOTIFICATION_URL,
  key = SIGNATURE_KEY,
): string {
  return createHmac("sha256", key)
    .update(url + body)
    .digest("base64");
}

function webhookRequest(
  body: unknown,
  signature?: string | null,
): ActionFunctionArgs {
  const raw = JSON.stringify(body);
  const headers = new Headers();
  const value = signature === undefined ? sign(raw) : signature;
  if (value !== null) headers.set("x-square-hmacsha256-signature", value);
  const request = new Request(NOTIFICATION_URL, {
    method: "POST",
    body: raw,
    headers,
  });
  return { request, params: {}, context: {} } as ActionFunctionArgs;
}

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`provider`,`deliveryId`)",
    { code: "P2002", clientVersion: "6.16.3" },
  );
}

const catalogEvent = {
  merchant_id: MERCHANT_ID,
  type: "catalog.version.updated",
  event_id: "evt-1",
  data: { object: { catalog_version: { updated_at: "2026-07-09T00:00:00Z" } } },
};

const inventoryEvent = {
  merchant_id: MERCHANT_ID,
  type: "inventory.count.updated",
  event_id: "evt-2",
  data: {
    object: {
      inventory_counts: [
        {
          catalog_object_id: "VAR1",
          catalog_object_type: "ITEM_VARIATION",
          location_id: "LOC1",
          quantity: "10",
          state: "IN_STOCK",
        },
      ],
    },
  },
};

describe("verifySquareSignature", () => {
  it("accepts a signature over notificationUrl + rawBody", () => {
    const body = JSON.stringify(catalogEvent);
    expect(verifySquareSignature(body, sign(body))).toBe(true);
  });

  it("rejects a tampered body", () => {
    const body = JSON.stringify(catalogEvent);
    const signature = sign(body);
    expect(verifySquareSignature(body + " ", signature)).toBe(false);
  });

  it("rejects a signature computed over a different notification URL", () => {
    // The URL is part of the signed message, which is why we pin it in env
    // rather than reconstructing it from the request.
    const body = JSON.stringify(catalogEvent);
    const wrongUrl = sign(body, "https://evil.example.com/webhooks/square");
    expect(verifySquareSignature(body, wrongUrl)).toBe(false);
  });

  it("rejects a signature made with the wrong key", () => {
    const body = JSON.stringify(catalogEvent);
    expect(
      verifySquareSignature(body, sign(body, NOTIFICATION_URL, "wrong")),
    ).toBe(false);
  });

  it("rejects a missing signature", () => {
    expect(verifySquareSignature("{}", null)).toBe(false);
  });

  it("rejects a wrong-length signature without throwing", () => {
    // timingSafeEqual throws on length mismatch; the guard must catch that
    // before it reaches crypto.
    expect(() => verifySquareSignature("{}", "short")).not.toThrow();
    expect(verifySquareSignature("{}", "short")).toBe(false);
  });
});

describe("webhooks.square — authentication", () => {
  it("401s an unsigned request and records nothing", async () => {
    const response = await action(webhookRequest(catalogEvent, null));

    expect(response.status).toBe(401);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });

  it("401s a forged signature and records nothing", async () => {
    const response = await action(
      webhookRequest(catalogEvent, "AAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
    );

    expect(response.status).toBe(401);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });
});

describe("webhooks.square — durable acceptance", () => {
  it("records a catalog event verbatim, keyed on (SQUARE, event_id), and 200s without any inline processing", async () => {
    const raw = JSON.stringify(catalogEvent);

    const response = await action(webhookRequest(catalogEvent));

    expect(response.status).toBe(200);
    expect(db.webhookInbox.create).toHaveBeenCalledTimes(1);
    expect(db.webhookInbox.create.mock.calls[0][0].data).toMatchObject({
      provider: "SQUARE",
      deliveryId: "evt-1",
      shopOrMerchantId: MERCHANT_ID,
      topic: "catalog.version.updated",
      // The exact verified bytes, preserved verbatim — never re-serialized.
      payload: raw,
    });
    // Follow-up (merchant→shop fan-out, debounced delta) is the worker's job.
    expect(db.squareConnection.findMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.upsert).not.toHaveBeenCalled();
  });

  it("records an inventory event verbatim and 200s without applying counts inline", async () => {
    const raw = JSON.stringify(inventoryEvent);

    const response = await action(webhookRequest(inventoryEvent));

    expect(response.status).toBe(200);
    expect(db.webhookInbox.create).toHaveBeenCalledTimes(1);
    expect(db.webhookInbox.create.mock.calls[0][0].data).toMatchObject({
      provider: "SQUARE",
      deliveryId: "evt-2",
      shopOrMerchantId: MERCHANT_ID,
      topic: "inventory.count.updated",
      payload: raw,
    });
    // Counts are applied and synced by the worker, never on this request.
    expect(db.squareConnection.findMany).not.toHaveBeenCalled();
  });

  it("records an unsubscribed event type too, so the worker (not the route) decides its fate", async () => {
    // The route no longer switches on topic. The subscription only delivers the
    // types we asked for; anything else is still recorded and left to the worker.
    const response = await action(
      webhookRequest({
        merchant_id: MERCHANT_ID,
        type: "payment.created",
        event_id: "evt-pay",
      }),
    );

    expect(response.status).toBe(200);
    expect(db.webhookInbox.create.mock.calls[0][0].data).toMatchObject({
      provider: "SQUARE",
      deliveryId: "evt-pay",
      topic: "payment.created",
    });
  });

  it("returns a retryable 503 and records nothing when the inbox write fails", async () => {
    // A transient DB failure BEFORE durable acceptance must make Square retry,
    // not be silently swallowed with a 200.
    db.webhookInbox.create.mockRejectedValueOnce(new Error("db down"));

    const response = await action(webhookRequest(catalogEvent));

    expect(response.status).toBe(503);
    expect(db.squareConnection.findMany).not.toHaveBeenCalled();
  });

  it("dedupes a signature-verified redelivery onto the original row without reprocessing", async () => {
    const raw = JSON.stringify(catalogEvent);
    // The unique (provider, deliveryId) index rejects the second insert; the
    // inbox reads back the byte-identical original and reports a duplicate.
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce({
      id: "existing-row-1",
      provider: "SQUARE",
      deliveryId: "evt-1",
      shopOrMerchantId: MERCHANT_ID,
      topic: "catalog.version.updated",
      payload: raw,
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING",
      attempts: 0,
    });

    const response = await action(webhookRequest(catalogEvent));

    expect(response.status).toBe(200);
    // Already durably accepted — never resolve shops or process a duplicate.
    expect(db.squareConnection.findMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.upsert).not.toHaveBeenCalled();
  });

  it("200s (without reprocessing) when a delivery id is reused with a mismatched payload", async () => {
    // The inbox throws WebhookInboxIdentityMismatchError; the route acknowledges
    // to stop the redelivery loop while preserving the original row.
    db.webhookInbox.create.mockRejectedValueOnce(p2002());
    db.webhookInbox.findUnique.mockResolvedValueOnce({
      id: "existing-row-1",
      provider: "SQUARE",
      deliveryId: "evt-1",
      shopOrMerchantId: MERCHANT_ID,
      topic: "catalog.version.updated",
      // Different bytes recorded under the same id.
      payload: JSON.stringify({ ...catalogEvent, event_id: "evt-1", extra: 1 }),
      sourceOccurredAt: null,
      receivedAt: new Date(),
      status: "PENDING",
      attempts: 0,
    });

    const response = await action(webhookRequest(catalogEvent));

    expect(response.status).toBe(200);
  });

  it("falls back to a fresh per-delivery id for an id-less event, so distinct id-less events cannot collide", async () => {
    // Square does not guarantee an event_id. A per-delivery UUID fallback keeps
    // distinct id-less deliveries apart in the inbox instead of collapsing them
    // onto one identity.
    const idlessEvent = {
      merchant_id: MERCHANT_ID,
      type: "inventory.count.updated",
      data: { object: { inventory_counts: [] } },
    };

    await action(webhookRequest(idlessEvent));
    await action(webhookRequest(idlessEvent));

    expect(db.webhookInbox.create).toHaveBeenCalledTimes(2);
    const firstId = db.webhookInbox.create.mock.calls[0][0].data.deliveryId;
    const secondId = db.webhookInbox.create.mock.calls[1][0].data.deliveryId;
    expect(firstId).not.toBe("");
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/); // a UUID fallback
    // Two distinct id-less deliveries get DISTINCT ids → no inbox-key collision.
    expect(firstId).not.toBe(secondId);
  });
});

describe("webhooks.square — malformed input", () => {
  it("400s a signed body that isn't JSON", async () => {
    const raw = "not json";
    const headers = new Headers({ "x-square-hmacsha256-signature": sign(raw) });
    const request = new Request(NOTIFICATION_URL, {
      method: "POST",
      body: raw,
      headers,
    });

    const response = await action({
      request,
      params: {},
      context: {},
    } as ActionFunctionArgs);

    expect(response.status).toBe(400);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });

  it("400s a signed event with no merchant_id", async () => {
    const response = await action(
      webhookRequest({ type: "catalog.version.updated" }),
    );

    expect(response.status).toBe(400);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });
});

describe("webhooks.square — request body limit", () => {
  it("413s an oversized body (declared Content-Length) before verifying or buffering it", async () => {
    // The endpoint is public and the signature can only be checked after the
    // bytes are read, so an unbounded body must be rejected up front. undici
    // sets Content-Length for a string body, exercising the fast-reject path.
    const raw = "x".repeat(1_100_000);
    const headers = new Headers({
      "x-square-hmacsha256-signature": sign(raw),
    });
    const request = new Request(NOTIFICATION_URL, {
      method: "POST",
      body: raw,
      headers,
    });

    const response = await action({
      request,
      params: {},
      context: {},
    } as ActionFunctionArgs);

    expect(response.status).toBe(413);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });

  it("413s an oversized streamed body whose length is not declared up front", async () => {
    // A chunked body carries no Content-Length, so the byte-counting cap in the
    // read loop — not the header fast path — is what bounds memory here.
    const chunk = new TextEncoder().encode("x".repeat(600_000));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(NOTIFICATION_URL, {
      method: "POST",
      body: stream,
      headers: new Headers({ "x-square-hmacsha256-signature": "sig" }),
      // Required by undici for a streaming request body.
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await action({
      request,
      params: {},
      context: {},
    } as ActionFunctionArgs);

    expect(response.status).toBe(413);
    expect(db.webhookInbox.create).not.toHaveBeenCalled();
  });
});
