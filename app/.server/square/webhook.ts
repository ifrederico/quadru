import { createHmac, timingSafeEqual } from "node:crypto";

// Square signs every webhook with HMAC-SHA256 over the notification URL
// concatenated with the raw request body, keyed by the subscription's
// signature key, base64-encoded into `x-square-hmacsha256-signature`.
//
// The URL is part of the signed message, so it must be byte-for-byte the URL
// registered in the Square Developer Console — not the one we reconstruct from
// the incoming request, which a proxy may have rewritten (scheme, host, or a
// trailing slash). Hence a dedicated env var rather than `new URL(request.url)`.

export const SQUARE_SIGNATURE_HEADER = "x-square-hmacsha256-signature";

function webhookSignatureKey(): string {
  const key = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  if (!key) throw new Error("SQUARE_WEBHOOK_SIGNATURE_KEY is not set");
  return key;
}

function webhookNotificationUrl(): string {
  const url = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL;
  if (!url) throw new Error("SQUARE_WEBHOOK_NOTIFICATION_URL is not set");
  return url;
}

// Constant-time compare. timingSafeEqual throws on length mismatch (and would
// leak length via that throw), so compare lengths first and bail — a wrong
// length is always a wrong signature.
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function verifySquareSignature(
  rawBody: string,
  signature: string | null,
  notificationUrl: string = webhookNotificationUrl(),
): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", webhookSignatureKey())
    .update(notificationUrl + rawBody)
    .digest("base64");
  return safeEqual(expected, signature);
}
