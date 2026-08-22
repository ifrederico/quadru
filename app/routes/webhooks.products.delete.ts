import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  applyProductDeleteWebhook,
  type ProductDeleteWebhookPayload,
} from "../.server/shopify/product-webhooks";
import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
} from "../.server/webhook-inbox";

// Drops a deleted product's rows from the cached Shopify sweep so the Catalog
// stops counting it before the next resweep. Same durable contract as
// webhooks.products.update: 401 on bad HMAC via authenticate.webhook throwing,
// then persist-before-acknowledge — the delivery is durably recorded in the
// inbox (keyed on X-Shopify-Webhook-Id) before any 2xx, a transient record
// failure is a retryable non-2xx, and the inline eviction is a best-effort fast
// path (the Catalog's lazy display-time eviction covers a delivery it misses).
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
      await applyProductDeleteWebhook(
        shop,
        payload as unknown as ProductDeleteWebhookPayload,
        // "inline" for the same reason as webhooks.products.update.ts: this
        // await is in front of a 200 Shopify has already stopped waiting for,
        // so its read-model write TRIES the shop's SHOPIFY advisory lock and
        // declines immediately when an index flip holds it rather than queueing
        // behind one. The durable drain re-applies it on the worker path.
        "inline",
      );
    } catch (error) {
      console.error(
        `Failed to apply products/delete to the sweep cache for ${shop}`,
        error,
      );
    }
  }

  return new Response(null, { status: 200 });
};
