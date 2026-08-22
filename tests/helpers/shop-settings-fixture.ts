import type { ShopSettings } from "@prisma/client";

/** The exact column set app/.server/shop-settings.ts selects (SHOP_SETTINGS_SELECT)
 *  and feeds to toShopSettings. `Pick` over the Prisma model, not a hand-written
 *  shape, so renaming or dropping a column in schema.prisma is a compile error
 *  here rather than a fixture that silently describes a row the production read
 *  can never return. Note the nullability is the ROW's, not the normalized
 *  ShopSettings interface's: inventoryAuthority is `string | null` on the way in
 *  and is resolved to a non-null authority by toShopSettings. */
export type ShopSettingsRow = Pick<
  ShopSettings,
  | "autoRefreshEnabled"
  | "autoLinkEnabled"
  | "analyticsRangePreset"
  | "analyticsRangeStart"
  | "analyticsRangeEnd"
  | "squareSyncLocationId"
  | "shopifyLocationGid"
  | "inventorySyncEnabled"
  | "inventoryAuthority"
  | "baselineConfirmedAt"
  | "inventorySyncSuspendedAt"
  | "shopifyGrantedScopes"
  | "shopifyScopesCheckedAt"
>;

/** The released Shopify scope set. The Shopify-writing directions gate on this
 *  column (to-do.md P1-3.3), so a fixture without it describes a shop that may
 *  not write Shopify inventory at all. */
export const SHOPIFY_FULL_SCOPES =
  "read_products,write_products,read_inventory,write_inventory,read_locations";

/**
 * The ShopSettings row `db.shopSettings.findUnique` is mocked to resolve, as a
 * fully connected, sync-enabled, SQUARE-authoritative shop.
 *
 * Defaults are stated rather than omitted: `inventoryAuthority` defaults to
 * SHOPIFY in the database, so every SQUARE-engine test that leaves it out is
 * describing a shop it does not mean, and `baselineConfirmedAt` /
 * `inventorySyncSuspendedAt` default to null here because that is what an
 * un-baselined, un-suspended shop actually reads as.
 *
 * The `Partial<ShopSettingsRow>` override type is the load-bearing part: a
 * typo'd or removed column in an override is a compile error instead of a
 * silently ignored key that leaves the test asserting the opposite of its name.
 */
export function shopSettingsRow(
  overrides: Partial<ShopSettingsRow> = {},
): ShopSettingsRow {
  return {
    autoRefreshEnabled: true,
    autoLinkEnabled: true,
    analyticsRangePreset: "last-30",
    analyticsRangeStart: null,
    analyticsRangeEnd: null,
    squareSyncLocationId: "LOC1",
    shopifyLocationGid: "gid://shopify/Location/1",
    inventorySyncEnabled: true,
    inventoryAuthority: "SQUARE",
    baselineConfirmedAt: null,
    inventorySyncSuspendedAt: null,
    shopifyGrantedScopes: SHOPIFY_FULL_SCOPES,
    shopifyScopesCheckedAt: null,
    ...overrides,
  };
}
