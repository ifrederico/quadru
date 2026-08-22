import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
} from "../webhook-inbox";
import { validateShopifyWebhook } from "./webhook-signature";

// -----------------------------------------------------------------------
// The shared accept-and-acknowledge path for the two DESTRUCTIVE lifecycle
// deliveries (app/uninstalled, shop/redact).
//
// WHY THESE TWO ROUTES ARE NOT LIKE THE OTHERS
//
// Every other Shopify webhook route in this app already persists-then-acks
// (webhooks.products.update.ts, webhooks.inventory_levels.update.tsx). These
// two ran the whole teardown INLINE instead: one interactive transaction that
// takes a cross-process advisory lock, makes an outbound Square revoke, and
// then issues ~30 shop-scoped deleteMany statements — budgeted at
// `maxWait: 5_000, timeout: 20_000` (shop-lifecycle-lock.ts), i.e. up to 25
// seconds inside a handler Shopify gives five seconds to answer
// (https://shopify.dev/docs/apps/build/webhooks/troubleshoot). Shopify's own
// guidance is to queue and respond first
// (https://shopify.dev/docs/apps/build/webhooks/verify-deliveries), which is
// exactly what the durable inbox is for.
//
// So the delivery is recorded in the inbox — keyed on X-Shopify-Webhook-Id,
// carrying X-Shopify-Triggered-At in `sourceOccurredAt` — and the existing
// webhook-inbox worker runs teardownShop off the request path.
//
// WHAT DEFERRING MUST NOT BREAK
//
// teardownShop's guarantees are all expressed against two timestamps: the
// delivery's TRIGGER time (X-Shopify-Triggered-At) and its RECEIPT time. Both
// now have to survive the hand-off, or deferral silently changes behavior:
//
//   * trigger time is carried on the row (`sourceOccurredAt`), so the install-
//     generation guard compares against the same value it would have inline;
//   * receipt time is the row's own `receivedAt` — the moment we durably
//     ACCEPTED the delivery — and teardownShop takes it as `trigger.receivedAt`
//     rather than reading the wall clock at processing time. Without that, a
//     headerless uninstall processed after a reinstall would record an
//     uninstall tombstone NEWER than the reinstall's installedAt, making a live
//     shop read "not live" and handing its data to the next redact. Receipt
//     time is what the inline code meant by `new Date()`; deferral only changes
//     WHERE it is read, not WHICH instant it is.
//
// Ordering is otherwise unchanged: teardown still takes the shop lifecycle lock
// against afterAuth, the inbox drains oldest-first, and every skip path still
// records its uninstall evidence.
// -----------------------------------------------------------------------

/**
 * Verify a lifecycle delivery (without touching session storage — see
 * webhook-signature.ts for why that matters here) and durably record it for the
 * inbox worker. Returns the exact response the route should send.
 *
 * Non-2xx is reserved for "not durably accepted": Shopify then redelivers, and
 * the inbox dedupes the redelivery onto the original row.
 */
export async function acceptLifecycleWebhook(
  request: Request,
): Promise<Response> {
  const validation = await validateShopifyWebhook(request);
  if (!validation.ok) {
    console.error(
      `Rejected Shopify lifecycle webhook: ${validation.reason}`,
    );
    return new Response(null, { status: validation.status });
  }

  const { shop, topic, webhookId, triggeredAt, rawBody } = validation.delivery;
  console.log(`Received ${topic} webhook for ${shop}`);

  try {
    await enqueueWebhookDelivery({
      provider: "SHOPIFY",
      deliveryId: webhookId,
      shopOrMerchantId: shop,
      topic,
      // The exact delivered bytes, like every other inbox writer. The lifecycle
      // handler reads nothing out of the body (shop, topic and trigger time all
      // travel in signed headers), but storing the payload verbatim keeps the
      // inbox's one contract intact — and teardown deletes the shop's inbox
      // rows, so the uninstall payload's merchant contact details do not
      // outlive the wipe.
      payload: rawBody,
      // The install-generation guard's trigger time, carried durably so the
      // worker decides with the same value an inline handler would have used.
      sourceOccurredAt: triggeredAt,
    });
  } catch (error) {
    if (error instanceof WebhookInboxIdentityMismatchError) {
      // The delivery id was already committed with different bytes — a provider
      // bug or an id collision. The original row is preserved and nothing here
      // is retryable, so acknowledge to stop the redelivery loop.
      console.error(
        `Shopify ${topic} ${webhookId} for ${shop} conflicts with an already-recorded delivery`,
        error,
      );
      return new Response(null, { status: 200 });
    }
    // NOT acknowledged: a lifecycle delivery we failed to record must come
    // back. Shopify retries a non-2xx eight times over four hours.
    console.error(
      `Failed to durably record ${topic} ${webhookId} for ${shop}`,
      error,
    );
    return new Response("Webhook not durably accepted", { status: 503 });
  }

  // Durably accepted (or deduped onto an already-accepted row). The worker owns
  // the teardown from here.
  return new Response(null, { status: 200 });
}
