import type { AdminGraphqlClient } from "@shopify/shopify-app-react-router/server";

import { notifyConfirmedBillingAccess } from "../billing-ping";
import { describeThrownSync } from "../error-detail";
import {
  cachedShopifyBillingAccess,
  checkShopifyBillingAccess,
  shopifyAppPricingConfig,
  type ShopifyBillingAccess,
} from "./app-pricing";

export type BackgroundBillingDecision = "allowed" | "denied" | "unverified";

export interface BackgroundBillingDeps {
  env?: NodeJS.ProcessEnv;
  loadAdmin?: (shop: string) => Promise<{ admin: { graphql: AdminGraphqlClient } }>;
  fetchImpl?: typeof fetch;
  observe?: (shop: string, access: ShopifyBillingAccess) => Promise<void>;
}

/**
 * Resolve billing for work that no merchant is waiting on. Background reads
 * require a confirmed active contract. An outage returns "unverified", so the
 * caller can defer the work without blocking an interactive paying merchant.
 */
export async function backgroundBillingDecision(
  shop: string,
  deps: BackgroundBillingDeps = {},
): Promise<BackgroundBillingDecision> {
  try {
    const config = shopifyAppPricingConfig(shop, deps.env ?? process.env);
    if (!config) return "allowed";

    let access = cachedShopifyBillingAccess(shop);
    if (!access) {
      const loadAdmin =
        deps.loadAdmin ??
        (async (targetShop: string) => {
          const { unauthenticated } = await import("../../shopify.server");
          return unauthenticated.admin(targetShop);
        });
      const { admin } = await loadAdmin(shop);
      access = await checkShopifyBillingAccess({
        shop,
        adminGraphql: admin.graphql,
        config,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }

    const observe = deps.observe ?? notifyConfirmedBillingAccess;
    void observe(shop, access).catch((error) => {
      console.error(
        JSON.stringify({
          type: "background-billing",
          level: "warn",
          event: "state-record-failed",
          shop,
          message: describeThrownSync(error),
        }),
      );
    });

    return access.hasAccess ? "allowed" : "denied";
  } catch (error) {
    console.warn(
      JSON.stringify({
        type: "background-billing",
        level: "warn",
        event: "check-unverified",
        shop,
        message: describeThrownSync(error),
      }),
    );
    return "unverified";
  }
}

/** Sequential by design: Shopify limits one Partner client to four requests. */
export async function filterBackgroundBillingAllowedShops(
  shops: string[],
  deps: BackgroundBillingDeps = {},
): Promise<string[]> {
  const allowed: string[] = [];
  for (const shop of shops) {
    if ((await backgroundBillingDecision(shop, deps)) === "allowed") {
      allowed.push(shop);
    }
  }
  return allowed;
}
