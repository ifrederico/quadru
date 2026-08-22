import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";

import {
  cachedShopifyBillingAccess,
  checkShopifyBillingAccess,
  shopifyAppPricingConfig,
} from "./app-pricing";

/**
 * The billing gate for Quadru's NON-HTML endpoints: /api/sidekick and
 * /api/export-to-square.
 *
 * The embedded document routes go through `authenticate.admin`, which throws a
 * top-level redirect to Shopify's plan page when a shop has no contract. That
 * is right for a page and wrong for an API: the SDK turns a session-token data
 * request into a bodyless 401 carrying a reauthorize header, thrown from inside
 * the authenticator, so it never reaches the route's `cors()` wrapper. Sidekick
 * and the admin action extension see an uncorsed redirect where JSON was
 * promised, which is why the extension reports "Could not reach Quadru" for
 * what is actually a billing state.
 *
 * The second problem is time. The full check costs an Admin GraphQL round trip
 * (unbounded) plus a Partner API call allowed five seconds, against Sidekick's
 * whole-request budget of 650 ms (app/.server/sidekick-read-model.ts). No
 * branch of that endpoint may wait on Shopify, and the billing gate was one.
 *
 * So this module gives the API surface two bounded decisions that report three
 * honest states: "allowed" and "denied" are proven answers, "unverified" means
 * the gate could not reach proof in time (cache miss, timeout, Partner API
 * failure, misconfiguration). Turning pricing off still allows local
 * development.
 *
 * Policy lives with the callers, and the app's policy is to favor the
 * merchant: both API routes serve an "unverified" shop and only refuse a
 * confirmed "denied" contract, so a Shopify outage never blocks a paying
 * merchant. The distinct state exists for telemetry and cache warming, not to
 * withhold service.
 */
export type ApiBillingDecision = "allowed" | "denied" | "unverified";

/** Ceiling for the whole billing lookup on the export endpoint. Deliberately
 *  below the 5,000 ms the Partner API call is allowed on its own, because the
 *  merchant is waiting on an admin action here, and well above a cache hit,
 *  which costs nothing. A timeout resolves to "unverified"; the check keeps
 *  running so a successful late answer can warm the cache for the next call. */
const API_BILLING_CHECK_TIMEOUT_MS = 3_000;

type EnabledPricingConfig = NonNullable<
  ReturnType<typeof shopifyAppPricingConfig>
>;

type PricingConfigState =
  | { enabled: false; config: null }
  | { enabled: true; config: EnabledPricingConfig | null };

/** Distinguish an intentionally disabled gate from a gate that is enabled but
 *  unusable. shopifyAppPricingConfig returns null for the former and throws for
 *  the latter; collapsing both to null was the fail-open configuration hole. */
function pricingConfigState(
  shop: string,
  env?: NodeJS.ProcessEnv,
): PricingConfigState {
  try {
    const config = shopifyAppPricingConfig(shop, env);
    return config
      ? { enabled: true, config }
      : { enabled: false, config: null };
  } catch (error) {
    console.error(
      `Shopify App Pricing is misconfigured; denying API access for ${shop}`,
      error,
    );
    return { enabled: true, config: null };
  }
}

/**
 * The zero-latency decision, for endpoints that cannot afford any I/O at all.
 *
 * Reads only the in-process cache. When pricing is enabled, a miss is an
 * unverified entitlement and is denied. This preserves Sidekick's zero-I/O
 * deadline without treating process restarts or expired cache entries as proof
 * of payment.
 */
export function cachedApiBillingDecision(
  shop: string,
  env?: NodeJS.ProcessEnv,
): ApiBillingDecision {
  const pricing = pricingConfigState(shop, env);
  if (!pricing.enabled) return "allowed";
  if (!pricing.config) return "unverified";

  const cached = cachedShopifyBillingAccess(shop);
  if (!cached) return "unverified";
  return cached.hasAccess ? "allowed" : "denied";
}

/**
 * The bounded decision, for endpoints where a few hundred milliseconds is
 * acceptable and a wrong answer is not: the admin action extension writes to
 * the merchant's Square catalog, so it is worth one real lookup.
 *
 * A cache hit answers immediately. Otherwise the live check runs under
 * API_BILLING_CHECK_TIMEOUT_MS. A timeout, network failure, Partner API error,
 * or enabled-but-misconfigured gate returns "unverified" because none proves
 * entitlement and none proves the shop is unpaid.
 */
export async function apiBillingDecision({
  shop,
  adminGraphql,
  fetchImpl,
  timeoutMs = API_BILLING_CHECK_TIMEOUT_MS,
}: {
  shop: string;
  adminGraphql: AdminGraphqlClient;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ApiBillingDecision> {
  const pricing = pricingConfigState(shop);
  if (!pricing.enabled) return "allowed";
  if (!pricing.config) return "unverified";
  const config = pricing.config;

  const cached = cachedShopifyBillingAccess(shop);
  if (cached) return cached.hasAccess ? "allowed" : "denied";

  // The rejection handler is attached to the check itself rather than to the
  // race: the loser of a race is not cancelled, and an unhandled rejection
  // arriving after the timeout would take the process down.
  const check = checkShopifyBillingAccess({
    shop,
    adminGraphql,
    config,
    ...(fetchImpl ? { fetchImpl } : {}),
  }).catch((error) => {
    console.error(
      `Shopify billing check failed for ${shop}; denying API access`,
      error,
    );
    return null;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        JSON.stringify({
          event: "api_billing_check_timeout",
          shop,
          timeout_ms: timeoutMs,
        }),
      );
      resolve(null);
    }, timeoutMs);
  });

  try {
    const access = await Promise.race([check, deadline]);
    if (!access) return "unverified";
    return access.hasAccess ? "allowed" : "denied";
  } finally {
    if (timer) clearTimeout(timer);
  }
}
