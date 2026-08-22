/** The public marketing site and the embedded app are one origin behind
 *  Cloudflare — quadruapp.com and app.quadruapp.com hit the same server. These
 *  helpers let a route tell which hostname it was reached through. */

/** Hostname the embedded app is served on, derived from SHOPIFY_APP_URL. */
function appHostname(): string | null {
  const appUrl = process.env.SHOPIFY_APP_URL;
  if (!appUrl) return null;

  try {
    return new URL(appUrl).hostname;
  } catch {
    return null;
  }
}

/** True when the request arrived on the embedded app's hostname rather than
 *  the marketing domain. Requires the proxy to pass the original Host header. */
export function isAppHost(request: Request): boolean {
  const expected = appHostname();
  if (!expected) return false;

  return new URL(request.url).hostname === expected;
}

/** Public App Store listing, once the app is published. Unset before launch —
 *  apps.shopify.com/<handle> 404s until Shopify makes the listing live, so
 *  callers must handle null rather than redirect merchants to a dead page. */
export function appStoreUrl(): string | null {
  return process.env.SHOPIFY_APP_STORE_URL || null;
}
