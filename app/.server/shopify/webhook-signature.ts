import { createHmac, timingSafeEqual } from "node:crypto";

// -----------------------------------------------------------------------
// Shopify webhook verification WITHOUT the session side effects.
//
// `authenticate.webhook` does two things: it validates the HMAC, and then it
// loads the shop's offline session and — because `future.expiringOfflineAccessTokens`
// is on (app/shopify.server.ts) — REFRESHES that token whenever it is within
// five minutes of expiry. A failed refresh throws before the route body runs,
// and the library turns anything that is not `invalid_subject_token` into a
// bare `Response(500)`.
//
// For the two DESTRUCTIVE lifecycle deliveries that is exactly backwards. On
// app/uninstalled the merchant has just revoked our tokens, so a refresh
// attempted inside that five-minute window is the LIKELY outcome, not the
// unlikely one — and it strands the uninstall: the teardown never runs, the
// Session rows survive, and the shop/redact ~48h later loads the same dead
// session and fails identically, so the mandatory GDPR wipe never happens.
// A shop that uninstalled must never be un-teardown-able because its token
// refresh failed.
//
// So these routes verify the delivery themselves. Authenticity is the ONLY
// thing they need from Shopify: the shop domain, topic, delivery id and
// trigger time all travel in signed-over headers, and the teardown path holds
// no Shopify session at all. Verification is the same HMAC-SHA256-over-the-raw-
// body check the library performs, in the same constant-time shape the Square
// webhook verifier already uses (app/.server/square/webhook.ts) — deliberately
// not a second OAuth surface.
// -----------------------------------------------------------------------

// Module-private: validateShopifyWebhook below is the only supported entry
// point, so nothing else has to agree on header spellings.
const SHOPIFY_HMAC_HEADER = "x-shopify-hmac-sha256";
const SHOPIFY_TOPIC_HEADER = "x-shopify-topic";
const SHOPIFY_SHOP_DOMAIN_HEADER = "x-shopify-shop-domain";
const SHOPIFY_WEBHOOK_ID_HEADER = "x-shopify-webhook-id";
const SHOPIFY_TRIGGERED_AT_HEADER = "x-shopify-triggered-at";

// The webhook HMAC is keyed by the app's client secret — the same value
// shopifyApp() is configured with. Read lazily (not at module load) so an
// import in a test or a build step cannot fail on a missing env var.
function webhookSecret(): string {
  const secret = process.env.SHOPIFY_API_SECRET;
  if (!secret) throw new Error("SHOPIFY_API_SECRET is not set");
  return secret;
}

// Constant-time compare. timingSafeEqual throws on a length mismatch (and would
// leak length through that throw), so lengths are compared first — a wrong
// length is always a wrong signature. Same helper shape as the Square verifier.
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** True when `signature` is Shopify's base64 HMAC-SHA256 over exactly these
 *  body bytes. The body must be the raw delivered text: re-serializing the
 *  parsed JSON changes the signed bytes. */
function verifyShopifyWebhookSignature(
  rawBody: string,
  signature: string | null,
): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", webhookSecret())
    .update(rawBody, "utf8")
    .digest("base64");
  return safeEqual(expected, signature);
}

/** The identity of one verified Shopify delivery — everything the durable
 *  lifecycle path needs, all of it covered by the signed request. */
interface ShopifyWebhookDelivery {
  /** X-Shopify-Shop-Domain. */
  shop: string;
  /** X-Shopify-Topic, normalized to the STORAGE form the rest of this codebase
   *  uses (`APP_UNINSTALLED`, not `app/uninstalled`) so an inbox row written
   *  here is indistinguishable from one written by a route that went through
   *  `authenticate.webhook`. Mirrors the library's own `topicForStorage`. */
  topic: string;
  /** X-Shopify-Webhook-Id — the delivery identity the inbox dedupes on. */
  webhookId: string;
  /** X-Shopify-Triggered-At: when Shopify generated the event. Null when the
   *  header is absent or unparseable; the teardown guard treats that case
   *  conservatively (see shouldSkipTeardown). */
  triggeredAt: Date | null;
  /** The exact delivered bytes, preserved verbatim for the inbox row. */
  rawBody: string;
}

export type ShopifyWebhookValidation =
  | { ok: true; delivery: ShopifyWebhookDelivery }
  /** `status` is what the route must answer with: 401 for a bad signature
   *  (Shopify's documented expectation), 400 for a well-signed delivery whose
   *  identity headers are missing — a retry cannot fix either. */
  | { ok: false; status: 401 | 400; reason: string };

/** The library's `topicForStorage`, reproduced so a topic recorded here matches
 *  the one `authenticate.webhook` would have produced for the same delivery. */
function topicForStorage(topic: string): string {
  return topic.toUpperCase().replace(/\/|\./g, "_");
}

function parseTriggeredAtHeader(raw: string | null): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Read and verify one Shopify webhook delivery, touching no session storage and
 * therefore never triggering an offline-token refresh.
 *
 * Consumes the request body — call it once, and use the returned `rawBody`
 * (the exact signed bytes) for anything that must persist the payload.
 */
export async function validateShopifyWebhook(
  request: Request,
): Promise<ShopifyWebhookValidation> {
  if (request.method !== "POST") {
    return { ok: false, status: 400, reason: "non-POST webhook request" };
  }

  const rawBody = await request.text();
  const signature = request.headers.get(SHOPIFY_HMAC_HEADER);
  if (!verifyShopifyWebhookSignature(rawBody, signature)) {
    return { ok: false, status: 401, reason: "invalid HMAC" };
  }

  // Only reached for a delivery Shopify itself signed, so a missing identity
  // header is a protocol change or a proxy stripping headers — not something a
  // redelivery of the same bytes would fix. 400, and say which header.
  const shop = request.headers.get(SHOPIFY_SHOP_DOMAIN_HEADER);
  const topic = request.headers.get(SHOPIFY_TOPIC_HEADER);
  const webhookId = request.headers.get(SHOPIFY_WEBHOOK_ID_HEADER);
  const missing = [
    shop ? null : SHOPIFY_SHOP_DOMAIN_HEADER,
    topic ? null : SHOPIFY_TOPIC_HEADER,
    webhookId ? null : SHOPIFY_WEBHOOK_ID_HEADER,
  ].filter((name): name is string => name !== null);
  if (missing.length > 0) {
    return {
      ok: false,
      status: 400,
      reason: `missing header(s): ${missing.join(", ")}`,
    };
  }

  return {
    ok: true,
    delivery: {
      shop: shop as string,
      topic: topicForStorage(topic as string),
      webhookId: webhookId as string,
      triggeredAt: parseTriggeredAtHeader(
        request.headers.get(SHOPIFY_TRIGGERED_AT_HEADER),
      ),
      rawBody,
    },
  };
}
