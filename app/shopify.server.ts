import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import {
  assertShopifyAppPricingBootConfig,
  checkShopifyBillingAccessForRequest,
  shopifyAppPricingConfig,
  shopifyAppPricingPlansUrl,
} from "./.server/shopify/app-pricing";
import {
  refreshShopifyGrantedScopes,
  warnOnShopifyScopeDrift,
} from "./.server/shopify/access-scopes";
import { EncryptedSessionStorage } from "./.server/shopify/encrypted-session-storage";
import { assertSessionEncryptionBootConfig } from "./.server/shopify/session-crypto";
import { queueSidekickShopifyIndexRebuild } from "./.server/sidekick-read-model";
import { recordShopInstallation } from "./.server/teardown.server";
import { notifyShopInstalled } from "./.server/install-ping";
import { notifyConfirmedBillingAccess } from "./.server/billing-ping";
import prisma from "./db.server";

// Every server entry point imports this module, so it is the one place a
// deployment-wide configuration check runs exactly once per process. A SCOPES
// value that disagrees with the canonical list is the drift P1-3.2b exists to
// end; it is logged rather than thrown, because a cosmetic config mismatch must
// not turn into an outage.
warnOnShopifyScopeDrift();
// Same one-per-process contract for credential storage. Production refuses to
// boot without a valid current key; local/test environments warn and retain the
// explicit plaintext fallback used by contributors and migration tests.
assertSessionEncryptionBootConfig();
// Billing is Shopify App Pricing only (cutover completed 2026-07-26). With the
// switch off the billing gate is OFF and every shop gets free access — correct
// for local development, an outage-grade misconfiguration in production. This
// used to be a console.warn, i.e. one line in the journal that nothing reads,
// for a state in which the app gives the paid product away and Shopify's App
// Store billing requirement is not met. In production it now REFUSES TO BOOT,
// and it resolves the Partner credentials at the same moment so a deploy that
// dropped one of them fails here instead of 500ing every authenticated request
// later. Local development is untouched.
assertShopifyAppPricingBootConfig();

// Every read and write of a session token goes through the encryption seam,
// including afterAuth's re-store below, which is why the wrapper (not the raw
// Prisma adapter) is the module-level handle everything here uses.
const encryptedSessionStorage = new EncryptedSessionStorage(
  new PrismaSessionStorage(prisma),
);

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: encryptedSessionStorage,
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    afterAuth: async ({ admin, session }) => {
      // Installation/authentication is the earliest trusted point at which we
      // know the shop and have an offline session. Stamp a live installation
      // FIRST (to-do.md V9.1): this advances the install generation while
      // PRESERVING the prior uninstall tombstone, so installedAt >
      // uninstalledAt proves a delayed teardown belongs to the old generation.
      //
      // recordShopInstallation shares a cross-process lifecycle lock with
      // teardown. The Shopify adapter stored this Session before afterAuth; if
      // teardown already owns the lock it can delete that just-issued row while
      // this hook waits. Re-storing inside the serialized hand-off guarantees
      // the new installation never finishes without its session.
      const installationKind = await recordShopInstallation(
        session.shop,
        async () => {
          await encryptedSessionStorage.storeSession(session);
        },
      );
      // Operator ping on install/reinstall — fire-and-forget AFTER the
      // lifecycle transaction; a notification endpoint must never be able to
      // slow or fail an installation.
      void notifyShopInstalled(session.shop, installationKind);

      // Installation (and every re-auth, including the one Shopify forces
      // when the released app version asks for new scopes) is the
      // authoritative moment to learn what this shop granted (P1-3.3). Recording it
      // here is what lets the webhook hot path gate an inventory write on a
      // column read instead of an Admin API round trip.
      //
      // Awaited, not fired and forgotten: a shop whose grant is missing reads
      // as "not granted" everywhere downstream, so a race between this write
      // and the merchant's first Settings load would show a reauthorization
      // banner to a shop that just authorized. Failure is logged and swallowed
      // — refusing to finish installation over a telemetry-shaped read would
      // lock the merchant out of an app that otherwise works, and the Settings
      // loader re-asks with its own admin client anyway.
      try {
        await refreshShopifyGrantedScopes(session.shop, admin);
      } catch (error) {
        console.error(
          `Failed to record granted Shopify scopes for ${session.shop}`,
          error,
        );
      }

      // Do not crawl this shop yet. Installation grants API access, not paid
      // product access. The paid authenticator below queues the first catalog
      // rebuild only after Shopify confirms an entitled plan.
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

// Every feature route imports this object. Authentication succeeds first, then
// Quadru verifies an active Shopify App Pricing contract through the Partner
// API; an unpaid merchant goes to Shopify's hosted plan page. When the switch
// is off (local development), the gate is disabled — the boot assertion above
// is what keeps that state from reaching production at all.
const authenticatePaidAdmin = async (request: Request) => {
  const context = await shopify.authenticate.admin(request);
  const appPricing = shopifyAppPricingConfig(context.session.shop);

  if (!appPricing) {
    // Local development can disable App Pricing. Production refuses to boot
    // with this switch off, so this branch cannot open a production bypass.
    void queueSidekickShopifyIndexRebuild(context.session.shop);
    return context;
  }

  // The request itself is passed in because Shopify's post-approval redirect
  // carries `plan_handle`, and a merchant arriving on it must not be bounced
  // back to the plan page just because the Partner API has not propagated the
  // subscription yet — see the grace window in app-pricing.ts.
  const access = await checkShopifyBillingAccessForRequest({
    request,
    shop: context.session.shop,
    adminGraphql: context.admin.graphql,
    config: appPricing,
  });

  if (!access.hasAccess) {
    void notifyConfirmedBillingAccess(context.session.shop, access).catch(
      (error) => {
        console.error(
          `Failed to record Shopify billing denial for ${context.session.shop}`,
          error,
        );
      },
    );
    // Shopify hosts plan selection and charge approval for App Pricing. The
    // top-level target is required because the destination is outside the
    // embedded app's iframe.
    const appHandle = process.env.SHOPIFY_APP_HANDLE || "quadru";
    throw context.redirect(
      shopifyAppPricingPlansUrl(context.session.shop, appHandle),
      { target: "_top" },
    );
  }

  // Both operations are idempotent and detached from the page response. The
  // Partner API has already confirmed the merchant's entitled plan.
  void notifyConfirmedBillingAccess(context.session.shop, access).catch(
    (error) => {
      console.error(
        `Failed to record Shopify billing access for ${context.session.shop}`,
        error,
      );
    },
  );
  void queueSidekickShopifyIndexRebuild(context.session.shop);

  return context;
};

export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = {
  ...shopify.authenticate,
  admin: authenticatePaidAdmin,
};
// The shell has no feature data or mutations of its own. It authenticates
// without a second billing lookup while the matched child route enforces the
// subscription. The auth callback also needs this pre-billing authenticator
// so installation can finish before the first charge is requested.
export const authenticateBeforeBilling = shopify.authenticate.admin;
export const unauthenticated = shopify.unauthenticated;
// The surface stops here, on purpose. Three things the Shopify template hands
// out are deliberately NOT re-exported, because every one of them would be an
// unused import path that reads like a supported entry point:
//
//  - `login`: installation is managed by Shopify (use_legacy_install_flow =
//    false), so the app never asks a merchant to type their shop domain.
//  - `registerWebhooks`: every topic is declared in shopify.app.*.toml, so
//    Shopify registers them at deploy and nothing runtime has to.
//  - `sessionStorage` and the default export: the storage instance is passed to
//    shopifyApp() above and read nowhere else, and every consumer in the app,
//    the tests and the scripts imports the named helpers.
