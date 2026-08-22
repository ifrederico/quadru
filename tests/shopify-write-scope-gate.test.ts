// -----------------------------------------------------------------------
// Losing Shopify's write_inventory degrades the Shopify-WRITING direction and
// nothing else (to-do.md P1-3.3).
//
// The asymmetry is the point. canWriteSquareInventory already gates only the
// Square-writing paths, and this is its mirror image: a shop that can no longer
// write Shopify inventory keeps pushing Shopify's levels into Square, while the
// Square -> Shopify direction stops with an explicit ERROR SyncEvent. Failing
// SILENTLY would be worse than failing loudly — a sync that quietly stops
// syncing looks exactly like a sync with nothing to do, and the merchant finds
// out weeks later as drift.
//
// Mirrors tests/inventory-write-gates.test.ts, which does the same job for the
// per-shop toggle and the mapped location pair.
// -----------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { adminGraphqlMock, squareFetchMock } = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  squareFetchMock: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});

import prisma from "../app/db.server";
import {
  applyShopifyLevelToSquare,
  getSyncConfig,
  handleSquareCountEvent,
  invalidateSyncConfig,
  type InventoryLevelsUpdatePayload,
} from "../app/.server/shopify/inventory-sync";
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import {
  shopSettingsRow as baseShopSettingsRow,
  type ShopSettingsRow,
} from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SQUARE_FULL_SCOPES =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ";
// Reads survive, writes do not: precisely the grant the old ACCESS_DENIED
// probe could not tell apart from a healthy one.
const SHOPIFY_READ_ONLY_SCOPES =
  "read_products,write_products,read_inventory,read_locations";

/** A baselined shop, so the only gate left to observe is the scope grant
 *  this file is about. */
function shopSettingsRow(overrides: Partial<ShopSettingsRow> = {}): ShopSettingsRow {
  return baseShopSettingsRow({ baselineConfirmedAt: new Date(), ...overrides });
}

function count(
  overrides: Partial<InventoryCountPayload> = {},
): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: "9",
    ...overrides,
  };
}

function levelPayload(): InventoryLevelsUpdatePayload {
  return {
    inventory_item_id: 1,
    location_id: 1,
    available: 7,
    updated_at: "2026-07-22T00:00:00.000Z",
  };
}

/** Every SyncEvent the run under test wrote. */
function loggedEvents(): Array<Record<string, unknown>> {
  return (db.syncEvent.create.mock.calls as unknown[][]).map(
    (call) => (call[0] as { data: Record<string, unknown> }).data,
  );
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.squareConnection.findUnique.mockResolvedValue({
    scopes: SQUARE_FULL_SCOPES,
  });
  db.variantLink.findMany.mockResolvedValue([
    {
      id: "link-1",
      squareVariationId: "VAR1",
      inventoryItemId: "gid://shopify/InventoryItem/1",
      lastSyncedQty: 5,
    },
  ]);
  db.variantLink.findFirst.mockResolvedValue({
    id: "link-1",
    shop: SHOP,
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    lastSyncedQty: 5,
  });
  adminGraphqlMock.mockResolvedValue(
    jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
  );
  squareFetchMock.mockResolvedValue({});
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  invalidateSyncConfig(SHOP);
});

describe("getSyncConfig — canWriteShopifyInventory", () => {
  it("is true for a shop that granted write_inventory", async () => {
    expect((await getSyncConfig(SHOP)).canWriteShopifyInventory).toBe(true);
  });

  it("is false when write_inventory is missing, without disabling the sync", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ shopifyGrantedScopes: SHOPIFY_READ_ONLY_SCOPES }),
    );

    const config = await getSyncConfig(SHOP);

    expect(config.canWriteShopifyInventory).toBe(false);
    // Not folded into `enabled`: the Shopify -> Square direction is unaffected
    // and must keep running.
    expect(config.enabled).toBe(true);
  });

  it("is false for a grant that was never recorded — unknown is not granted", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ shopifyGrantedScopes: null }),
    );

    expect((await getSyncConfig(SHOP)).canWriteShopifyInventory).toBe(false);
  });

  it("reads the persisted column, never the Shopify API, on the hot path", async () => {
    await getSyncConfig(SHOP);

    // A sync write must not depend on a provider round trip being available.
    expect(adminGraphqlMock).not.toHaveBeenCalled();
  });
});

describe("Square -> Shopify direction without write_inventory", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ shopifyGrantedScopes: SHOPIFY_READ_ONLY_SCOPES }),
    );
    invalidateSyncConfig(SHOP);
  });

  it("writes nothing to Shopify and records an ERROR SyncEvent naming the reason", async () => {
    await handleSquareCountEvent(SHOP, "evt-1", [count()]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    const events = loggedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      shop: SHOP,
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
    });
    expect(String(events[0].error)).toContain("permission");
  });

  it("stays silent for a delivery this shop would not have pushed anyway", async () => {
    // One merchant's count events fan out to EVERY connected shop, and most of
    // them map a different Square location. Gating above the relevance filter
    // wrote one ERROR row per delivery for every un-granted shop, so a busy
    // merchant's normal traffic buried Sync activity in rows about counts this
    // shop was never going to push. The row has to mean "this shop had
    // something to push and was not allowed to".
    await handleSquareCountEvent(SHOP, "evt-1", [
      count({ location_id: "SOME-OTHER-LOCATION" }),
    ]);

    expect(loggedEvents()).toEqual([]);
    expect(adminGraphqlMock).not.toHaveBeenCalled();
  });

  it("stays silent for a delivery with nothing IN_STOCK to push", async () => {
    await handleSquareCountEvent(SHOP, "evt-1", [count({ state: "WASTE" })]);

    expect(loggedEvents()).toEqual([]);
  });

  it("stops under SHOPIFY authority too — both branches write Shopify", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({
        inventoryAuthority: "SHOPIFY",
        shopifyGrantedScopes: SHOPIFY_READ_ONLY_SCOPES,
      }),
    );
    invalidateSyncConfig(SHOP);

    await handleSquareCountEvent(SHOP, "evt-1", [count()]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(loggedEvents()[0]).toMatchObject({ status: "ERROR" });
  });

  it("leaves the Shopify -> Square direction running: it needs no Shopify write scope", async () => {
    await applyShopifyLevelToSquare(SHOP, "delivery-1", levelPayload());

    // It gets past every config-level gate and goes looking for the link it
    // would adjust: nothing about the Shopify grant turned this direction off.
    // Degrading the whole sync over a scope only one direction needs would
    // take away working behavior the merchant still has permission for.
    expect(db.variantLink.findFirst).toHaveBeenCalled();
    for (const event of loggedEvents()) {
      expect(String(event.error ?? "")).not.toContain(
        "Shopify inventory write permission",
      );
    }
  });
});
