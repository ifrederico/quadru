import prisma from "../db.server";
// A leaf module (Prisma only) precisely so this import cannot close the cycle
// shop-settings -> analytics/ingest-job -> shopify/access-scopes ->
// shop-settings. See ./analytics/pcd-marker.ts.
import { clearShopifyPcdMarker } from "./analytics/pcd-marker";

// The two values the settings action will ever write, and the only two the
// picker offers.
export type InventoryAuthority = "SQUARE" | "SHOPIFY";

/** What a shop's stock counts default to when the merchant hasn't said
 *  otherwise. Shopify: this is a Shopify app, and Shopify is where most
 *  merchants already keep the count they trust. Matches the column default in
 *  prisma/schema.prisma — declared here too so a settings row that doesn't
 *  exist yet reads the same as one that does. */
export const DEFAULT_INVENTORY_AUTHORITY: InventoryAuthority = "SHOPIFY";

/** Narrow a stored authority to the union, defaulting anything that isn't an
 *  explicit SQUARE to SHOPIFY. Deliberately total: it is called on the hot
 *  sync path, where an unrecognized value must resolve to a side rather than
 *  throw. The audit reports (./inventory-audit.ts) keep their own strict
 *  resolver, which surfaces an unexpected value as an error instead — a report
 *  exists to notice exactly that. */
export function resolveInventoryAuthority(
  raw: string | null | undefined,
): InventoryAuthority {
  return raw === "SQUARE" ? "SQUARE" : DEFAULT_INVENTORY_AUTHORITY;
}

export interface ShopSettings {
  autoRefreshEnabled: boolean;
  autoLinkEnabled: boolean;
  analyticsRangePreset: string;
  analyticsRangeStart: string | null;
  analyticsRangeEnd: string | null;
  // Inventory sync mapping (see prisma/schema.prisma's ShopSettings comment):
  // both locations must be set, inventorySyncEnabled on, and
  // inventorySyncSuspendedAt clear, before import seeding or the sync engine
  // touch stock.
  squareSyncLocationId: string | null;
  shopifyLocationGid: string | null;
  inventorySyncEnabled: boolean;
  // Which platform's stock counts win. Always one of the two — "SHOPIFY"
  // unless the merchant picked Square (see DEFAULT_INVENTORY_AUTHORITY) —
  // because toShopSettings resolves it on the way out. Typed as the bare
  // string Prisma hands back rather than the union, so this interface keeps
  // describing the column and consumers that need the union say so by calling
  // resolveInventoryAuthority.
  inventoryAuthority: string;
  // null = no reviewed-and-confirmed baseline for the current pair +
  // authority; enabling sync is blocked until one completes (already-enabled
  // shops are grandfathered — see the settings action).
  baselineConfirmedAt: Date | null;
  // OPERATOR suspension of this shop's inventory writes, distinct from the
  // merchant's inventorySyncEnabled toggle above (see the column comment in
  // prisma/schema.prisma). null = running, which is what every row reads as
  // until an operator writes a timestamp. There is deliberately no setter in
  // this module: it is written by an operator with psql during an incident,
  // and adding an application writer would invite a request path to clear a
  // hold the app knows nothing about.
  inventorySyncSuspendedAt: Date | null;
  // The Shopify scopes this installation actually granted, comma separated as
  // Shopify reports them (to-do.md P1-3.3). null = never recorded, which every
  // consumer reads as NOT granted: an unknown grant may not authorize an
  // inventory write. Parsed through hasShopifyScopes in
  // ./shopify/access-scopes.ts, never split by hand.
  shopifyGrantedScopes: string | null;
  shopifyScopesCheckedAt: Date | null;
}

// The ShopSettings table ships in a migration that the deploy script applies
// before the app boots, so a missing table is a real deployment fault — it
// must surface, not silently fall back to defaults (a merchant who disabled
// auto-refresh would see success while staying subscribed to refreshes).

const SHOP_SETTINGS_SELECT = {
  autoRefreshEnabled: true,
  autoLinkEnabled: true,
  analyticsRangePreset: true,
  analyticsRangeStart: true,
  analyticsRangeEnd: true,
  squareSyncLocationId: true,
  shopifyLocationGid: true,
  inventorySyncEnabled: true,
  inventoryAuthority: true,
  baselineConfirmedAt: true,
  inventorySyncSuspendedAt: true,
  shopifyGrantedScopes: true,
  shopifyScopesCheckedAt: true,
} as const;

/** Every read and write in this module answers with the SAME shape, so a
 *  caller cannot get one meaning from getShopSettings and another from the
 *  setter that just ran. The one transformation is the authority: the column
 *  is still nullable (SET NOT NULL is the contract half of
 *  20260729100000_default_inventory_authority and waits for a later release),
 *  and a shop with no row at all has no column to read, so both resolve here
 *  rather than at every call site. */
function toShopSettings(row: {
  autoRefreshEnabled: boolean;
  autoLinkEnabled: boolean;
  analyticsRangePreset: string;
  analyticsRangeStart: string | null;
  analyticsRangeEnd: string | null;
  squareSyncLocationId: string | null;
  shopifyLocationGid: string | null;
  inventorySyncEnabled: boolean;
  inventoryAuthority: string | null;
  baselineConfirmedAt: Date | null;
  inventorySyncSuspendedAt: Date | null;
  shopifyGrantedScopes: string | null;
  shopifyScopesCheckedAt: Date | null;
} | null): ShopSettings {
  return {
    autoRefreshEnabled: row?.autoRefreshEnabled ?? true,
    autoLinkEnabled: row?.autoLinkEnabled ?? true,
    analyticsRangePreset: row?.analyticsRangePreset ?? "last-30",
    analyticsRangeStart: row?.analyticsRangeStart ?? null,
    analyticsRangeEnd: row?.analyticsRangeEnd ?? null,
    squareSyncLocationId: row?.squareSyncLocationId ?? null,
    shopifyLocationGid: row?.shopifyLocationGid ?? null,
    inventorySyncEnabled: row?.inventorySyncEnabled ?? false,
    inventoryAuthority: resolveInventoryAuthority(row?.inventoryAuthority),
    baselineConfirmedAt: row?.baselineConfirmedAt ?? null,
    inventorySyncSuspendedAt: row?.inventorySyncSuspendedAt ?? null,
    shopifyGrantedScopes: row?.shopifyGrantedScopes ?? null,
    shopifyScopesCheckedAt: row?.shopifyScopesCheckedAt ?? null,
  };
}

export async function getShopSettings(shop: string): Promise<ShopSettings> {
  return toShopSettings(
    await prisma.shopSettings.findUnique({
      where: { shop },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
}

/** Record the grant Shopify reported for this installation. Written only by
 *  refreshShopifyGrantedScopes in ./shopify/access-scopes.ts, which owns the
 *  query and the cache; kept here so ShopSettings has exactly one writer per
 *  concern like every other field on the row.
 *
 *  The timestamp is stamped on every write, including one that records the
 *  SAME scopes: "when did we last confirm this" is the operationally useful
 *  question, and a grant that stops being reconfirmed is itself a signal. */
export async function setShopifyGrantedScopes(
  shop: string,
  scopes: readonly string[],
): Promise<ShopSettings> {
  const shopifyGrantedScopes = scopes.join(",");
  const shopifyScopesCheckedAt = new Date();
  // Read the previous grant purely to answer "did it CHANGE?" (see the clear
  // below). One extra indexed read on a path that runs at afterAuth and at
  // 12-hourly re-verification, never in a hot loop; an updateMany guarded on
  // the old value would save nothing and would silently skip the null column,
  // since Prisma's `not` does not match NULL.
  const before = await prisma.shopSettings.findUnique({
    where: { shop },
    select: { shopifyGrantedScopes: true },
  });
  const settings = toShopSettings(
    await prisma.shopSettings.upsert({
      where: { shop },
      create: { shop, shopifyGrantedScopes, shopifyScopesCheckedAt },
      update: { shopifyGrantedScopes, shopifyScopesCheckedAt },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
  // A CHANGED grant invalidates the last Shopify order probe: that verdict was
  // formed under a different permission set, so it is no longer evidence of
  // anything — least of all of "Shopify is withholding order data pending
  // approval", which presumes we may even ask for orders.
  //
  // Concretely, this closes the window the ingest-side and loader-side guards
  // both leave open. A shop that loses read_orders and re-grants it LESS than
  // SHOPIFY_PCD_REPROBE_MS later comes back with the scope present and the
  // marker still fresh, so the Analytics page restores the false "pending
  // approval, nothing needs doing here" banner — and the same freshness
  // suppresses the automatic ingest that would re-probe and correct it, so the
  // merchant stays stuck for up to a day unless they press Refresh by hand.
  // The grant change is the deterministic signal, needs no Shopify call, and
  // does not care about timing.
  //
  // Only on a CHANGE: a genuinely pending shop re-verifies its (identical)
  // grant every 12 hours, and clearing then would make its banner flicker.
  if (before?.shopifyGrantedScopes !== shopifyGrantedScopes) {
    await clearShopifyPcdMarker(shop);
  }
  return settings;
}

/**
 * The webhook-delivered variant of setShopifyGrantedScopes: apply this grant
 * ONLY if it is a newer observation than the one already stored.
 *
 * app/scopes_update is at-least-once and Shopify retries a failed delivery
 * eight times over four hours "with the original payload from the time they
 * were triggered", telling partners to use X-Shopify-Triggered-At to spot a
 * stale one (https://shopify.dev/changelog/updates-to-webhook-retry-mechanism).
 * An unconditional write therefore lets a retried GRANT land after the REVOKE
 * that superseded it and re-persist the wider scope set — and this column is
 * what the inventory write hot path gates on, so that stale value re-authorizes
 * writes the merchant just took away.
 *
 * `observedAt` is the delivery's trigger time, and it is also what gets stored
 * as shopifyScopesCheckedAt, so the comparison stays monotonic across
 * deliveries rather than mixing event time with receipt time.
 *
 * Returns false when the write was declined as stale — the caller should say so
 * rather than treat it as applied.
 */
export async function setShopifyGrantedScopesIfNewer(
  shop: string,
  scopes: readonly string[],
  observedAt: Date,
  sessionId: string | null = null,
): Promise<boolean> {
  const shopifyGrantedScopes = scopes.join(",");

  // Ensure the row exists BEFORE the transaction, and with skipDuplicates
  // rather than a caught unique violation: inside an open Postgres
  // transaction a unique violation aborts the whole transaction, so the old
  // create-catch-retry dance cannot move inside one. A row created blank here
  // carries shopifyScopesCheckedAt null, which the conditional update below
  // always accepts — so "we created it" and "it already existed" need no
  // separate code paths.
  await prisma.shopSettings.createMany({
    data: [{ shop }],
    skipDuplicates: true,
  });

  // ONE transaction for both stores, because they answer the same question
  // for two different readers (ShopSettings for the webhook hot path,
  // Session.scope for the OAuth library's re-auth signal) and must therefore
  // agree. Split into separate statements, two overlapping deliveries could
  // interleave — old settings, new settings, new session, OLD session — and
  // the stale write would restore a revoked grant onto the library's re-auth
  // signal; and a settings write that succeeded while the session write
  // failed would make Shopify's retry (same trigger time) read as stale
  // forever, never healing the session. Sharing the transaction makes the
  // recency decision and the session write win or lose together: the row
  // lock on ShopSettings serializes rivals, and a failure rolls both back so
  // the retry can apply cleanly.
  const outcome = await prisma.$transaction(async (tx) => {
    // Read inside the transaction, in the same snapshot as the guarded write,
    // so "did the grant change?" is answered against the value this delivery
    // actually superseded.
    const before = await tx.shopSettings.findUnique({
      where: { shop },
      select: { shopifyGrantedScopes: true },
    });
    const updated = await tx.shopSettings.updateMany({
      where: {
        shop,
        OR: [
          { shopifyScopesCheckedAt: null },
          { shopifyScopesCheckedAt: { lt: observedAt } },
        ],
      },
      data: { shopifyGrantedScopes, shopifyScopesCheckedAt: observedAt },
    });
    if (updated.count === 0) return { applied: false, grantChanged: false };

    if (sessionId) {
      // updateMany, not update: a concurrent teardown can delete the session
      // row, and a missing session must not throw the settings decision back.
      await tx.session.updateMany({
        where: { id: sessionId },
        data: { scope: shopifyGrantedScopes },
      });
    }
    return {
      applied: true,
      grantChanged: before?.shopifyGrantedScopes !== shopifyGrantedScopes,
    };
  });

  // Same reasoning as setShopifyGrantedScopes: a CHANGED grant was formed
  // under a different permission set, so the last Shopify order probe is no
  // longer evidence — and a marker left behind lets a shop that re-grants
  // read_orders within SHOPIFY_PCD_REPROBE_MS get the false "pending approval,
  // nothing needs doing here" banner back, with the automatic ingest that
  // would correct it suppressed by the same freshness. Not cleared on an
  // unchanged grant, so a genuinely pending shop's banner does not flicker.
  //
  // AFTER the transaction, never inside it: this clear swallows its own
  // errors, and a statement that failed inside an open Postgres transaction
  // would abort the whole thing regardless of who catches the rejection.
  if (outcome.applied && outcome.grantChanged) {
    await clearShopifyPcdMarker(shop);
  }
  return outcome.applied;
}

export async function setAutoLinkEnabled(
  shop: string,
  autoLinkEnabled: boolean,
): Promise<ShopSettings> {
  return toShopSettings(
    await prisma.shopSettings.upsert({
      where: { shop },
      create: { shop, autoLinkEnabled },
      update: { autoLinkEnabled },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
}

// A sync location mapping is one invariant, not two preferences. Linking and
// unlinking therefore write both provider IDs, disable live sync, and discard
// the old baseline in one atomic upsert. A complete pair or a complete unlink
// is the only accepted shape; callers cannot persist a half-mapped
// configuration.
export interface SyncLocationPair {
  squareSyncLocationId: string;
  shopifyLocationGid: string;
}

export async function setSyncLocationPair(
  shop: string,
  pair: SyncLocationPair | null,
): Promise<ShopSettings> {
  if (
    pair &&
    (!pair.squareSyncLocationId.trim() || !pair.shopifyLocationGid.trim())
  ) {
    throw new TypeError("A sync location pair requires both provider IDs");
  }

  const squareSyncLocationId = pair?.squareSyncLocationId ?? null;
  const shopifyLocationGid = pair?.shopifyLocationGid ?? null;

  return toShopSettings(
    await prisma.shopSettings.upsert({
      where: { shop },
      create: {
        shop,
        squareSyncLocationId,
        shopifyLocationGid,
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      update: {
        squareSyncLocationId,
        shopifyLocationGid,
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
}

// Changing the authority forces sync back off and drops the baseline for the
// same reason the location-pair helper above does: watermarks, ordering stamps,
// and a confirmed diff are only meaningful for the regime they were computed
// under, so any flip goes back through review-and-confirm, which reruns
// reconciliation from the newly authoritative side.
export async function setInventoryAuthority(
  shop: string,
  inventoryAuthority: InventoryAuthority,
): Promise<ShopSettings> {
  return toShopSettings(
    await prisma.shopSettings.upsert({
      where: { shop },
      create: { shop, inventoryAuthority },
      update: {
        inventoryAuthority,
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
}

export async function setInventorySyncEnabled(
  shop: string,
  inventorySyncEnabled: boolean,
): Promise<ShopSettings> {
  return toShopSettings(
    await prisma.shopSettings.upsert({
      where: { shop },
      create: { shop, inventorySyncEnabled },
      update: { inventorySyncEnabled },
      select: SHOP_SETTINGS_SELECT,
    }),
  );
}

/** The reviewed regime a baseline was computed under: the merchant confirmed a
 *  diff for THIS authority and THIS location pair, and for nothing else. */
export interface ReviewedSyncRegime {
  inventoryAuthority: InventoryAuthority;
  squareSyncLocationId: string | null;
  shopifyLocationGid: string | null;
}

/** Stamp the confirmed baseline — the moment the enable toggle unlocks — but
 *  only while the shop still sits in the regime that was reviewed.
 *
 *  A COMPARE-AND-SET, not a blind write, because the reconcile that earns this
 *  stamp is a durable job that runs for minutes. The reviewed regime is
 *  re-checked before the handler starts (assertReviewedContextUnchanged in
 *  ./sync-jobs.ts), and nothing re-checked it again at the end: a merchant who
 *  changed their primary source or their location pair MID-RUN had
 *  baselineConfirmedAt cleared and sync forced off by the two setters above,
 *  and a bare upsert here silently re-confirmed the baseline they had just
 *  invalidated. The enable gate only asks whether baselineConfirmedAt is
 *  non-null, so that handed the merchant a sync they could switch on for an
 *  authority and a location pair nobody had reviewed. Zero rows updated means
 *  exactly that race; the caller fails the job terminally rather than stamping
 *  (./reconcile-job.ts).
 *
 *  Returns the number of rows stamped: 1 when the regime still holds, 0 when it
 *  moved. There is no create branch — the mapped location pair lives on this
 *  same row, so a shop with no settings row cannot reach a completed reconcile
 *  in the first place. */
export async function setBaselineConfirmed(
  shop: string,
  reviewed: ReviewedSyncRegime,
): Promise<number> {
  // Match on the RESOLVED authority, exactly as resolveInventoryAuthority reads
  // the column: anything that isn't an explicit SQUARE — a null included — is
  // SHOPIFY. Comparing the raw string would read a null column as drift and
  // dead-letter a baseline that never left its regime.
  const authorityMatches =
    reviewed.inventoryAuthority === "SQUARE"
      ? { inventoryAuthority: "SQUARE" }
      : {
          OR: [
            { inventoryAuthority: null },
            { inventoryAuthority: { not: "SQUARE" } },
          ],
        };

  const { count } = await prisma.shopSettings.updateMany({
    where: {
      shop,
      squareSyncLocationId: reviewed.squareSyncLocationId,
      shopifyLocationGid: reviewed.shopifyLocationGid,
      ...authorityMatches,
    },
    data: { baselineConfirmedAt: new Date() },
  });
  return count;
}

// Auto-refresh has no merchant-facing setter anymore: staying current is
// the product, not a preference. The column and this filter remain as an
// operator kill switch — flip the flag in the database to quiet one shop
// during an incident, without a deploy.
export async function filterAutoRefreshEnabledShops(
  shops: string[],
): Promise<string[]> {
  if (shops.length === 0) return [];
  const disabledSettings = await prisma.shopSettings.findMany({
    where: { shop: { in: shops }, autoRefreshEnabled: false },
    select: { shop: true },
  });
  const disabledShops = new Set(
    disabledSettings.map((settings) => settings.shop),
  );
  return shops.filter((shop) => !disabledShops.has(shop));
}
