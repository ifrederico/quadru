// Square's consent page refuses to be framed, so the connect button breaks the
// browser out of the admin iframe with `window.open(authorizeUrl, "_top")`.
// Everything below is about getting that top-level browser back into the
// embedded app afterwards, in the right frame each time.

// Absolute admin.shopify.com URL for the embedded completion route. This is
// the top-level breakout BACK INTO the admin: Square redirects the top-level
// browser to the public callback, which has no Shopify session of its own, so
// it hands the browser to the admin and lets Shopify authenticate the merchant
// before any token exchange happens.
export function authorizationCompletionUrl(
  shop: string,
  params: Record<string, string>,
): string {
  const storeHandle = shop.replace(/\.myshopify\.com$/i, "");
  const appHandle = process.env.SHOPIFY_APP_HANDLE || "quadru";
  const search = new URLSearchParams(params).toString();
  return (
    `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}` +
    `/apps/${encodeURIComponent(appHandle)}/app/square-auth-complete` +
    (search ? `?${search}` : "")
  );
}

// Params Shopify Admin puts on an embedded app's document request. A redirect
// issued from INSIDE the app frame has to carry them forward or the next
// document request reaches authenticate.admin with nothing to recover the
// session from (validateShopAndHostParams / ensureSessionTokenSearchParamIfRequired
// in @shopify/shopify-app-react-router). Forwarding a spent id_token is safe:
// the library answers an invalid one on a document request by bouncing through
// App Bridge for a fresh token.
const EMBEDDED_CONTEXT_PARAMS = ["embedded", "shop", "host", "id_token"];

// Same-origin dashboard URL for a redirect issued from an already-embedded
// route. The completion route runs inside the admin's app iframe, so it must
// NOT redirect to admin.shopify.com: the admin refuses to be framed, and the
// iframe would land on a blocked page immediately after a successful connect.
// Staying same-origin keeps the app in its frame and lets App Bridge sync the
// address bar.
export function embeddedDashboardUrl(
  request: Request,
  params: Record<string, string> = {},
): string {
  const incoming = new URL(request.url).searchParams;
  const search = new URLSearchParams(params);
  for (const key of EMBEDDED_CONTEXT_PARAMS) {
    const value = incoming.get(key);
    if (value) search.set(key, value);
  }
  // `code` and `state` are deliberately NOT forwarded. Both are spent by the
  // time this runs, and a used Square authorization code has no business
  // sitting in the merchant's address bar or browser history.
  return `/app?${search.toString()}`;
}
