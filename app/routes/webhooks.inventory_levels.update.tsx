import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
} from "../.server/webhook-inbox";

// Shopify's half of the two-way inventory sync (see the model comment atop
// app/.server/shopify/inventory-sync.ts). authenticate.webhook throwing (a
// bad/missing HMAC) is fine — it 401s before any of our code runs.
//
// Persist-before-acknowledge: the delivery is durably recorded in the inbox
// (keyed on X-Shopify-Webhook-Id, which also anchors the downstream sync
// idempotency keys) BEFORE any 2xx. A transient failure to record is a retryable
// non-2xx so Shopify redelivers. Provider work belongs exclusively to the
// durable inbox worker, which compares this row's receivedAt with the outbound
// ProviderOperation's persisted attempt time so echo suppression survives queue
// delay and process restart. Once enqueue/dedupe succeeds this request
// acknowledges immediately, keeping Shopify's five-second delivery budget
// independent of Square latency and preventing one delivery from running twice.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } =
    await authenticate.webhook(request);

  try {
    await enqueueWebhookDelivery({
      provider: "SHOPIFY",
      deliveryId: webhookId,
      shopOrMerchantId: shop,
      topic,
      payload: JSON.stringify(payload),
    });
  } catch (error) {
    if (error instanceof WebhookInboxIdentityMismatchError) {
      console.error(
        `Shopify ${topic} ${webhookId} for ${shop} conflicts with an already-recorded delivery`,
        error,
      );
      return new Response(null, { status: 200 });
    }
    console.error(
      `Failed to durably record ${topic} ${webhookId} for ${shop}`,
      error,
    );
    return new Response("Webhook not durably accepted", { status: 503 });
  }

  return new Response(null, { status: 200 });
};
