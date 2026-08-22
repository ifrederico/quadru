// Helpers for pointing a browser back at Quadru inside the Shopify admin, and
// for recognising the "you are outside the admin" failures that make that
// necessary. app/root.tsx's ErrorBoundary is the only caller today.
//
// Everything here runs in the BROWSER as well as on the server, because a root
// error boundary renders in both places. So nothing in this file may read
// process.env: Vite does not define it in the client bundle and the reference
// would throw while rendering the error page, turning a handled error into a
// blank document. The app handle is passed in by the caller instead, sourced
// from the root loader, which does run on the server.

import { isRouteErrorResponse } from "react-router";

/** Fallback when SHOPIFY_APP_HANDLE is unset. Mirrors the default used by the
 *  billing returnUrl in app/shopify.server.ts and by the embedded URL builder
 *  in app/.server/square/oauth-navigation.ts. */
export const DEFAULT_APP_HANDLE = "quadru";

/** Header Shopify's auth strategy puts on the response it throws when the
 *  session needs re-authorizing. React Router keeps a thrown Response's
 *  headers OUT of the ErrorResponse it hands the boundary (only status,
 *  statusText and data survive; the headers travel separately, which is what
 *  `boundary.headers` re-emits), so this rarely fires. It is still the
 *  unambiguous signal, and checking it costs nothing. */
const REAUTHORIZE_HEADER = "X-Shopify-API-Request-Failure-Reauthorize-Url";

/** The one status that means "App Bridge has to take over from here".
 *  `renderAppBridge` throws a 200 whose body is an App Bridge bootstrap
 *  script, which is why an unhandled one renders as a bare "200" heading in
 *  React Router's built-in error UI.
 *
 *  401, 403 and 410 were once in this set and must not come back. Shopify's
 *  own 401s carry the reauthorize URL in a HEADER (checked separately below)
 *  and its 410 is the bot rejection, so neither gains anything from the
 *  friendly panel. Meanwhile the app throws its own 403s under /app: the
 *  inventory-sync permission gates in app/routes/app.settings.tsx and the
 *  session-binding check in app/routes/app.square-auth-complete.tsx. Treating
 *  those as "you are outside the admin" would replace a security refusal and a
 *  gate that names the merchant's next step with a panel that mentions
 *  neither, hiding the real failure instead of reporting it. */
const EMBEDDED_AUTH_STATUS = 200;

/** A store handle is the subdomain of a *.myshopify.com domain: lowercase
 *  letters, digits and hyphens. Anything else is REFUSED rather than
 *  sanitized, because the result goes straight into a URL we send a
 *  merchant's browser to. Refusing means the caller falls back to a page that
 *  tells the merchant what to do, which is always better than guessing a shop
 *  domain. */
const STORE_HANDLE = /^[a-z0-9][a-z0-9-]*$/;

/** The `shop` param is a full *.myshopify.com domain, and the suffix is
 *  REQUIRED rather than optional. Accepting a bare token let a crafted
 *  `?shop=someone-elses-store` bounce a merchant to
 *  https://admin.shopify.com/store/someone-elses-store/apps/quadru. That is
 *  not an open redirect, the host is always admin.shopify.com, but landing a
 *  merchant on a store that is not theirs is still an attacker-supplied
 *  destination, and the suffix is what proves the value came from Shopify. */
const SHOP_DOMAIN = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/i;

/** Longest error body still worth showing a merchant as a sentence. Anything
 *  longer is a dump of something, not a message written for a person. */
const MAX_MESSAGE_LENGTH = 300;

/** Paths served inside the admin's app iframe. `/auth` is included because the
 *  OAuth routes authenticate the same way and fail the same way. */
export function isEmbeddedPath(pathname: string): boolean {
  return (
    pathname === "/app" ||
    pathname.startsWith("/app/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/")
  );
}

/** The reauthorize URL, when the thrown value still carries its headers. */
export function reauthorizeUrlFromError(error: unknown): string | null {
  const headers = (error as { headers?: Headers } | null | undefined)?.headers;
  if (!headers || typeof headers.get !== "function") return null;

  return headers.get(REAUTHORIZE_HEADER);
}

/** True when the boundary is looking at "this app must be opened inside the
 *  Shopify admin" rather than a genuine application fault.
 *
 *  The bootstrap body, not the status alone, is what says so. A status is a
 *  number any route can throw, and routes under /app do throw the same ones
 *  for reasons of their own; the App Bridge bootstrap Shopify puts in the body
 *  is only ever written by `renderAppBridge`. Requiring it means an app
 *  failure keeps its own error page and its own message.
 *
 *  The reauthorize header stays a signal in its own right and comes first: a
 *  raw Response can reach the boundary with its headers intact, and it says
 *  the same thing without a body. */
export function isEmbeddedAuthError(
  error: unknown,
  pathname: string,
): boolean {
  if (reauthorizeUrlFromError(error)) return true;
  if (!isEmbeddedPath(pathname)) return false;
  if (!isRouteErrorResponse(error)) return false;
  if (error.status !== EMBEDDED_AUTH_STATUS) return false;

  return appBridgeBootstrapHtml(error) !== null;
}

/** The merchant-facing sentence an app-thrown Response carries, when it has
 *  one. Routes refuse actions with `new Response("<sentence>", { status })`,
 *  the inventory-sync permission gate and the OAuth session-binding check
 *  among them, and a boundary that swallowed the body would leave the merchant
 *  staring at a status code instead of the reason.
 *
 *  Only a plain sentence qualifies. Bodies carrying markup or JSON (Shopify's
 *  App Bridge bootstrap, the serialized GraphQL errors
 *  `boundary.error` rethrows) are refused, and the caller renders what is left
 *  as TEXT, never as HTML. */
export function errorMessageText(error: unknown): string | null {
  if (!isRouteErrorResponse(error)) return null;
  if (typeof error.data !== "string") return null;

  const message = error.data.trim();
  if (!message || message.length > MAX_MESSAGE_LENGTH) return null;

  return /[<>{}]/.test(message) ? null : message;
}

function normalizeStoreHandle(candidate: string): string | null {
  const handle = candidate.trim().toLowerCase();

  return STORE_HANDLE.test(handle) ? handle : null;
}

/** `demo.myshopify.com` -> `demo`. The suffix is required: see SHOP_DOMAIN. */
export function storeHandleFromShop(shop: string): string | null {
  const match = SHOP_DOMAIN.exec(shop.trim());

  return match ? normalizeStoreHandle(match[1]) : null;
}

/** The admin's `host` param is base64 of either `admin.shopify.com/store/<handle>`
 *  (the current form) or `<handle>.myshopify.com/admin` (the legacy one). */
export function storeHandleFromHost(host: string): string | null {
  let decoded: string;
  try {
    // Base64url is accepted too: the admin has used both alphabets, and atob
    // only understands the standard one.
    decoded = atob(host.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }

  const admin = /^admin\.shopify\.com\/store\/([^/?#]+)/i.exec(decoded);
  if (admin) return normalizeStoreHandle(admin[1]);

  const legacy = /^([^./?#]+)\.myshopify\.com(?:\/|$)/i.exec(decoded);
  if (legacy) return normalizeStoreHandle(legacy[1]);

  return null;
}

/** Store handle derivable from the current document's query string, or null.
 *  Null is a normal outcome: a merchant who pasted an app URL into a fresh tab
 *  has neither param, and there is nothing to derive one from. */
export function storeHandleFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);

  const shop = params.get("shop");
  if (shop) {
    const handle = storeHandleFromShop(shop);
    if (handle) return handle;
  }

  const host = params.get("host");
  if (host) return storeHandleFromHost(host);

  return null;
}

/** Quadru's home inside a merchant's admin. The path segment is the app
 *  HANDLE, never the API key: /apps/<apiKey> 404s to a blank page, which was
 *  the bug fixed in PR #20 for the billing returnUrl. */
export function embeddedAdminAppUrl(
  storeHandle: string,
  appHandle: string = DEFAULT_APP_HANDLE,
): string {
  return (
    `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}` +
    `/apps/${encodeURIComponent(appHandle || DEFAULT_APP_HANDLE)}`
  );
}

/** App Bridge Next. Kept here so app/root.tsx and the boundary agree on the
 *  exact URL App Bridge itself matches when it scans the document for its
 *  configuration attributes. */
export const APP_BRIDGE_SRC =
  "https://cdn.shopify.com/shopifycloud/app-bridge.js";

/** Polaris web components. */
export const POLARIS_SRC = "https://cdn.shopify.com/shopifycloud/polaris.js";

/** What `renderAppBridge` emits, verbatim, before anything else in the body:
 *  `<script data-api-key="${config.apiKey}" src="${appBridgeUrl()}"></script>`.
 *  Matching that SHAPE is the point. "Mentions the CDN URL somewhere" was the
 *  earlier test and it was too weak to gate an injection on, because error
 *  bodies in this app are not all first-party: several throw sites propagate
 *  provider text verbatim (app/.server/shopify/import-from-square.ts joins
 *  Shopify GraphQL userErrors messages, for one), and a body that merely
 *  quotes the URL is not Shopify's bootstrap. */
const APP_BRIDGE_BOOTSTRAP_PREFIX = "<script data-api-key=";

/** Shopify's `renderAppBridge` throws a 200 whose body is an App Bridge
 *  bootstrap script, and that script is what performs the reauthorization
 *  redirect from inside the admin iframe. `boundary.error` renders it, so the
 *  root boundary has to as well, or a session refresh that reaches root stops
 *  working. Only Shopify's snippet is ever returned: a body that does not
 *  START with the bootstrap tag and reference the App Bridge CDN URL is
 *  refused rather than injected. */
export function appBridgeBootstrapHtml(error: unknown): string | null {
  if (!isRouteErrorResponse(error)) return null;
  if (typeof error.data !== "string") return null;

  // renderAppBridge indents its template literal, so the body arrives with
  // leading whitespace. Trim before matching the prefix, and return the
  // trimmed form so the caller injects exactly what was matched.
  const body = error.data.trim();
  if (!body.startsWith(APP_BRIDGE_BOOTSTRAP_PREFIX)) return null;

  return body.includes(APP_BRIDGE_SRC) ? body : null;
}

/** True when Shopify's bootstrap already navigates the browser somewhere.
 *  `renderAppBridge` appends `<script>window.open(<destination>, "_top")</script>`
 *  whenever it was handed a redirectTo, which is how the exitIframe and
 *  reauthorize continuations carry the exact URL the interrupted flow has to
 *  resume at. Our own redirect only ever knows the app home, so when both are
 *  in the document the winner is undefined and the merchant can land on the
 *  dashboard with the OAuth hop unfinished. Shopify's wins; ours stands down. */
export function bootstrapRedirects(bootstrap: string | null): boolean {
  return bootstrap !== null && bootstrap.includes("window.open(");
}

// ---------------------------------------------------------------------------
// Self-repair for an iframe stranded without its embedded params
// ---------------------------------------------------------------------------
//
// The admin occasionally mounts the app iframe without the shop/host query
// params it normally supplies (observed on direct admin-URL entry). Shopify's
// own recovery cannot run then: the library's bounce page needs `host` to
// configure App Bridge, and in the production client bundle the route-level
// `boundary.error` misses its own ErrorResponse check (it string-matches
// `error.constructor.name`, which minification renames), so the error lands on
// the ROOT boundary client-side, where an injected <script> cannot execute
// anyway. The repair: every successfully parameterized embedded document banks
// its shop/host pair in sessionStorage, and the root boundary reloads a
// stranded iframe as a DOCUMENT request with that pair restored, which puts the
// server-rendered recovery (which works) back in charge. sessionStorage is
// scoped to the tab and, under storage partitioning, to the admin.shopify.com
// top-level site, so the pair never leaks across tabs or into a standalone
// visit of the app domain.

const EMBEDDED_PARAMS_KEY = "quadru:embedded-params";

/** Marks the last self-repair attempt, so a repair that does not stick can
 *  never become a reload loop. */
const SELF_REPAIR_KEY = "quadru:embedded-self-repair";

/** One attempt per pathname per this window: long enough that a failed repair
 *  settles on the rendered panel, short enough that the next genuine strand
 *  gets its automatic recovery back. */
const SELF_REPAIR_WINDOW_MS = 30_000;

/** How long the boundary waits before repairing. When Shopify's own bootstrap
 *  CAN recover (server-rendered document, host present), it navigates within
 *  this window and unmounts the boundary first; the repair only fires on a
 *  page that is genuinely stuck. */
export const SELF_REPAIR_DELAY_MS = 1_500;

export interface EmbeddedParams {
  shop: string;
  host: string;
}

/** Minimal Storage surface, injectable so tests need no browser. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  // Both the global lookup and the property access can throw (sandboxed
  // iframes, storage-blocking modes), and this code runs on the server too.
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The shop/host pair of a query string, validated the same way the escape
 *  hatch validates them; null unless BOTH are present and well-formed. */
export function embeddedParamsFromSearch(
  search: string,
): EmbeddedParams | null {
  const params = new URLSearchParams(search);
  const shop = (params.get("shop") ?? "").trim().toLowerCase();
  const host = params.get("host") ?? "";
  if (!storeHandleFromShop(shop) || !storeHandleFromHost(host)) return null;

  return { shop, host };
}

export function rememberEmbeddedParams(
  search: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  const params = embeddedParamsFromSearch(search);
  if (!params || !storage) return;
  try {
    storage.setItem(EMBEDDED_PARAMS_KEY, JSON.stringify(params));
  } catch {
    // Quota or refusal: recovery just stays unavailable.
  }
}

export function recallEmbeddedParams(
  storage: StorageLike | null = defaultStorage(),
): EmbeddedParams | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(EMBEDDED_PARAMS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { shop?: unknown; host?: unknown };
    if (typeof parsed.shop !== "string" || typeof parsed.host !== "string") {
      return null;
    }
    // Re-validated on the way out: any same-origin code can write this slot,
    // and the values go straight into a URL this document navigates to.
    return embeddedParamsFromSearch(
      new URLSearchParams({ shop: parsed.shop, host: parsed.host }).toString(),
    );
  } catch {
    return null;
  }
}

/** The current document URL re-armed for a repair reload. A URL already
 *  carrying a valid pair is returned unchanged (the reload's purpose is to
 *  re-run the request as a document load); one without gets the banked pair,
 *  or null when there is none to give. */
export function selfRepairUrl(
  href: string,
  stored: EmbeddedParams | null,
): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!embeddedParamsFromSearch(url.search)) {
    if (!stored) return null;
    url.searchParams.set("embedded", "1");
    url.searchParams.set("shop", stored.shop);
    url.searchParams.set("host", stored.host);
  }

  return url.toString();
}

export function recentSelfRepair(
  pathname: string,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(SELF_REPAIR_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { pathname?: unknown; at?: unknown };

    return (
      parsed.pathname === pathname &&
      typeof parsed.at === "number" &&
      now - parsed.at < SELF_REPAIR_WINDOW_MS
    );
  } catch {
    return false;
  }
}

export function markSelfRepair(
  pathname: string,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SELF_REPAIR_KEY, JSON.stringify({ pathname, at: now }));
  } catch {
    // Nothing to do: the attempt simply goes unrecorded.
  }
}

/** Inline script that lifts a stranded top-level document into the admin.
 *
 *  Only the TOP window redirects. Inside the admin's app iframe the redirect
 *  would be pointless (admin.shopify.com refuses to be framed) and dangerous:
 *  the admin would load Quadru, Quadru would throw the same auth error, and
 *  the merchant would bounce between the two forever. The iframe therefore
 *  falls through to the rendered message instead, which never loops.
 *
 *  `adminUrl` is built from a handle validated against STORE_HANDLE and an
 *  encodeURIComponent'd app handle, so it cannot contain the `</script>` that
 *  would break out of this tag. JSON.stringify covers the quoting. */
export function topWindowAdminRedirectScript(adminUrl: string): string {
  return `if(window.top===window.self){window.location.replace(${JSON.stringify(
    adminUrl,
  )});}`;
}
