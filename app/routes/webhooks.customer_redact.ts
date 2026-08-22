import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  redactShopifyOrderLines,
  summarizeShopifyOrderLines,
} from "../.server/analytics/customer-redaction";
import {
  attachComplianceDisclosureSummary,
  openComplianceDataRequest,
} from "../.server/compliance/data-requests";

// Mandatory GDPR compliance webhook, covering both customers/data_request and
// customers/redact at a single URI (see shopify.app.toml).
//
// THIS ROUTE USED TO ANSWER "Quadru stores no customer data" AND TOUCH
// NOTHING. That was true of the pre-Analytics schema — sessions, shop
// settings, the Square connection, the cached Square catalog — and it stopped
// being true the day Analytics v1 shipped. AnalyticsSalesLine now holds one
// row per ingested Shopify sale, keyed by (shop, source, orderId, lineId) and
// carrying quantity, money and product identity, obtained under the
// read_orders scope. Shopify is explicit that an app granted order
// data receives these payloads with "the resource IDs that you need to redact
// or delete" — so the payload's `orders_to_redact` / `orders_requested` arrays
// are the whole point of the delivery, and ignoring them left a redacted
// customer's order lines in the ledger until uninstall.
// (https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance)
//
// SCOPE OF WHAT THIS CAN ERASE. Only SHOPIFY-source ledger rows for the named
// orders. Square rows describe the merchant's own Square sales under a
// separate authorization and are keyed by Square order ids — a Shopify
// redaction says nothing about them, so they are deliberately untouched.
// Shop-wide erasure is shop/redact's job (webhooks.shop_redact.ts), and this
// route never receives that topic.
//
// authenticate.webhook verifies the HMAC and throws its own 401 for invalid
// requests, so everything below this line is a Shopify-signed delivery.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { topic, shop, payload } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  // The library reports topics as CUSTOMERS_REDACT / CUSTOMERS_DATA_REQUEST;
  // the wire form is customers/redact. Normalizing both spellings means a
  // library change cannot silently turn this route back into a no-op.
  const normalizedTopic = topic.toUpperCase().replace(/\//g, "_");
  const body = (payload ?? {}) as {
    orders_to_redact?: unknown;
    orders_requested?: unknown;
    data_request?: { id?: unknown };
  };

  if (normalizedTopic === "CUSTOMERS_REDACT") {
    const orders = Array.isArray(body.orders_to_redact)
      ? body.orders_to_redact
      : [];
    // Deletes are naturally idempotent, so this runs INLINE rather than
    // through the durable inbox: it is a handful of indexed statements over
    // one customer's orders, well inside the five-second budget, and a
    // redelivery after any failure simply repeats it to the same end state.
    const { deleted } = await redactShopifyOrderLines(shop, orders);
    console.log(
      JSON.stringify({
        type: "compliance-webhook",
        level: "info",
        topic: normalizedTopic,
        shop,
        orderCount: orders.length,
        deletedSalesLines: deleted,
      }),
    );
    return new Response(null, { status: 200 });
  }

  if (normalizedTopic === "CUSTOMERS_DATA_REQUEST") {
    const orders = Array.isArray(body.orders_requested)
      ? body.orders_requested
      : [];
    const shopifyRequestId = body.data_request?.id;
    const receivedAt = new Date();

    try {
      // CASE FIRST, SUMMARY SECOND. If the ledger read or second write fails,
      // the OPEN obligation is already durable and this non-2xx asks Shopify to
      // retry the unfinished work. The unique Shopify request identity makes
      // every delivery converge on the same row without extending its deadline.
      const complianceCase = await openComplianceDataRequest({
        shop,
        shopifyRequestId,
        ordersRequested: orders,
        receivedAt,
      });
      if (complianceCase.status === "FULFILLED") {
        console.log(
          JSON.stringify({
            type: "compliance-webhook",
            level: "info",
            topic: normalizedTopic,
            shop,
            action: "fulfilled-redelivery-acknowledged",
            caseId: complianceCase.id,
            shopifyRequestId: complianceCase.shopifyRequestId,
          }),
        );
        return new Response(null, { status: 200 });
      }

      const disclosures = await summarizeShopifyOrderLines(shop, orders);
      const summarized = await attachComplianceDisclosureSummary({
        shop,
        shopifyRequestId,
        disclosures,
      });

      // Shopify requires the data to be provided to the store owner directly.
      // Quadru still has no verified outbound-delivery path, so this event names
      // the durable case and deadline but deliberately keeps requested order ids
      // and ledger detail out of the log stream. The operator retrieves and
      // completes it through scripts/compliance-data-requests.ts.
      console.warn(
        JSON.stringify({
          type: "compliance-webhook",
          level: "warn",
          topic: normalizedTopic,
          shop,
          action: "operator-review-required",
          caseId: complianceCase.id,
          shopifyRequestId: complianceCase.shopifyRequestId,
          dueAt: complianceCase.dueAt.toISOString(),
          summaryGeneratedAt:
            summarized.summaryGeneratedAt?.toISOString() ?? null,
          orderCount: orders.length,
          storedSalesLines: disclosures.reduce(
            (total, entry) => total + entry.lineCount,
            0,
          ),
        }),
      );
      return new Response(null, { status: 200 });
    } catch (error) {
      // Never acknowledge a request whose durable case or summary could not be
      // written. Shopify's redelivery is the recovery path; any case committed
      // before a later failure remains visible to the operator in the meantime.
      console.error(
        JSON.stringify({
          type: "compliance-webhook",
          level: "error",
          topic: normalizedTopic,
          shop,
          action: "durable-case-write-failed",
          // Do not copy a provider/Prisma error message into logs: it can
          // contain query values. The stable action plus error type is enough
          // to locate the failed path without duplicating order identifiers.
          errorType: error instanceof Error ? error.name : typeof error,
        }),
      );
      return new Response(null, { status: 503 });
    }
  }

  // A topic this URI is not registered for. Acknowledge so Shopify stops
  // retrying, and change nothing — in particular, a shop-level topic that
  // somehow arrived here must not be treated as an order redaction.
  console.warn(
    JSON.stringify({
      type: "compliance-webhook",
      level: "warn",
      topic: normalizedTopic,
      shop,
      action: "ignored-unexpected-topic",
    }),
  );
  return new Response(null, { status: 200 });
};
