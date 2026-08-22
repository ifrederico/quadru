/** The iframe-protection header for documents Shopify's library does not cover.
 *
 *  `addDocumentResponseHeaders` sets a Content-Security-Policy with the
 *  frame-ancestors the admin needs, but ONLY when the request carries a valid
 *  `shop` param: an embedded app has no else branch in that helper. Quadru
 *  serves real HTML without a shop on the same origin — the marketing pages,
 *  /privacy and /terms (both submitted with the App Store listing), and the
 *  root error panel — and those went out with no frame-ancestors and no
 *  X-Frame-Options at all, i.e. embeddable by anyone.
 *
 *  Shopify's guidance for a document that is not rendered in the admin is
 *  frame-ancestors 'none'
 *  (https://shopify.dev/docs/apps/build/security/set-up-iframe-protection).
 *
 *  Applied only when nothing has set a CSP already, so this can never weaken or
 *  overwrite the admin's own policy — a shop-bearing document keeps exactly the
 *  header the library computed for it.
 */
export const FRAME_ANCESTORS_NONE = "frame-ancestors 'none';";

/** Paths that belong to the EMBEDDED surface and must stay frameable by the
 *  admin even when the request carries no shop param. That is a normal state,
 *  not an anomaly: in-admin client navigation produces query-less document
 *  URLs like /app/catalog on refresh, and auth bounces flow through /auth
 *  mid-handshake. Denying framing there would blank the embedded app inside
 *  the admin — so those documents keep whatever the library decided (a full
 *  policy when it could derive the shop, no header when it could not), and
 *  the 'none' fallback is reserved for documents that are never legitimately
 *  framed: marketing pages, /privacy, /terms, and the root error panel. */
function isEmbeddedSurfacePath(pathname: string): boolean {
  return (
    pathname === "/app" ||
    pathname.startsWith("/app/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/")
  );
}

export function ensureFrameProtection(
  request: Request,
  headers: Headers,
): void {
  if (headers.has("Content-Security-Policy")) return;
  if (isEmbeddedSurfacePath(new URL(request.url).pathname)) return;
  headers.set("Content-Security-Policy", FRAME_ANCESTORS_NONE);
}
