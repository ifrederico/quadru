// -----------------------------------------------------------------------
// What still stops an outbound inventory write, now that nothing global does.
//
// This file replaces tests/inventory-write-kill-switch.test.ts. That suite
// proved a deployment-wide env gate (INVENTORY_SYNC_WRITES_ENABLED, to-do.md
// C0.1) blocked every write for every shop. The gate was containment while the
// durable ledger, webhook inbox, link lifecycle and fractional guard were
// written; all of that shipped and sync was verified in production in both
// directions, so the gate is gone.
//
// Removing a blanket "no" is only safe if the specific "no"s underneath it are
// intact, and a deleted test file proves nothing about them. So this suite
// keeps the old file's shape — same fixture, same "not called" assertions on
// the real outbound clients — and re-points it at the gates that remain:
//
//   * the MERCHANT's per-shop toggle (ShopSettings.inventorySyncEnabled)
//   * the mapped location pair (squareSyncLocationId + shopifyLocationGid)
//   * the granted write scopes on each side (canWriteSquareInventory /
//     canWriteShopifyInventory)
//   * the OPERATOR suspension (ShopSettings.inventorySyncSuspendedAt), added
//     after the removal because none of the merchant-owned gates above stop
//     the durable baseline job: it runs with allowUnenabled and never reads
//     the toggle at all
//
// The baseline-confirmation gate (baselineConfirmedAt) is enforced on the
// enable path in the Settings action, so it is proven in
// tests/settings-action.test.ts rather than here.
//
// The first describe is the mutation check for the removal itself: it sets
// INVENTORY_SYNC_WRITES_ENABLED to the values that used to block everything and
// requires the writes to happen anyway. Re-introduce the gate anywhere on these
// paths and those tests fail.
// -----------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// See tests/inventory-sync-push.test.ts for why these are vi.hoisted: the
// mock factories reference them and run before ordinary top-level statements.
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
// Keep the real module (getSquareConnection/hasSquareScopes/SquareApiError
// are read by getSyncConfig) and only spy the outbound Square writer, so a
// blocked path can be proven to have called it zero times.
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
  previewReconciliation,
  pushSquareCountsToShopify,
  reconcileInventory,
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
const FULL_SCOPES =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ";
// The same Square grant without INVENTORY_WRITE: a connection that can read
// counts but cannot change one.
const SCOPES_WITHOUT_INVENTORY_WRITE =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ";
const SHOPIFY_SCOPES_WITHOUT_WRITE =
  "read_products,read_inventory,read_locations";

/** A baselined shop. The write gates refuse before an operator confirms a
 *  baseline, so leaving the column null would make the cases in this file pass
 *  for the wrong reason. */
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

/** Re-point the fixture at a differently-gated shop for one test. Always drops
 *  the 30s config cache, or the previous test's shop settings would decide this
 *  test's answer. */
function settings(overrides: Record<string, unknown>) {
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow(overrides));
  invalidateSyncConfig(SHOP);
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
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
  // The reverse direction re-reads the link it matched, for the watermark and
  // the last-synced quantity the delta is computed from.
  db.variantLink.findUnique.mockResolvedValue({
    id: "link-1",
    squareVariationId: "VAR1",
    lastSyncedQty: 5,
    lastLevelEventAt: null,
  });
  adminGraphqlMock.mockResolvedValue(
    jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
  );
  squareFetchMock.mockResolvedValue({});
  // The Square->Shopify SET path runs through the durable @idempotent runner
  // (B2b-2); its guarded begin/transition updateMany writes must match one row.
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  invalidateSyncConfig(SHOP);
});

// -----------------------------------------------------------------------
// The removal itself. These are the tests that fail if the global gate returns.
// -----------------------------------------------------------------------

describe("no deployment-wide env gate remains on the write paths", () => {
  it("getSyncConfig is enabled for a configured shop with the old variable absent", async () => {
    // tests/setup.ts deliberately sets nothing, so this is the real posture of
    // a fresh deployment: no INVENTORY_SYNC_WRITES_ENABLED anywhere.
    expect(process.env.INVENTORY_SYNC_WRITES_ENABLED).toBeUndefined();
    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
  });

  it("getSyncConfig stays enabled even with the old variable set to \"false\"", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    invalidateSyncConfig(SHOP);
    expect((await getSyncConfig(SHOP)).enabled).toBe(true);
  });

  it("the Square->Shopify push writes with the old variable set to \"false\"", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    invalidateSyncConfig(SHOP);

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).toHaveBeenCalled();
  });

  it("the Shopify->Square reverse adjustment writes with the old variable set to \"false\"", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    invalidateSyncConfig(SHOP);

    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-1", levelPayload());

    expect(squareFetchMock).toHaveBeenCalled();
  });

  it("reconcileInventory reaches the sync lock with the old variable set to \"false\"", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    invalidateSyncConfig(SHOP);
    // Returning before the lock was even attempted was the old gate's exact
    // signature, so reaching the lock is what proves the gate is gone. The
    // lock is failed deliberately to stop the run right there rather than
    // driving a full reconcile through mocks this file does not own.
    db.syncLock.create.mockRejectedValue(new Error("lock unavailable"));

    const result = await reconcileInventory(SHOP);

    expect(db.syncLock.create).toHaveBeenCalled();
    expect(result.status).toBe("busy");
  });
});

// -----------------------------------------------------------------------
// The gates that DID survive. Each one must still stop every outbound write.
// -----------------------------------------------------------------------

describe("the per-shop toggle still blocks every outbound write", () => {
  beforeEach(() => {
    settings({ inventorySyncEnabled: false });
  });

  it("folds into getSyncConfig().enabled", async () => {
    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
  });

  it("Square->Shopify push writes nothing (no Shopify call, no link read)", async () => {
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    // The write path never even queries the links it would push.
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("Shopify->Square reverse adjustment writes nothing (no Square call, no link read)", async () => {
    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-1", levelPayload());

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.findFirst).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("the Square count-event router writes nothing under SQUARE authority", async () => {
    await handleSquareCountEvent(SHOP, "evt-1", [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
  });

  it("the Square count-event router writes nothing under SHOPIFY authority", async () => {
    settings({ inventorySyncEnabled: false, inventoryAuthority: "SHOPIFY" });

    await handleSquareCountEvent(SHOP, "evt-1", [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
  });

  it("reconciliation refuses: returns not_configured and writes nothing", async () => {
    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "not_configured", pushed: 0, errors: 0 });
    // The sync lock IS taken and released around the refusal — reconcile
    // serializes itself before it reads config, which is why the lock is not
    // evidence of a write. These are: nothing left the app for either
    // platform, and no link watermark moved.
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });
});

describe("an incomplete location pair still blocks every outbound write", () => {
  it("a missing Square location disables the config and refuses the reconcile", async () => {
    settings({ squareSyncLocationId: null });

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "not_configured", pushed: 0, errors: 0 });
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });

  it("a missing Shopify location disables the config and refuses the reconcile", async () => {
    settings({ shopifyLocationGid: null });

    expect((await getSyncConfig(SHOP)).enabled).toBe(false);
    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "not_configured", pushed: 0, errors: 0 });
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });

  it("the baseline-confirm path (allowUnenabled) cannot smuggle a write past an unmapped pair", async () => {
    // allowUnenabled bypasses the TOGGLE, deliberately: confirming a baseline
    // is what unlocks it. It does NOT bypass the mapping, because a write with
    // no destination location has nowhere to land.
    settings({ squareSyncLocationId: null, inventorySyncEnabled: false });

    const result = await reconcileInventory(SHOP, { allowUnenabled: true });

    expect(result).toEqual({ status: "not_configured", pushed: 0, errors: 0 });
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });
});

describe("the granted write scopes still block the direction they cover", () => {
  it("no Shopify write_inventory: the Square->Shopify push issues no Shopify mutation", async () => {
    settings({ shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE });

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    // Refused LOUDLY: a sync that silently stops syncing is indistinguishable
    // from one with nothing to do (see tests/shopify-write-scope-gate.test.ts).
    expect(db.syncEvent.create).toHaveBeenCalled();
  });

  it("no Square INVENTORY_WRITE: the Shopify->Square reverse direction issues no Square call", async () => {
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: SCOPES_WITHOUT_INVENTORY_WRITE,
    });
    invalidateSyncConfig(SHOP);

    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-1", levelPayload());

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------
// The OPERATOR suspension. This is the containment lever the runbook points
// at, and it exists because none of the gates above stop the durable
// RECONCILE_INVENTORY baseline job: that job calls reconcileInventory with
// allowUnenabled, which skips the merchant's toggle entirely. Before this
// column, an operator running the runbook's "UPDATE ShopSettings SET
// inventorySyncEnabled = false" had every already-queued baseline keep pushing
// stock into merchant stores while believing writes were stopped.
//
// The onboarding test in this block is the other half of the contract: the
// first baseline of a shop that has never had sync on MUST still run.
// -----------------------------------------------------------------------

describe("the operator suspension stops the paths the merchant toggle cannot", () => {
  const SUSPENDED_AT = new Date("2026-07-24T12:00:00Z");

  it("folds into getSyncConfig().enabled for the live webhook paths", async () => {
    settings({ inventorySyncSuspendedAt: SUSPENDED_AT });

    const config = await getSyncConfig(SHOP);

    // `enabled` is all the live webhook paths read. The baseline path does not
    // read this config at all — it reads the settings row directly, because
    // the config is cached for 30s and a containment check must not answer
    // from a snapshot taken before the hold (pinned two tests down).
    expect(config.enabled).toBe(false);
  });

  it("stops the baseline-confirm path (allowUnenabled) before the sync lock", async () => {
    // THE regression test. This is the exact shape of a job sitting in the
    // queue when containment is thrown: a shop the merchant confirmed, with
    // the toggle still off because the baseline is what turns it on. Every
    // merchant-owned gate says "go".
    settings({
      inventorySyncEnabled: false,
      inventorySyncSuspendedAt: SUSPENDED_AT,
    });

    const result = await reconcileInventory(SHOP, { allowUnenabled: true });

    expect(result).toEqual({ status: "suspended", pushed: 0, errors: 0 });
    // Refused BEFORE the lock, so a suspended shop cannot leave a lock behind
    // that blocks the run it is entitled to once the hold is cleared.
    expect(db.syncLock.create).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
  });

  it("refuses even when the 30s config cache still says the shop is running", async () => {
    // The operator's UPDATE lands in the database only — no application code
    // writes inventorySyncSuspendedAt, so nothing calls invalidateSyncConfig
    // when the hold is thrown. The worker shares this process's config cache
    // with the webhook paths, which keep the entry warm during an inventory
    // incident, so a baseline claimed inside the TTL would read a config
    // snapshot taken BEFORE the hold. The suspension check must therefore
    // never answer from that cache.
    await getSyncConfig(SHOP); // warm the cache with the unsuspended row

    // The hold. Deliberately not settings(): that helper invalidates the
    // cache, which is exactly the step an operator's SQL never performs.
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({
        inventorySyncEnabled: false,
        inventorySyncSuspendedAt: SUSPENDED_AT,
      }),
    );

    const result = await reconcileInventory(SHOP, { allowUnenabled: true });

    expect(result).toEqual({ status: "suspended", pushed: 0, errors: 0 });
    expect(db.syncLock.create).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("reports busy, never throws, when the suspension read itself fails", async () => {
    // reconcileInventory is documented as never throwing and is fired detached
    // (Settings' enable toggle), and a raw Prisma error that escaped here
    // would be written to SyncJob.lastError and rendered in the merchant's
    // banner. A failed read also cannot prove there is NO hold, so the answer
    // must be one no caller treats as a clean run: busy, no lock, no writes.
    db.shopSettings.findUnique.mockRejectedValueOnce(new Error("pool exhausted"));

    const result = await reconcileInventory(SHOP, { allowUnenabled: true });

    expect(result).toEqual({ status: "busy", pushed: 0, errors: 0 });
    expect(db.syncLock.create).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("stops the enabled reconcile the scheduled drain runs", async () => {
    settings({ inventorySyncSuspendedAt: SUSPENDED_AT });

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "suspended", pushed: 0, errors: 0 });
    expect(db.syncLock.create).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("stops the live Square->Shopify push", async () => {
    settings({ inventorySyncSuspendedAt: SUSPENDED_AT });

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("stops the live Shopify->Square reverse adjustment", async () => {
    settings({ inventorySyncSuspendedAt: SUSPENDED_AT });

    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-1", levelPayload());

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("does NOT block a first baseline on a shop that has never had sync on", async () => {
    // Onboarding, and the reason the suspension had to be a column of its own
    // rather than a re-check of inventorySyncEnabled. No hold, toggle off, no
    // baseline yet: this run is exactly what unlocks the toggle, and it has to
    // reach the engine. Reaching the lock is the proof (the lock is failed
    // deliberately so the run stops there instead of driving a full reconcile
    // through mocks this file does not own).
    settings({
      inventorySyncEnabled: false,
      baselineConfirmedAt: null,
      inventorySyncSuspendedAt: null,
    });
    db.syncLock.create.mockRejectedValue(new Error("lock unavailable"));

    const result = await reconcileInventory(SHOP, { allowUnenabled: true });

    expect(db.syncLock.create).toHaveBeenCalled();
    expect(result.status).toBe("busy");
  });
});

describe("read-only preview stays available behind every gate", () => {
  it("previewReconciliation still returns a diff for a suspended shop", async () => {
    // An operator hold stops WRITES. A merchant may still look at the diff,
    // the same rule the removed global gate followed.
    db.variantLink.findMany.mockResolvedValue([]);
    settings({ inventorySyncSuspendedAt: new Date("2026-07-24T12:00:00Z") });

    const preview = await previewReconciliation(SHOP);

    expect(preview).not.toBeNull();
    expect(preview?.total).toBe(0);
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("previewReconciliation still returns a diff for a shop with sync toggled off", async () => {
    // Empty links keeps the preview to a single early return (no provider
    // reads), which is all this needs to prove: the toggle does not gate it.
    db.variantLink.findMany.mockResolvedValue([]);
    settings({ inventorySyncEnabled: false });

    const preview = await previewReconciliation(SHOP);

    expect(preview).not.toBeNull();
    expect(preview?.total).toBe(0);
    expect(preview?.confirmToken).toBeTruthy();
    // Reading is not writing: no inventory mutation left the app.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });
});
