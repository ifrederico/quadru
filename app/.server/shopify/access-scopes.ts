// -----------------------------------------------------------------------
// shopify/access-scopes — what this shop ACTUALLY granted (to-do.md P1-3.3).
//
// Before this module the app's only awareness of Shopify scopes was REACTIVE:
// locations.ts issues a locations query and turns Shopify's ACCESS_DENIED into
// a banner. That is a probe, not verification, and it is structurally blind to
// write_inventory — a shop that granted read_locations and read_inventory but
// NOT write_inventory answers the probe happily, unlocks the inventory toggle,
// and then fails on every single push. Reading a scope you don't have and
// writing a scope you don't have fail at different call sites, so only a
// positive check of the grant itself can gate a write.
//
// The grant is read from `currentAppInstallation.accessScopes`, which is the
// installation's live truth. Session.scope is deliberately NOT the authority:
// it is written at install and refreshed by the app/scopes_update webhook, so
// any shop whose scopes_update delivery was missed (or arrived while the app
// was down) carries a stale string forever, and a stale string is exactly the
// thing that would authorize a write we no longer have permission for.
//
// THREE LAYERS, on purpose:
//   1. The canonical list below is the single source of truth for the scope
//      set. shopify.app.production.toml, SCOPES and this module are asserted
//      equal by tests/production-app-config.test.ts, so the release, the
//      runtime and the checks cannot drift apart silently.
//   2. A per-process cache (same shape and reasoning as getSyncConfig in
//      inventory-sync.ts) keeps interactive surfaces from re-querying Shopify
//      on every render.
//   3. A PERSISTED copy on ShopSettings, refreshed at afterAuth and by
//      app/scopes_update, so the webhook hot path can consult the grant with a
//      plain column read and never an API call. A sync write must not depend
//      on a provider round trip being available. The column is NOT trusted
//      indefinitely: shopifyScopesCheckedAt records when it was last confirmed
//      and any surface holding an admin client re-asks Shopify once it goes
//      stale (or while the grant is short of the released set). A persisted
//      copy that is written and never re-read would have exactly the staleness
//      property that disqualified Session.scope above.
//
// Everything here fails CLOSED. An unknown grant (never recorded, and no admin
// client to ask with) is treated as "not granted", because the alternative is
// authorizing a write on an assumption.
// -----------------------------------------------------------------------

import { describeThrownSync } from "../error-detail";
import type { ProviderCallSurface } from "../provider-call-policy";
import type { AdminGraphqlClient } from "../shopify-products";
import { getShopSettings, setShopifyGrantedScopes } from "../shop-settings";
import { runShopifyGraphqlRead } from "./call";

/** The exact scope set the app requests and the released app version must
 *  declare. Ordered as the TOML declares them so a diff of the two reads
 *  straight across.
 *
 *  read_products/write_products back the Catalog and Inventory comparison
 *  tables and the merchant-initiated draft-product import. read_locations,
 *  read_inventory and write_inventory back the inventory sync: the location
 *  mapping in Settings, the two-sided reads behind Review and sync, and the
 *  inventorySetQuantities / inventoryAdjustQuantities writes themselves.
 *
 *  read_orders and read_all_orders back the Shopify series on the Analytics
 *  page. Both are REQUIRED. An optional scope is not granted at install.
 *  It must be requested in the app and is dropped by every reinstall.
 *  The pilot shop te-company granted read_orders on 2026-07-26, was reinstalled
 *  that night (generation 18), and lost the scope with nothing anywhere saying
 *  so — the Analytics page went on claiming "pending approval" for two days.
 *  Required means it is granted at install, survives reinstalls, and is asked
 *  for through Shopify's standard managed-installation "update app" screen.
 *  Shopify granted protected-customer-data approval on 2026-07-27.
 *  Shopify granted all-orders approval on 2026-07-29. The app reads no
 *  customer fields. It reads line amounts, quantities, and product identity.
 *
 *  read_publications and read_markets are deliberately ABSENT even though
 *  older dev configs asked for them: nothing in app/ reads a publication or a
 *  market, and an unused scope is one more approval prompt for a permission
 *  the merchant gets nothing for.
 *
 *  Gift-card scopes are last. CANONICAL_SHOPIFY_SCOPES is a comma join.
 *  Other files must match it byte-for-byte. */
export const REQUIRED_SHOPIFY_SCOPES = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
  "read_orders",
  "read_all_orders",
  "read_gift_cards",
  "write_gift_cards",
  "write_gift_card_transactions",
] as const;

// Shopify approves read_all_orders for each app. Production has approval.
// Quadru Dev is a separate app without approval. Omit only this scope in dev.
// Development analytics can still read the latest 60 days through read_orders.
export const DEVELOPMENT_SHOPIFY_SCOPES = REQUIRED_SHOPIFY_SCOPES.filter(
  (scope) => scope !== "read_all_orders",
);

/** Everything the inventory feature needs before its toggle may unlock. */
export const SHOPIFY_INVENTORY_SCOPES = [
  "read_locations",
  "read_inventory",
  "write_inventory",
] as const;

/** The subset that authorizes an actual mutation of Shopify stock. Separated
 *  from the read scopes because losing it degrades ONLY the Shopify-writing
 *  direction: a shop that can still read Shopify keeps feeding Square. */
export const SHOPIFY_INVENTORY_WRITE_SCOPES = ["write_inventory"] as const;

// These scopes back only the Shopify series on the Analytics page.
// Nothing else in app/ can read an order. A previous installation keeps its
// old grant until the merchant accepts the updated permissions.
//
// READINESS needs only read_orders — the series works at the 60-day depth
// that scope grants, which is all the Quadru Dev app (no read_all_orders
// approval) ever holds. read_all_orders is a separate DEPTH question: when
// granted, the backfill reaches the full analytics window instead of 60
// days (see SHOPIFY_BACKFILL_DAYS in analytics/ingest-job.ts).
export const SHOPIFY_ORDERS_READ_SCOPES = ["read_orders"] as const;
export const SHOPIFY_ALL_ORDERS_SCOPES = ["read_all_orders"] as const;

// The gift-card feature needs three handles. read_gift_cards finds Shopify
// cards. write_gift_card_transactions debits a source card and restores it
// after a failed transfer. write_gift_cards creates the destination Shopify
// card for the Square-to-Shopify direction. Shopify Partner Support confirmed
// on 2026-08-02 that read_gift_cards and write_gift_cards use standard OAuth.
// Shopify's 2026-07 Admin API documents write_gift_card_transactions for the
// debit and credit mutations. Keep all three in the required set so a shop
// accepts the complete transfer permission set during installation.
export const SHOPIFY_GIFT_CARD_SCOPES = [
  "read_gift_cards",
  "write_gift_cards",
  "write_gift_card_transactions",
] as const;

/** Has this app version been released with the gift-card scopes?
 *
 *  COMPUTED, never configured: the answer is "are they in the required set?",
 *  so the page unlocks in the same release that appends them. The per-shop
 *  gate still applies after release. A shop keeps its old grant until the
 *  merchant accepts the updated permissions. */
export const SHOPIFY_GIFT_CARD_SCOPES_RELEASED = SHOPIFY_GIFT_CARD_SCOPES.every(
  (scope) => (REQUIRED_SHOPIFY_SCOPES as readonly string[]).includes(scope),
);

/** Which platform's counts win, as ShopSettings/SyncConfig spell it. Declared
 *  here so the scope rules below can be stated in the caller's vocabulary
 *  without importing the sync engine (which imports this module). */
export type ShopifyInventoryAuthority = "SQUARE" | "SHOPIFY";

/**
 * The write scopes a RECONCILE under this authority must hold before it may be
 * authorized.
 *
 * Empty under SHOPIFY authority, and that is not an oversight:
 * runShopifyAuthorityReconciliation READS Shopify's per-location levels and
 * writes them into SQUARE as PHYSICAL_COUNTs, explicitly skipping
 * ensureItemsTracked, so it issues no Shopify inventory mutation at all.
 * Demanding write_inventory there would dead-letter a merchant's baseline over
 * a permission the run never uses.
 *
 * The LIVE Square -> Shopify direction is a different question and keeps its
 * own unconditional gate in inventory-sync.ts: a Square count event is applied
 * to Shopify under BOTH authorities (absolute push under SQUARE, delta under
 * SHOPIFY), so that path always needs write_inventory.
 */
export function shopifyInventoryWriteScopesFor(
  authority: ShopifyInventoryAuthority,
): readonly string[] {
  return authority === "SHOPIFY" ? [] : SHOPIFY_INVENTORY_WRITE_SCOPES;
}

/** The canonical `SCOPES` / access_scopes.scopes string. Shopify joins scopes
 *  with commas (Square uses whitespace), and everything that compares scope
 *  strings compares against THIS. */
export const CANONICAL_SHOPIFY_SCOPES = REQUIRED_SHOPIFY_SCOPES.join(",");

/** The scope string for the separate Quadru Dev app. */
export const CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES =
  DEVELOPMENT_SHOPIFY_SCOPES.join(",");

/**
 * Parse a Shopify scope grant into a set.
 *
 * Deliberately NOT hasSquareScopes: Square returns a whitespace-separated
 * list, Shopify a comma-separated one, and reusing the Square splitter on a
 * Shopify string yields ONE bogus scope ("read_products,write_products") that
 * matches nothing — a check that always fails is as wrong as one that always
 * passes.
 *
 * `write_x` implies `read_x` at Shopify. The grant usually lists both, but a
 * response that carries only the write handle still satisfies the read
 * requirement, so the implication is applied here rather than producing a
 * false "missing permissions" banner.
 */
function grantedScopeSet(
  granted: string | readonly string[] | null | undefined,
): Set<string> {
  const handles =
    typeof granted === "string"
      ? granted.split(",")
      : Array.isArray(granted)
        ? granted
        : [];
  const set = new Set<string>();
  for (const handle of handles) {
    const trimmed = handle.trim();
    if (!trimmed) continue;
    set.add(trimmed);
    if (trimmed.startsWith("write_")) {
      set.add(`read_${trimmed.slice("write_".length)}`);
    }
  }
  return set;
}

/** True only when EVERY required scope is in the grant. An empty/unknown grant
 *  is false for any non-empty requirement, which is the fail-closed answer. */
export function hasShopifyScopes(
  granted: string | readonly string[] | null | undefined,
  required: readonly string[],
): boolean {
  const set = grantedScopeSet(granted);
  return required.every((scope) => set.has(scope));
}

/** A scope list with Shopify's implications applied, i.e. every handle the
 *  list actually satisfies. Exported for the released-version audit, which has
 *  to answer the "granted but not required" question: a grant that carries
 *  only `write_x` is not an extra permission when the expectation asks for
 *  `read_x`, and neither is `read_x` when the expectation asks for `write_x`.
 *  Sorted so a diff of two expansions reads straight across. */
export function expandShopifyScopes(
  scopes: string | readonly string[] | null | undefined,
): string[] {
  return [...grantedScopeSet(scopes)].sort();
}

/** The required scopes this grant is missing, in canonical order — what the
 *  reauthorization banner names so the merchant can see WHAT they are being
 *  asked for. */
export function missingShopifyScopes(
  granted: string | readonly string[] | null | undefined,
  required: readonly string[] = REQUIRED_SHOPIFY_SCOPES,
): string[] {
  const set = grantedScopeSet(granted);
  return required.filter((scope) => !set.has(scope));
}

const ACCESS_SCOPES_QUERY = `#graphql
  query QuadruShopifyAccessScopes {
    currentAppInstallation {
      accessScopes {
        handle
      }
    }
  }
`;

interface AccessScopesResponseBody {
  data?: {
    currentAppInstallation?: {
      accessScopes?: Array<{ handle?: string | null }> | null;
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

/**
 * Read the installation's live grant from Shopify.
 *
 * Routed through runShopifyGraphqlRead so it obeys the shared throttle policy
 * (to-do.md P2-9.3) like every other Admin GraphQL call: a THROTTLED attempt is
 * rescheduled from the cost extension rather than counted as a failure. It
 * THROWS on anything that did not produce a usable answer — callers must not be
 * able to mistake "we couldn't ask" for "the scope isn't granted".
 */
export async function fetchGrantedShopifyScopes(
  admin: AdminGraphqlClient,
  options: { shop?: string; surface?: ProviderCallSurface } = {},
): Promise<string[]> {
  const json = await runShopifyGraphqlRead<AccessScopesResponseBody>({
    admin,
    query: ACCESS_SCOPES_QUERY,
    operation: "currentAppInstallationAccessScopes",
    shop: options.shop,
    // Every caller today is on a request or an install hop, so the default is
    // the interactive budget: a merchant must never sit through a long
    // provider backoff to learn whether a banner should show.
    surface: options.surface ?? "INTERACTIVE",
    failureLabel: "Shopify access scope lookup",
  });
  if (json.errors?.length) {
    throw new Error(
      `Shopify access scope lookup failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`,
    );
  }
  const scopes = json.data?.currentAppInstallation?.accessScopes ?? [];
  return scopes
    .map((scope) => scope?.handle?.trim() ?? "")
    .filter((handle) => handle.length > 0);
}

// Short TTL for the same reason getSyncConfig has one: interactive surfaces
// read the grant several times per render path, and a scope change is
// announced by a webhook that invalidates this entry anyway, so the window
// only bounds the damage of a MISSED webhook.
const SHOPIFY_SCOPES_TTL_MS = 60_000;
const grantedScopesCache = new Map<
  string,
  { scopes: string[]; expiresAt: number }
>();

/** Drop the cached grant for a shop. Called by the scopes_update webhook and
 *  after any refresh that persisted a new grant. */
export function invalidateShopifyScopes(shop: string): void {
  grantedScopesCache.delete(shop);
}

/** Ask Shopify, persist the answer, and refresh the cache. This is the only
 *  writer of ShopSettings.shopifyGrantedScopes. */
export async function refreshShopifyGrantedScopes(
  shop: string,
  admin: AdminGraphqlClient,
): Promise<string[]> {
  const scopes = await fetchGrantedShopifyScopes(admin, { shop });
  await setShopifyGrantedScopes(shop, scopes);
  grantedScopesCache.set(shop, {
    scopes,
    expiresAt: Date.now() + SHOPIFY_SCOPES_TTL_MS,
  });
  return scopes;
}

// How long a PERSISTED grant may go unconfirmed before a surface that holds an
// admin client re-asks Shopify. The column is refreshed at afterAuth and by
// app/scopes_update, so this window only ever matters when one of those did not
// happen: an install that predates the scope release, or a scopes_update
// delivery that was missed or arrived while the app was down. That is exactly
// the staleness that makes Session.scope untrustworthy, and a persisted copy
// that is never re-verified would inherit it wholesale.
const SHOPIFY_SCOPES_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * Should the persisted grant be re-asked, given that we CAN ask?
 *
 * Two reasons, and the second is the merchant-facing one:
 *  - it has not been confirmed inside the max age (or was never stamped), so
 *    we cannot claim it still describes the installation;
 *  - it is short of the released scope set. That shop is mid-approval: they
 *    are being shown a reauthorize banner, and the moment they approve, the
 *    only thing standing between them and a working toggle is this re-read.
 *    Waiting out a TTL there would look like the approval did nothing.
 *
 * A COMPLETE, recently confirmed grant is never re-asked, which keeps the
 * common render path at one column read.
 */
function shouldReverifyShopifyGrant(
  scopes: readonly string[],
  checkedAt: Date | null,
  now: number,
): boolean {
  if (missingShopifyScopes(scopes).length > 0) return true;
  if (!checkedAt) return true;
  return now - checkedAt.getTime() >= SHOPIFY_SCOPES_MAX_AGE_MS;
}

/**
 * The shop's granted scopes, cheapest source first: process cache, then the
 * persisted column, then a live query that also persists.
 *
 * The live query runs only when a caller handed us an admin client (i.e. only
 * on an interactive surface) AND the persisted answer cannot be trusted as-is
 * (nothing recorded, nothing confirmed inside SHOPIFY_SCOPES_MAX_AGE_MS, or a
 * grant short of REQUIRED_SHOPIFY_SCOPES). The webhook and job paths pass no
 * admin client and therefore still answer "may I write?" with a column read,
 * which is the property that keeps a sync write independent of Shopify being
 * reachable.
 *
 * A shop with nothing persisted and no admin client returns [] — unknown, and
 * therefore not granted. That is what makes losing the column fail closed
 * rather than silently authorizing writes.
 */
export async function getShopifyGrantedScopes(
  shop: string,
  admin?: AdminGraphqlClient,
): Promise<string[]> {
  const cached = grantedScopesCache.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached.scopes;

  const settings = await getShopSettings(shop);
  if (settings.shopifyGrantedScopes !== null) {
    const scopes = settings.shopifyGrantedScopes
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean);
    if (
      admin &&
      shouldReverifyShopifyGrant(
        scopes,
        settings.shopifyScopesCheckedAt,
        Date.now(),
      )
    ) {
      try {
        return await refreshShopifyGrantedScopes(shop, admin);
      } catch (error) {
        // A failed re-verification must not leave the caller WORSE off than
        // not re-verifying: the persisted answer is still one Shopify gave us,
        // and a grant that was short stays short, so every fail-closed gate
        // downstream still refuses. Logged rather than thrown, because
        // "Shopify was briefly unreachable" is not an answer about permission.
        console.warn(
          JSON.stringify({
            type: "shopify-scopes",
            level: "warn",
            event: "scope-reverification-failed",
            shop,
            message: describeThrownSync(error),
            stack: error instanceof Error ? error.stack : undefined,
            detail: "using the persisted grant",
          }),
        );
      }
    }
    grantedScopesCache.set(shop, {
      scopes,
      expiresAt: Date.now() + SHOPIFY_SCOPES_TTL_MS,
    });
    return scopes;
  }

  if (!admin) return [];
  return refreshShopifyGrantedScopes(shop, admin);
}

/**
 * Where to send a merchant whose grant is short.
 *
 * The app uses Shopify managed installation (use_legacy_install_flow = false),
 * so there is no OAuth URL of our own to link to: Shopify shows the updated
 * permission request when the app is opened FROM the admin. Re-entering the
 * app through the admin's app path is therefore the whole affordance, and it
 * has to break out of our iframe (target "_top") because admin.shopify.com
 * refuses to be framed. Same URL shape as the billing return URL in
 * shopify.server.ts and authorizationCompletionUrl in square/oauth-navigation.ts:
 * the admin's embedded path is /apps/<handle>, never /apps/<api key>.
 */
export function shopifyReauthorizeUrl(shop: string): string {
  const storeHandle = shop.replace(/\.myshopify\.com$/i, "");
  const appHandle = process.env.SHOPIFY_APP_HANDLE || "quadru";
  return (
    `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}` +
    `/apps/${encodeURIComponent(appHandle)}`
  );
}

/**
 * Warn once at boot when the runtime SCOPES env does not equal the canonical
 * list. The released app version decides what Shopify actually grants, so a
 * drifted SCOPES cannot break the grant — but it DOES change what the OAuth
 * library asks for and what a self-hosted instance installs with, which is
 * precisely the silent divergence P1-3.2b exists to end. A warning, not a
 * throw: refusing to boot over a config string would turn a cosmetic drift
 * into an outage.
 */
export function warnOnShopifyScopeDrift(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
): boolean {
  const configured = env.SCOPES?.trim();
  const isSupportedDevelopmentScope =
    env.NODE_ENV !== "production" &&
    configured === CANONICAL_DEVELOPMENT_SHOPIFY_SCOPES;
  if (
    !configured ||
    configured === CANONICAL_SHOPIFY_SCOPES ||
    isSupportedDevelopmentScope
  ) {
    return false;
  }
  warn(
    `SCOPES does not match the app's canonical scope list. Configured: "${configured}". Expected: "${CANONICAL_SHOPIFY_SCOPES}". Update the environment (and shopify.app.production.toml) so the released app version, the runtime and the scope checks agree.`,
  );
  return true;
}
