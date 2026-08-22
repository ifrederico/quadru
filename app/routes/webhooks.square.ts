import crypto from "node:crypto";

import type { ActionFunctionArgs } from "react-router";

import {
  SQUARE_SIGNATURE_HEADER,
  verifySquareSignature,
} from "../.server/square/webhook";
import {
  enqueueWebhookDelivery,
  WebhookInboxIdentityMismatchError,
} from "../.server/webhook-inbox";

// Public, non-embedded route. Square posts every subscribed event type here.
//
// This is NOT a Shopify webhook: `authenticate.webhook` verifies a Shopify HMAC
// over a different message and would reject these outright. Square's own
// signature scheme is verified in verifySquareSignature.

// Cap the request body BEFORE buffering it into memory. This endpoint is
// public and its signature can only be checked AFTER the bytes are read, so an
// unauthenticated attacker could otherwise stream an unbounded body and
// exhaust memory. The V9.3 audit confirmed Caddy applies no edge limit today,
// so the guard lives here at the application layer. Square's own payloads are
// a few KB (a count batch or a bare catalog-version ping); 1 MiB is orders of
// magnitude of headroom while still bounding the buffer.
const MAX_SQUARE_WEBHOOK_BODY_BYTES = 1_048_576;

type LimitedBody =
  | { tooLarge: true }
  | { tooLarge: false; body: string };

// Reads the raw body while enforcing a hard byte cap, so an oversized delivery
// is rejected without ever materializing the whole payload. The decoded string
// is byte-identical to `request.text()` (UTF-8), so the Square signature — which
// covers the exact raw bytes — still verifies over it.
async function readLimitedRawBody(
  request: Request,
  maxBytes: number,
): Promise<LimitedBody> {
  // Fast path: a truthful, oversized Content-Length is rejected before reading
  // a single byte.
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      return { tooLarge: true };
    }
  }

  const stream = request.body;
  if (!stream) return { tooLarge: false, body: "" };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    // Defends against an absent or lying Content-Length: a small/omitted header
    // paired with a large streamed body.
    if (total > maxBytes) {
      void reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, body: new TextDecoder().decode(buffer) };
}

// Only the delivery's identity is parsed here — the tenant (merchant_id), the
// event kind (type) and the dedup/idempotency anchor (event_id). The full
// payload is preserved verbatim in the inbox row and every follow-up effect
// (merchant→shop fan-out, catalog debounce, inventory application) is carried
// out durably by the P1-2.3 worker, never inline on this request.
interface SquareWebhookEvent {
  merchant_id?: string;
  type?: string;
  event_id?: string;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  // The signature covers the exact bytes Square sent. Read them under a hard
  // size cap first (public endpoint, no edge limit), then parse only after
  // verifying — re-serializing JSON would change the signed bytes.
  const limited = await readLimitedRawBody(
    request,
    MAX_SQUARE_WEBHOOK_BODY_BYTES,
  );
  if (limited.tooLarge) {
    console.error("Rejected oversized Square webhook body");
    return new Response("Payload too large", { status: 413 });
  }
  const rawBody = limited.body;
  const signature = request.headers.get(SQUARE_SIGNATURE_HEADER);

  if (!verifySquareSignature(rawBody, signature)) {
    console.error("Rejected Square webhook with an invalid signature");
    return new Response("Invalid signature", { status: 401 });
  }

  // Parse only enough to resolve the delivery's identity (event_id) and tenant
  // (merchant_id); the full payload is preserved verbatim in the inbox row.
  let event: SquareWebhookEvent;
  try {
    event = JSON.parse(rawBody) as SquareWebhookEvent;
  } catch {
    return new Response("Malformed body", { status: 400 });
  }

  const merchantId = event.merchant_id;
  if (!merchantId || !event.type) {
    return new Response("Missing merchant_id or type", { status: 400 });
  }

  // event_id anchors BOTH delivery deduplication (the inbox unique key) and the
  // downstream sync idempotency keys. Square does not guarantee an event_id, and
  // reusing "" would collapse EVERY id-less delivery onto one identity — distinct
  // events deduping onto one row, i.e. silent loss. Fall back to a fresh
  // per-delivery UUID so distinct id-less events cannot collide; an id-less
  // redelivery necessarily forfeits deduplication (a defensive fallback, not an
  // exactly-once guarantee).
  const eventId = event.event_id ?? crypto.randomUUID();

  // Persist-before-acknowledge: durably record the delivery, keyed on
  // (SQUARE, event_id), BEFORE returning any 2xx. A signature-verified
  // redelivery dedupes onto the original row and is harmless. Resolving the
  // merchant to its shop(s) is deliberately deferred until AFTER acceptance —
  // the inbox is merchant-scoped (a P1-2.3 worker fans out), so a transient DB
  // failure here must be a retryable non-2xx, never a lost delivery.
  let accepted;
  try {
    accepted = await enqueueWebhookDelivery({
      provider: "SQUARE",
      deliveryId: eventId,
      shopOrMerchantId: merchantId,
      topic: event.type,
      payload: rawBody,
    });
  } catch (error) {
    if (error instanceof WebhookInboxIdentityMismatchError) {
      // The event_id was already committed with different bytes — a provider
      // bug or id collision. The original is preserved; nothing is retryable,
      // so acknowledge to stop the redelivery loop rather than 5xx forever.
      console.error(
        `Square webhook ${eventId} for ${merchantId} conflicts with an already-recorded delivery`,
        error,
      );
      return new Response(null, { status: 200 });
    }
    console.error(
      `Failed to durably record Square ${event.type} for ${merchantId}`,
      error,
    );
    return new Response("Webhook not durably accepted", { status: 503 });
  }

  if (accepted.isDuplicate) {
    // Already durably accepted by an earlier delivery — do not reprocess. The
    // worker (P1-2.3) processes the original row at most once.
    return new Response(null, { status: 200 });
  }

  // Durably accepted. Every follow-up effect is intentionally left to the
  // P1-2.3 worker (P1-2.4 removed all process-local follow-up here): the worker
  // resolves the merchant to its shop(s), applies auto-refresh gating, coalesces
  // catalog.version.updated into a durable refresh trigger, and routes inventory
  // counts through the sync engine keyed on this delivery's event_id. Doing that
  // work inline as detached promises risked losing it to a crash after the 2xx;
  // the inbox row is now the single durable hand-off. Merchant resolution and
  // topic routing therefore happen in the worker, not on this request.
  return new Response(null, { status: 200 });
};
