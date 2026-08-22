import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  applyProductUpdateWebhook,
  type ProductUpdateWebhookPayload,
} from "../.server/shopify/product-webhooks";
import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
} from "../.server/webhook-inbox";

// Keeps the cached Shopify sweep in step with product edits (SKU, title,
// price, status) instead of waiting out the cache TTL. authenticate.webhook
// throwing (a bad/missing HMAC) is fine — it 401s before any of our code runs.
//
// Persist-before-acknowledge: the delivery is durably recorded in the inbox,
// keyed on Shopify's X-Shopify-Webhook-Id, BEFORE any 2xx. A transient failure
// to record is a retryable non-2xx so Shopify redelivers; a redelivery of an
// already-recorded id dedupes and is not reprocessed. The inline cache patch is
// a best-effort fast path retained until the P1-2.3 worker drains the inbox —
// its failure is swallowed (the fallback "drop the cache and resweep" needs no
// Shopify retry), but the durable record is what guarantees the event survives.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, webhookId, payload } =
    await authenticate.webhook(request);

  let accepted;
  try {
    accepted = await enqueueWebhookDelivery({
      provider: "SHOPIFY",
      deliveryId: webhookId,
      shopOrMerchantId: shop,
      topic,
      // Shopify's framework hands back a parsed object, never the original
      // request bytes, so the exact delivered JSON is reconstructed here.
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

  if (!accepted.isDuplicate) {
    try {
      await applyProductUpdateWebhook(
        shop,
        payload as unknown as ProductUpdateWebhookPayload,
        // "inline" and not the default "worker": this await sits between
        // Shopify's delivery and our 200. On "worker" the read-model patch
        // BLOCKS on the shop's SHOPIFY advisory lock, which an index flip can be
        // holding, and that wait holds a pooled connection out of a default pool
        // of about five, so a few concurrent deliveries during one flip can
        // starve every other transaction in the process. "inline" TRIES the
        // writer lock instead and declines immediately when a flip holds it (no
        // wait at all), with a short budget bounding everything that is not the
        // lock. Either way the result here is swallowed by design below, and the
        // durable inbox drain re-applies the delivery on the worker path.
        "inline",
      );
    } catch (error) {
      console.error(
        `Failed to apply products/update to the sweep cache for ${shop}`,
        error,
      );
    }
  }

  return new Response(null, { status: 200 });
};
