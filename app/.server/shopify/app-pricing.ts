import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";

import { describeThrownSync } from "../error-detail";
import { createLogSink } from "../log-sink";

export const SHOPIFY_PARTNER_API_VERSION = "2026-07";
const SHOPIFY_APP_PRICING_TIMEOUT_MS = 5_000;
export const SHOPIFY_APP_PRICING_CACHE_TTL_MS = 60_000;
const SHOPIFY_APP_PRICING_CACHE_MAX_SHOPS = 1_000;

/**
 * How long a CONFIRMED positive may still be served after its 60s TTL when the
 * Partner API cannot be reached at all.
 *
 * Shopify rate-limits the Partner API at four requests per second per API
 * client and documents that its GraphQL endpoint can answer 200 for conditions
 * that would normally be 4xx, so a throttle or a transport blip is an expected
 * event rather than an exotic one. Without a grace window every such blip is a
 * full outage for every paying merchant simultaneously: the gate runs on the
 * interactive path of every admin request, and a throw there becomes the root
 * error boundary.
 *
 * Thirty minutes is deliberately short. It is long enough to ride out a
 * throttle, a deploy on Shopify's side, or a network partition, and short
 * enough that a merchant who genuinely cancelled cannot keep the paid product
 * for a meaningful part of a billing period on the strength of a cached answer.
 * A DEFINITIVE "no subscription" is never softened by this window — it evicts
 * the cache immediately (see checkShopifyBillingAccess).
 */
export const SHOPIFY_APP_PRICING_STALE_GRACE_MS = 30 * 60_000;

/**
 * How long the app id and a shop id may be reused without re-asking the Admin
 * API. Both are immutable — an app's gid never changes and a shop's gid never
 * changes — so the only reason to bound them at all is to keep a long-running
 * process from pinning memory for shops that left. Uninstall evicts the shop
 * entry outright (forgetShopifyAppPricingShop), so this TTL is a backstop, not
 * the correctness mechanism.
 */
const SHOPIFY_APP_PRICING_ID_CACHE_TTL_MS = 24 * 60 * 60_000;

/** Backoff before the single retry, when the Partner API does not name one of
 *  its own via Retry-After. Short on purpose: this runs inside a merchant's
 *  request, behind a 5s per-attempt timeout. */
const SHOPIFY_APP_PRICING_RETRY_DELAY_MS = 400;

/** Ceiling on an honoured Retry-After. Shopify may name a delay far longer than
 *  a merchant will wait for a page; past this we would rather fail and let the
 *  stale-grace window answer. */
const SHOPIFY_APP_PRICING_MAX_RETRY_DELAY_MS = 2_000;

/**
 * The plan handles that entitle a shop to the paid product.
 *
 * The previous check granted access on the mere existence of an
 * activeSubscription and never read the handle it had already asked for, so any
 * plan in the Partner Dashboard — including one mis-scoped or published by
 * accident — silently unlocked everything. Shopify exposes
 * SubscriptionItem.handle for exactly this decision and appends `plan_handle`
 * to the post-approval redirect for the same reason.
 *
 * These are Quadru's real plans, verified against the Partner Dashboard on
 * 2026-07-27: the public $14 plan (`quadru-monthly`, which replaced the
 * confusingly-named `free` handle that same day — handles are immutable, so
 * the rename was a create-migrate-delete) and Shopify's built-in private
 * test plan (`shopify-test`), which the in-house stores subscribe to. The
 * interim `quadru-founding` plan was deleted on 2026-07-26. Adding a future
 * plan is a one-line change here, which is the point of naming the set
 * rather than inlining the comparison.
 */
export const SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES: readonly string[] = [
  "quadru-monthly",
  "shopify-test",
];

const ENTITLED_PLAN_HANDLES = new Set(
  SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES.map((handle) =>
    handle.toLowerCase(),
  ),
);

const APP_PRICING_ACCESS_CONTEXT_QUERY = `#graphql
  query AppPricingAccessContext {
    shop {
      id
    }
    currentAppInstallation {
      app {
        id
      }
    }
  }
`;

// This document is sent to the Partner API, not the Admin API. Its first
// line deliberately avoids Shopify's #graphql Admin-codegen marker while
// remaining a valid GraphQL comment on the wire.
const ACTIVE_SUBSCRIPTION_QUERY = `# Shopify Partner API document
  query ActiveSubscription($appId: ID!, $shopId: ID!) {
    activeSubscription(appId: $appId, shopId: $shopId) {
      trialEndsAt
      items {
        handle
      }
    }
  }
`;

interface GraphqlErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

interface AccessContextBody {
  data?: {
    shop?: { id?: string };
    currentAppInstallation?: {
      app?: { id?: string };
    };
  };
  errors?: GraphqlErrorEntry[];
}

interface ActiveSubscriptionBody {
  data?: {
    activeSubscription?: {
      trialEndsAt?: string | null;
      items?: Array<{ handle?: string | null }>;
    } | null;
  };
  errors?: GraphqlErrorEntry[];
}

export interface ShopifyAppPricingConfig {
  organizationId: string;
  accessToken: string;
}

type ShopifyBillingAccessSource = "shopify-app-pricing" | null;

export interface ShopifyBillingAccess {
  hasAccess: boolean;
  source: ShopifyBillingAccessSource;
  /** The matched entitling handle on a grant; the first handle Shopify returned
   *  on an unrecognised-plan deny; null when there is no subscription at all.
   *  Callers can gate per-plan features on this without a second query. */
  planHandle: string | null;
  /** Shopify's confirmed trial end for this active contract. Null means the
   *  contract has no trial or its trial metadata is unavailable. */
  trialEndsAt: string | null;
  /** True only when the answer came from the stale-grace window below, i.e. the
   *  Partner API could not be reached and a previously CONFIRMED positive was
   *  served instead. */
  stale: boolean;
}

interface CachedAccess {
  /** Until when the entry is served without asking Shopify at all. */
  freshUntil: number;
  /** Until when the entry may still answer if Shopify cannot be reached. */
  staleUntil: number;
  access: ShopifyBillingAccess;
}

interface CachedId {
  value: string;
  expiresAt: number;
}

const activeAccessCache = new Map<string, CachedAccess>();
// Definitive denies, cached separately and briefly, and consulted ONLY by the
// API surface's zero-I/O read (cachedShopifyBillingAccess). The enforcing
// document gate never reads this map, so a fresh subscriber's post-approval
// redirect still re-checks the network immediately. Without a negative memory
// the API gate's deny branch was unreachable — only positives were ever
// cached, so an unpaid shop kept full API access no matter how many document
// routes had just confirmed it has no contract.
const deniedAccessCache = new Map<
  string,
  { expiresAt: number; access: ShopifyBillingAccess }
>();
const accessChecksInFlight = new Map<string, Promise<ShopifyBillingAccess>>();
/** Process-wide: the app id is the same for every shop this process serves. */
let cachedAppId: CachedId | null = null;
const shopIdCache = new Map<string, CachedId>();

/** Structured, greppable, and on stderr for the warn level — these lines are
 *  the only runtime evidence that the billing gate degraded, so they must be
 *  machine-readable in the journal (docs/monitoring.md), not prose. The shared
 *  sink stamps `type` and seeds `level`; the explicit level below overrides the
 *  seed and is what routes a warn to stderr. */
const billingSink = createLogSink("app-pricing", {
  stderrForWarnAndAbove: true,
});

function logBilling(
  level: "info" | "warn",
  record: Record<string, unknown>,
): void {
  billingSink({ level, ...record });
}

/**
 * A Partner API condition that is worth trying again inside this request:
 * HTTP 429, HTTP 5xx, or a GraphQL THROTTLED error (which Shopify delivers on a
 * 200). Everything else is either a definitive answer or a bug, and retrying it
 * only spends the merchant's latency budget.
 */
class TransientPartnerError extends Error {
  readonly retryAfterMs: number | null;

  constructor(message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "TransientPartnerError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After is either delta-seconds or an HTTP date; both are accepted, and
 *  anything unparseable means "we choose the delay". */
function parseRetryAfterMs(
  header: string | null,
  now: () => number,
): number | null {
  if (!header) return null;
  const value = header.trim();
  if (!value) return null;

  if (/^\d+$/.test(value)) {
    return Math.max(0, Number(value) * 1_000);
  }

  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now());
}

function isThrottled(errors: GraphqlErrorEntry[]): boolean {
  return errors.some(
    (error) =>
      error.extensions?.code?.toUpperCase() === "THROTTLED" ||
      /throttl/i.test(error.message ?? ""),
  );
}

function graphqlErrorSummary(errors: GraphqlErrorEntry[] | undefined): string {
  if (!errors?.length) return "unknown GraphQL error";
  return errors
    .map((error) => error.message?.trim() || "unknown GraphQL error")
    .join("; ");
}

async function parseJsonResponse<T>(
  response: Response,
  provider: string,
): Promise<T> {
  let body: T;
  try {
    body = (await response.json()) as T;
  } catch {
    throw new Error(`${provider} returned a non-JSON response`);
  }

  if (!response.ok) {
    throw new Error(`${provider} returned HTTP ${response.status}`);
  }

  return body;
}

/** The Partner credentials, and the names of whichever are missing. Boot
 *  validation, the per-request resolver and the readiness report all read the
 *  same function, so they cannot disagree about what "configured" means. */
function partnerCredentials(env: NodeJS.ProcessEnv): {
  config: ShopifyAppPricingConfig | null;
  missing: string[];
} {
  const organizationId = env.SHOPIFY_PARTNER_ORGANIZATION_ID?.trim();
  const accessToken = env.SHOPIFY_PARTNER_ACCESS_TOKEN?.trim();
  const missing = [
    !organizationId ? "SHOPIFY_PARTNER_ORGANIZATION_ID" : null,
    !accessToken ? "SHOPIFY_PARTNER_ACCESS_TOKEN" : null,
  ].filter((name): name is string => Boolean(name));

  if (!organizationId || !accessToken) return { config: null, missing };
  return { config: { organizationId, accessToken }, missing };
}

function appPricingTestShops(env: NodeJS.ProcessEnv): string[] {
  return (env.SHOPIFY_APP_PRICING_TEST_SHOPS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function shopifyAppPricingConfig(
  shop: string,
  env: NodeJS.ProcessEnv = process.env,
): ShopifyAppPricingConfig | null {
  const enabledForShop =
    env.SHOPIFY_APP_PRICING_ENABLED === "true" ||
    appPricingTestShops(env).includes(shop.trim().toLowerCase());
  if (!enabledForShop) return null;

  const { config, missing } = partnerCredentials(env);
  if (!config) {
    throw new Error(
      `SHOPIFY_APP_PRICING_ENABLED=true requires ${missing.join(" and ")}`,
    );
  }

  return config;
}

/**
 * The one-per-process deployment check for billing, run from shopify.server.ts
 * next to the scope and session-key checks.
 *
 * In production a missing or misspelled switch used to be a console.warn, which
 * meant the app served every shop the paid product for free and said so once,
 * in a journal line nothing reads. That is a revenue and App Store compliance
 * hole, not a warning-grade condition: a valid production deploy always sets
 * the switch, so refusing to start is both correct and immediately visible —
 * the deploy's own /readyz gate never goes green.
 *
 * Outside production nothing is asserted: local development runs with the gate
 * off by design, and the per-shop SHOPIFY_APP_PRICING_TEST_SHOPS path keeps
 * working untouched.
 */
export function assertShopifyAppPricingBootConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.NODE_ENV !== "production") return;

  if (env.SHOPIFY_APP_PRICING_ENABLED !== "true") {
    throw new Error(
      "SHOPIFY_APP_PRICING_ENABLED must be exactly \"true\" in production " +
        `(got ${JSON.stringify(env.SHOPIFY_APP_PRICING_ENABLED ?? null)}): ` +
        "refusing to boot with the billing gate disabled, which would serve " +
        "every shop the paid product for free.",
    );
  }

  const { config, missing } = partnerCredentials(env);
  if (!config) {
    throw new Error(
      `SHOPIFY_APP_PRICING_ENABLED=true requires ${missing.join(" and ")}: ` +
        "refusing to boot with a billing gate that would throw on every " +
        "authenticated request.",
    );
  }
}

export interface ShopifyAppPricingReadiness {
  appPricingEnabled: boolean;
  partnerCredentials: "present" | "missing";
  testShops: number;
}

/**
 * The billing block of the readiness report. REPORTED ONLY — it never
 * contributes to `failed`, because the cutover runbook documents setting the
 * switch to false as a short diagnostic step and a probe that 503s would take
 * the app out of rotation during exactly that diagnosis. What this buys is that
 * a dead gate is visible to a monitor and to the deploy's own verify step
 * instead of only to a boot log line that scrolls past once.
 */
export function shopifyAppPricingReadiness(
  env: NodeJS.ProcessEnv = process.env,
): ShopifyAppPricingReadiness {
  return {
    appPricingEnabled: env.SHOPIFY_APP_PRICING_ENABLED === "true",
    partnerCredentials: partnerCredentials(env).config ? "present" : "missing",
    testShops: appPricingTestShops(env).length,
  };
}

export function shopifyAppPricingPlansUrl(
  shop: string,
  appHandle: string,
): string {
  const match = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/i.exec(shop.trim());
  if (!match) {
    throw new Error(`Invalid Shopify shop domain: ${shop}`);
  }

  const normalizedAppHandle = appHandle.trim();
  if (!normalizedAppHandle) {
    throw new Error("SHOPIFY_APP_HANDLE must not be empty");
  }

  return (
    `https://admin.shopify.com/store/${encodeURIComponent(match[1])}` +
    `/charges/${encodeURIComponent(normalizedAppHandle)}/pricing_plans`
  );
}

/**
 * The app id and this shop's id, from cache when we already have them.
 *
 * Both values are constants — Shopify never renumbers an installed app or a
 * shop — yet this query used to run on every cache miss, i.e. at least once per
 * shop per minute and on EVERY request for any shop without a subscription
 * (negatives are deliberately not cached). It also ran with no deadline at all,
 * so a slow Admin API stalled the merchant's request without bound while the
 * Partner call two lines later was held to five seconds.
 */
async function loadAccessContext(
  shop: string,
  adminGraphql: AdminGraphqlClient,
  now: () => number,
): Promise<{ appId: string; shopId: string }> {
  const at = now();
  const cachedShopId = shopIdCache.get(shop);
  if (
    cachedAppId &&
    cachedAppId.expiresAt > at &&
    cachedShopId &&
    cachedShopId.expiresAt > at
  ) {
    return { appId: cachedAppId.value, shopId: cachedShopId.value };
  }

  const response = await adminGraphql(APP_PRICING_ACCESS_CONTEXT_QUERY, {
    signal: AbortSignal.timeout(SHOPIFY_APP_PRICING_TIMEOUT_MS),
  });
  const body = await parseJsonResponse<AccessContextBody>(
    response,
    "Shopify Admin API",
  );

  if (body.errors?.length) {
    throw new Error(
      `Shopify Admin API billing query failed: ${graphqlErrorSummary(body.errors)}`,
    );
  }

  const appId = body.data?.currentAppInstallation?.app?.id;
  const shopId = body.data?.shop?.id;
  if (
    !appId?.startsWith("gid://shopify/App/") ||
    !shopId?.startsWith("gid://shopify/Shop/")
  ) {
    throw new Error(
      "Shopify Admin API billing query returned an invalid access context",
    );
  }

  const expiresAt = at + SHOPIFY_APP_PRICING_ID_CACHE_TTL_MS;
  cachedAppId = { value: appId, expiresAt };
  shopIdCache.set(shop, { value: shopId, expiresAt });
  if (shopIdCache.size > SHOPIFY_APP_PRICING_CACHE_MAX_SHOPS) {
    const oldestKey = shopIdCache.keys().next().value;
    if (oldestKey) shopIdCache.delete(oldestKey);
  }

  return { appId, shopId };
}

/** One Partner API attempt. Classifies the outcome; never retries. */
async function requestActiveSubscription({
  appId,
  shopId,
  config,
  fetchImpl,
  now,
}: {
  appId: string;
  shopId: string;
  config: ShopifyAppPricingConfig;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<ActiveSubscriptionBody> {
  const endpoint =
    `https://partners.shopify.com/${encodeURIComponent(config.organizationId)}` +
    `/api/${SHOPIFY_PARTNER_API_VERSION}/graphql.json`;

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": config.accessToken,
    },
    body: JSON.stringify({
      query: ACTIVE_SUBSCRIPTION_QUERY,
      variables: { appId, shopId },
    }),
    signal: AbortSignal.timeout(SHOPIFY_APP_PRICING_TIMEOUT_MS),
  });

  // Classified BEFORE the body is read: a 429 or a 502 from an edge in front of
  // the API frequently carries HTML, and "non-JSON response" is a worse
  // diagnosis than the status code we already have.
  if (response.status === 429 || response.status >= 500) {
    throw new TransientPartnerError(
      `Shopify Partner API returned HTTP ${response.status}`,
      parseRetryAfterMs(response.headers.get("retry-after"), now),
    );
  }

  const body = await parseJsonResponse<ActiveSubscriptionBody>(
    response,
    "Shopify Partner API",
  );

  if (body.errors?.length) {
    const summary = graphqlErrorSummary(body.errors);
    // Shopify documents that the Partner API "can return a 200 OK response code
    // in cases that would typically produce 4xx errors", which is how a
    // throttle arrives here.
    if (isThrottled(body.errors)) {
      throw new TransientPartnerError(
        `Shopify Partner API throttled the billing query: ${summary}`,
      );
    }
    throw new Error(`Shopify Partner API billing query failed: ${summary}`);
  }

  if (
    !body.data ||
    !Object.prototype.hasOwnProperty.call(body.data, "activeSubscription")
  ) {
    throw new Error(
      "Shopify Partner API billing query returned an invalid response",
    );
  }

  return body;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

async function checkShopifyBillingAccessUncached({
  shop,
  adminGraphql,
  config,
  fetchImpl = fetch,
  now,
  sleep,
}: {
  shop: string;
  adminGraphql: AdminGraphqlClient;
  config: ShopifyAppPricingConfig;
  fetchImpl?: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}): Promise<ShopifyBillingAccess> {
  const { appId, shopId } = await loadAccessContext(shop, adminGraphql, now);

  // Exactly one retry. A throttle clears in well under a second and a single
  // extra attempt is what turns a 4-rps ceiling shared by every shop into a
  // non-event; more attempts would multiply the load that caused the throttle
  // and blow the merchant's patience with the page.
  let body: ActiveSubscriptionBody | null = null;
  for (let attempt = 0; body === null; attempt += 1) {
    try {
      body = await requestActiveSubscription({
        appId,
        shopId,
        config,
        fetchImpl,
        now,
      });
    } catch (error) {
      if (!(error instanceof TransientPartnerError) || attempt >= 1) throw error;
      const delayMs = Math.min(
        error.retryAfterMs ?? SHOPIFY_APP_PRICING_RETRY_DELAY_MS,
        SHOPIFY_APP_PRICING_MAX_RETRY_DELAY_MS,
      );
      logBilling("warn", {
        event: "partner-retry",
        shop,
        delayMs,
        error: error.message,
      });
      await sleep(delayMs);
    }
  }

  const subscription = body.data?.activeSubscription;
  if (!subscription) {
    return {
      hasAccess: false,
      source: null,
      planHandle: null,
      trialEndsAt: null,
      stale: false,
    };
  }

  const handles = (subscription.items ?? [])
    .map((item) => item.handle?.trim().toLowerCase())
    .filter((handle): handle is string => Boolean(handle));
  const matched = handles.find((handle) => ENTITLED_PLAN_HANDLES.has(handle));

  if (!matched) {
    // An unrecognised handle is a deny, not a grant. It means the Partner
    // Dashboard holds a plan this build does not know about — a new plan that
    // shipped without the one-line change above, or a mis-scoped one — and the
    // safe reading of "we do not know what this merchant bought" is not "give
    // them everything". Loud, because the fix is a deploy, not a merchant
    // action, and the merchant is being sent to the plan page in the meantime.
    logBilling("warn", {
      event: "unknown-plan-handle",
      shop,
      handles,
      entitled: SHOPIFY_APP_PRICING_ENTITLED_PLAN_HANDLES,
    });
    return {
      hasAccess: false,
      source: null,
      planHandle: handles[0] ?? null,
      trialEndsAt: null,
      stale: false,
    };
  }

  return {
    hasAccess: true,
    source: "shopify-app-pricing",
    planHandle: matched,
    trialEndsAt: subscription.trialEndsAt?.trim() || null,
    stale: false,
  };
}

export async function checkShopifyBillingAccess({
  shop,
  adminGraphql,
  config,
  fetchImpl = fetch,
  now = Date.now,
  sleep = realSleep,
}: {
  shop: string;
  adminGraphql: AdminGraphqlClient;
  config: ShopifyAppPricingConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ShopifyBillingAccess> {
  const cacheKey = shop.trim().toLowerCase();
  const cached = activeAccessCache.get(cacheKey);
  if (cached && cached.freshUntil > now()) {
    return cached.access;
  }
  // The expired entry is deliberately NOT deleted here. It is the only
  // last-known-good answer this process has, and the catch arm below is what it
  // exists for; deleting it first is what turned every Partner API blip into an
  // outage for a merchant who was verified as paid sixty-one seconds ago.

  // The in-flight promise stored here INCLUDES the cache update and the
  // stale-grace fallback below, so a caller that coalesces onto another
  // request's check travels the exact same answer path. Storing the raw
  // network promise instead had a hole: joiners received its rejection
  // directly while only the creator was served the stale positive — paying
  // merchants still saw intermittent errors during precisely the outage the
  // grace window exists to cover.
  const existingCheck = accessChecksInFlight.get(cacheKey);
  if (existingCheck) return existingCheck;

  const settled = (async (): Promise<ShopifyBillingAccess> => {
    const access = await checkShopifyBillingAccessUncached({
      shop: cacheKey,
      adminGraphql,
      config,
      fetchImpl,
      now,
      sleep,
    });
    // Cache only a confirmed App Pricing contract. An unpaid result must be
    // rechecked immediately after Shopify redirects a newly subscribed
    // merchant back to the app.
    if (access.source === "shopify-app-pricing") {
      const at = now();
      activeAccessCache.delete(cacheKey);
      deniedAccessCache.delete(cacheKey);
      activeAccessCache.set(cacheKey, {
        freshUntil: at + SHOPIFY_APP_PRICING_CACHE_TTL_MS,
        staleUntil: at + SHOPIFY_APP_PRICING_STALE_GRACE_MS,
        access,
      });
      if (activeAccessCache.size > SHOPIFY_APP_PRICING_CACHE_MAX_SHOPS) {
        const oldestKey = activeAccessCache.keys().next().value;
        if (oldestKey) activeAccessCache.delete(oldestKey);
      }
    } else {
      // A DEFINITIVE deny ends the grace window immediately: a merchant who
      // cancelled must not keep the product because a positive is still sitting
      // in the map. This is the line that keeps the stale window from weakening
      // the gate.
      activeAccessCache.delete(cacheKey);
      deniedAccessCache.set(cacheKey, {
        expiresAt: now() + SHOPIFY_APP_PRICING_CACHE_TTL_MS,
        access,
      });
      if (deniedAccessCache.size > SHOPIFY_APP_PRICING_CACHE_MAX_SHOPS) {
        const oldestKey = deniedAccessCache.keys().next().value;
        if (oldestKey) deniedAccessCache.delete(oldestKey);
      }
    }
    return access;
  })().catch((error: unknown) => {
    // Every throw path in the check is an UNKNOWN answer — a timeout, a
    // transport failure, a throttle that survived the retry, a malformed body —
    // and none of them is Shopify saying this merchant does not pay. Serving the
    // last confirmed positive is therefore the only reading that cannot be
    // wrong about billing; it can only be late.
    if (cached?.access.hasAccess && cached.staleUntil > now()) {
      logBilling("warn", {
        event: "stale-grace-served",
        shop: cacheKey,
        planHandle: cached.access.planHandle,
        staleForMs: Math.max(
          0,
          now() - (cached.freshUntil - SHOPIFY_APP_PRICING_CACHE_TTL_MS),
        ),
        graceEndsInMs: Math.max(0, cached.staleUntil - now()),
        error: describeThrownSync(error),
      });
      return { ...cached.access, stale: true };
    }
    throw error;
  });

  accessChecksInFlight.set(cacheKey, settled);
  try {
    return await settled;
  } finally {
    accessChecksInFlight.delete(cacheKey);
  }
}

/**
 * How long to wait between re-checks when a merchant arrives on the
 * post-approval redirect and the Partner API has not caught up yet.
 *
 * Shopify appends `plan_handle` to the welcome link after a charge is approved
 * and instructs apps to confirm the subscription by querying the Partner API
 * when handling that redirect. The subscription is not always readable the
 * instant the merchant lands, and without a grace step the very next thing a
 * merchant sees after paying is the plan page they just bought from — no
 * message, no retry, no way forward but a manual reload. Two extra attempts a
 * second apart are paid for only by the merchant who just subscribed, and only
 * on the one request that carries the parameter.
 */
const SHOPIFY_APP_PRICING_POST_APPROVAL_DELAYS_MS = [1_000, 1_000];

/**
 * The billing answer for one admin request, including the post-approval grace.
 *
 * Lives here rather than in shopify.server.ts because `plan_handle` is part of
 * the App Pricing protocol, not of authentication, and because this is the
 * layer that can be tested without constructing the whole Shopify app.
 */
export async function checkShopifyBillingAccessForRequest({
  request,
  shop,
  adminGraphql,
  config,
  fetchImpl = fetch,
  now = Date.now,
  sleep = realSleep,
}: {
  request: Request;
  shop: string;
  adminGraphql: AdminGraphqlClient;
  config: ShopifyAppPricingConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ShopifyBillingAccess> {
  const check = () =>
    checkShopifyBillingAccess({ shop, adminGraphql, config, fetchImpl, now, sleep });

  let access = await check();
  if (access.hasAccess) return access;

  // Only the post-approval redirect pays for the re-checks. Every other request
  // from an unpaid shop is answered as fast as it was before, which matters
  // because that is the case that actually happens repeatedly.
  let justApproved = false;
  try {
    justApproved = new URL(request.url).searchParams.has("plan_handle");
  } catch {
    justApproved = false;
  }
  if (!justApproved) return access;

  for (const delayMs of SHOPIFY_APP_PRICING_POST_APPROVAL_DELAYS_MS) {
    logBilling("info", {
      event: "post-approval-recheck",
      shop,
      delayMs,
    });
    await sleep(delayMs);
    access = await check();
    if (access.hasAccess) return access;
  }

  return access;
}

/** Drop everything cached for one shop. Called from teardown so an uninstall
 *  cannot leave a positive (or a shop gid) behind for a later reinstall to
 *  inherit. */
export function forgetShopifyAppPricingShop(shop: string): void {
  const cacheKey = shop.trim().toLowerCase();
  activeAccessCache.delete(cacheKey);
  deniedAccessCache.delete(cacheKey);
  accessChecksInFlight.delete(cacheKey);
  shopIdCache.delete(cacheKey);
}

/** The API surface's zero-I/O read: the last cached answer, or null for
 *  "not known here". A FRESH positive answers allowed; a cached definitive
 *  deny answers denied; a stale-but-in-grace positive is deliberately NOT
 *  served from here — grace exists to keep paying merchants working through
 *  a Partner API outage, and the API gate treats unknown as allowed anyway,
 *  so the honest answer for an expired entry is "unknown". Callers must
 *  treat null as unknown, never as unpaid; the embedded document routes
 *  remain the gate that actually enforces billing. */
export function cachedShopifyBillingAccess(
  shop: string,
  now: () => number = Date.now,
): ShopifyBillingAccess | null {
  const cacheKey = shop.trim().toLowerCase();
  const positive = activeAccessCache.get(cacheKey);
  if (positive && positive.freshUntil > now()) return positive.access;
  const denied = deniedAccessCache.get(cacheKey);
  if (denied && denied.expiresAt > now()) return denied.access;
  return null;
}

export function clearShopifyAppPricingCache(): void {
  activeAccessCache.clear();
  deniedAccessCache.clear();
  accessChecksInFlight.clear();
  shopIdCache.clear();
  cachedAppId = null;
}
