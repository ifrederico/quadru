import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { SHOPIFY_PCD_PENDING_PREFIX } from "../app/.server/analytics/pcd-marker";
import {
  getShopSettings,
  setAutoLinkEnabled,
  setBaselineConfirmed,
  setInventoryAuthority,
  setInventorySyncEnabled,
  setShopifyGrantedScopes,
  setShopifyGrantedScopesIfNewer,
  setSyncLocationPair,
} from "../app/.server/shop-settings";

const db = prisma as unknown as PrismaMock;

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
};

describe("shop settings", () => {
  it("defaults every preference for a shop without a row", async () => {
    await expect(getShopSettings("shop.example")).resolves.toEqual({
      autoRefreshEnabled: true,
      autoLinkEnabled: true,
      analyticsRangePreset: "last-30",
      analyticsRangeStart: null,
      analyticsRangeEnd: null,
      squareSyncLocationId: null,
      shopifyLocationGid: null,
      inventorySyncEnabled: false,
      // A shop with no row yet reads the column's default, so "never opened
      // Settings" and "opened Settings and changed nothing" are the same
      // store to every consumer.
      inventoryAuthority: "SHOPIFY",
      // Same story: no baseline until the merchant confirms one.
      baselineConfirmedAt: null,
      inventorySyncSuspendedAt: null,
      // Never recorded, which every consumer reads as NOT granted: an
      // unknown Shopify grant may not authorize an inventory write.
      shopifyGrantedScopes: null,
      shopifyScopesCheckedAt: null,
    });
  });

  it("returns every persisted preference", async () => {
    db.shopSettings.findUnique.mockResolvedValueOnce({
      autoRefreshEnabled: false,
      autoLinkEnabled: false,
      analyticsRangePreset: "custom",
      analyticsRangeStart: "2026-07-01",
      analyticsRangeEnd: "2026-07-10",
      squareSyncLocationId: "SQ_LOC_1",
      shopifyLocationGid: "gid://shopify/Location/1",
      inventorySyncEnabled: true,
      inventoryAuthority: "SHOPIFY",
      baselineConfirmedAt: new Date("2026-07-18T00:00:00Z"),
      // A shop an operator has suspended (docs/deployment.md). Given a real
      // timestamp rather than null so the read path is proven to SURFACE the
      // hold: every write gate downstream refuses on this value, and a column
      // silently dropped in the select would read as "running" instead.
      inventorySyncSuspendedAt: new Date("2026-07-20T00:00:00Z"),
      shopifyGrantedScopes: "read_products,write_inventory",
      shopifyScopesCheckedAt: new Date("2026-07-19T00:00:00Z"),
    });

    await expect(getShopSettings("shop.example")).resolves.toEqual({
      autoRefreshEnabled: false,
      autoLinkEnabled: false,
      analyticsRangePreset: "custom",
      analyticsRangeStart: "2026-07-01",
      analyticsRangeEnd: "2026-07-10",
      squareSyncLocationId: "SQ_LOC_1",
      shopifyLocationGid: "gid://shopify/Location/1",
      inventorySyncEnabled: true,
      inventoryAuthority: "SHOPIFY",
      baselineConfirmedAt: new Date("2026-07-18T00:00:00Z"),
      inventorySyncSuspendedAt: new Date("2026-07-20T00:00:00Z"),
      shopifyGrantedScopes: "read_products,write_inventory",
      shopifyScopesCheckedAt: new Date("2026-07-19T00:00:00Z"),
    });
  });

  it("persists the Shopify grant as Shopify reports it, with a checked-at stamp", async () => {
    // The webhook hot path reads this column instead of calling the Admin API,
    // so the stored string has to survive a round trip unchanged.
    await setShopifyGrantedScopes("shop.example", [
      "read_products",
      "write_inventory",
    ]);

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: "shop.example" },
        update: expect.objectContaining({
          shopifyGrantedScopes: "read_products,write_inventory",
          shopifyScopesCheckedAt: expect.any(Date),
        }),
      }),
    );
  });

  // The Analytics page renders a calm "Shopify is still approving order-data
  // access, nothing needs doing here" banner off a marker on
  // AnalyticsSourceState.lastError. That marker is a verdict about a PAST
  // order probe, taken under whatever scopes were granted at the time, so any
  // change to the grant retires it.
  //
  // The hole it closes: a shop that loses read_orders and re-grants it inside
  // the 24h re-probe window comes back with the scope present AND the marker
  // still fresh — so the loader restores the false banner, and the same
  // freshness suppresses the automatic ingest that would re-probe and correct
  // it. The ingest-side clear does not help, because it only runs if a pass
  // runs. The grant change is the deterministic signal.
  describe("the PCD marker follows the grant", () => {
    const PCD_CLEAR = {
      where: {
        shop: "shop.example",
        source: "SHOPIFY",
        lastError: { startsWith: SHOPIFY_PCD_PENDING_PREFIX },
      },
      data: { lastError: null },
    };

    it("clears the marker when the persisted grant changes", async () => {
      db.shopSettings.findUnique.mockResolvedValueOnce({
        shopifyGrantedScopes: "read_products",
      });

      await setShopifyGrantedScopes("shop.example", [
        "read_products",
        "read_orders",
      ]);

      // Scoped to the PCD prefix and to SHOPIFY: a REAL ingest error still
      // needs its banner, and Square has no such state at all.
      expect(db.analyticsSourceState.updateMany).toHaveBeenCalledWith(PCD_CLEAR);
    });

    it("leaves the marker alone when the same grant is re-persisted", async () => {
      // A genuinely pending shop re-verifies its unchanged grant every 12
      // hours (SHOPIFY_SCOPES_MAX_AGE_MS). Clearing then would make the
      // banner flicker off and back on for a shop whose situation has not
      // changed at all.
      db.shopSettings.findUnique.mockResolvedValueOnce({
        shopifyGrantedScopes: "read_products,read_orders",
      });

      await setShopifyGrantedScopes("shop.example", [
        "read_products",
        "read_orders",
      ]);

      expect(db.analyticsSourceState.updateMany).not.toHaveBeenCalled();
    });

    it("clears the marker when a scopes_update delivery changes the grant", async () => {
      db.shopSettings.findUnique.mockResolvedValueOnce({
        shopifyGrantedScopes: "read_products",
      });

      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products", "read_orders"],
          new Date("2026-07-20T00:00:00.000Z"),
        ),
      ).resolves.toBe(true);

      expect(db.analyticsSourceState.updateMany).toHaveBeenCalledWith(PCD_CLEAR);
    });

    it("leaves the marker alone when a delivery repeats the stored grant", async () => {
      db.shopSettings.findUnique.mockResolvedValueOnce({
        shopifyGrantedScopes: "read_products,read_orders",
      });

      await setShopifyGrantedScopesIfNewer(
        "shop.example",
        ["read_products", "read_orders"],
        new Date("2026-07-20T00:00:00.000Z"),
      );

      expect(db.analyticsSourceState.updateMany).not.toHaveBeenCalled();
    });

    it("leaves the marker alone when a stale delivery is declined", async () => {
      // Nothing was persisted, so nothing was invalidated.
      db.shopSettings.findUnique.mockResolvedValueOnce({
        shopifyGrantedScopes: "read_products",
      });
      db.shopSettings.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products", "read_orders"],
          new Date("2026-07-20T00:00:00.000Z"),
        ),
      ).resolves.toBe(false);

      expect(db.analyticsSourceState.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("setShopifyGrantedScopesIfNewer", () => {
    const OBSERVED_AT = new Date("2026-07-20T00:00:00.000Z");

    it("applies a grant that is newer than the stored observation", async () => {
      db.shopSettings.updateMany.mockResolvedValueOnce({ count: 1 });

      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products"],
          OBSERVED_AT,
        ),
      ).resolves.toBe(true);

      // The trigger time is BOTH the guard and the stored checked-at, so the
      // comparison stays monotonic across deliveries instead of mixing event
      // time with receipt time.
      expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
        where: {
          shop: "shop.example",
          OR: [
            { shopifyScopesCheckedAt: null },
            { shopifyScopesCheckedAt: { lt: OBSERVED_AT } },
          ],
        },
        data: {
          shopifyGrantedScopes: "read_products",
          shopifyScopesCheckedAt: OBSERVED_AT,
        },
      });
    });

    it("declines a stale retry that would restore revoked scopes", async () => {
      // Shopify retries a failed delivery eight times over four hours with the
      // ORIGINAL payload, so a grant can land after the revoke that superseded
      // it. This column gates the inventory write hot path — re-persisting the
      // wider set would re-authorize writes the merchant just took away.
      db.shopSettings.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products", "write_inventory"],
          OBSERVED_AT,
        ),
      ).resolves.toBe(false);
      expect(db.shopSettings.create).not.toHaveBeenCalled();
    });

    it("ensures the row exists outside the transaction, without a throwable create", async () => {
      // A first-sighting shop gets a blank row via createMany+skipDuplicates
      // BEFORE the transaction opens: a unique violation raised inside an open
      // Postgres transaction aborts the whole transaction, so the old
      // create-catch-retry dance cannot share one with the session write. The
      // blank row's null checked-at then always accepts the guarded update.
      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products"],
          OBSERVED_AT,
        ),
      ).resolves.toBe(true);
      expect(db.shopSettings.createMany).toHaveBeenCalledWith({
        data: [{ shop: "shop.example" }],
        skipDuplicates: true,
      });
      expect(db.shopSettings.create).not.toHaveBeenCalled();
    });

    it("writes Session.scope inside the same decision when the observation is applied", async () => {
      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products"],
          OBSERVED_AT,
          "session-1",
        ),
      ).resolves.toBe(true);
      // updateMany, not update: a concurrent teardown can have deleted the
      // session row, and a missing session must not roll back the settings
      // decision.
      expect(db.session.updateMany).toHaveBeenCalledWith({
        where: { id: "session-1" },
        data: { scope: "read_products" },
      });
    });

    it("never touches Session.scope when the delivery loses the recency race", async () => {
      // The interleaving this forbids: old delivery loses the settings race to
      // a newer one, then overwrites Session.scope anyway — restoring a
      // revoked, wider grant onto the library's re-auth signal.
      db.shopSettings.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        setShopifyGrantedScopesIfNewer(
          "shop.example",
          ["read_products", "write_inventory"],
          OBSERVED_AT,
          "session-1",
        ),
      ).resolves.toBe(false);
      expect(db.session.updateMany).not.toHaveBeenCalled();
    });
  });

  it("updates auto-link without changing other preferences", async () => {
    db.shopSettings.upsert.mockResolvedValueOnce({
      autoRefreshEnabled: true,
      autoLinkEnabled: false,
      analyticsRangePreset: "last-30",
      analyticsRangeStart: null,
      analyticsRangeEnd: null,
      squareSyncLocationId: null,
      shopifyLocationGid: null,
      inventorySyncEnabled: false,
    });

    // A setter answers with the SAME shape getShopSettings does — including
    // the resolved authority — so a caller cannot read one meaning from the
    // read path and another from the write path.
    await expect(setAutoLinkEnabled("shop.example", false)).resolves.toEqual({
      autoRefreshEnabled: true,
      autoLinkEnabled: false,
      analyticsRangePreset: "last-30",
      analyticsRangeStart: null,
      analyticsRangeEnd: null,
      squareSyncLocationId: null,
      shopifyLocationGid: null,
      inventorySyncEnabled: false,
      inventoryAuthority: "SHOPIFY",
      baselineConfirmedAt: null,
      inventorySyncSuspendedAt: null,
      shopifyGrantedScopes: null,
      shopifyScopesCheckedAt: null,
    });
    expect(db.shopSettings.upsert).toHaveBeenCalledWith({
      where: { shop: "shop.example" },
      create: { shop: "shop.example", autoLinkEnabled: false },
      update: { autoLinkEnabled: false },
      select: SHOP_SETTINGS_SELECT,
    });
  });

  // The location pair, sync toggle, and reviewed baseline are one atomic
  // configuration transition.
  it("links both locations atomically and turns sync off", async () => {
    await setSyncLocationPair("shop.example", {
      squareSyncLocationId: "SQ_LOC_1",
      shopifyLocationGid: "gid://shopify/Location/1",
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith({
      where: { shop: "shop.example" },
      create: {
        shop: "shop.example",
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      update: {
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      select: SHOP_SETTINGS_SELECT,
    });
  });

  it("unlinks both locations in the same atomic statement", async () => {
    await setSyncLocationPair("shop.example", null);

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith({
      where: { shop: "shop.example" },
      create: {
        shop: "shop.example",
        squareSyncLocationId: null,
        shopifyLocationGid: null,
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      update: {
        squareSyncLocationId: null,
        shopifyLocationGid: null,
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      select: SHOP_SETTINGS_SELECT,
    });
  });

  it("cannot leave one location changed when the atomic write fails", async () => {
    db.shopSettings.upsert.mockRejectedValueOnce(new Error("write failed"));

    await expect(
      setSyncLocationPair("shop.example", {
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
      }),
    ).rejects.toThrow("write failed");

    // The old implementation made two independent upserts. There is now one
    // atomic statement, so no second partial write can commit, and no
    // interactive transaction can time out while waiting for a pool slot.
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
  });

  // The authority setter shares the location-pair helper's force-off rationale:
  // watermarks and ordering stamps are only meaningful for the regime they
  // were computed under.
  it("sets the source of truth and turns sync off", async () => {
    await setInventoryAuthority("shop.example", "SHOPIFY");
    expect(db.shopSettings.upsert).toHaveBeenCalledWith({
      where: { shop: "shop.example" },
      create: { shop: "shop.example", inventoryAuthority: "SHOPIFY" },
      update: {
        inventoryAuthority: "SHOPIFY",
        inventorySyncEnabled: false,
        baselineConfirmedAt: null,
      },
      select: SHOP_SETTINGS_SELECT,
    });
  });

  // The stamp is a COMPARE-AND-SET, not a blind write. The reconcile that earns
  // it runs for minutes as a durable job, and the two setters above clear
  // baselineConfirmedAt precisely because a baseline is only meaningful for the
  // regime it was computed under. A bare upsert re-confirmed a baseline the
  // merchant had already invalidated by changing settings mid-run, and since
  // the enable gate only asks whether the column is non-null, that unlocked
  // sync for a regime nobody reviewed.
  it("stamps the confirmed baseline only for the regime that was reviewed", async () => {
    await setBaselineConfirmed("shop.example", {
      inventoryAuthority: "SQUARE",
      squareSyncLocationId: "SQ_LOC_1",
      shopifyLocationGid: "gid://shopify/Location/1",
    });

    expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
      where: {
        shop: "shop.example",
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
        inventoryAuthority: "SQUARE",
      },
      data: { baselineConfirmedAt: expect.any(Date) },
    });
    // No create branch, deliberately: the mapped location pair lives on this
    // same row, so a shop with no settings row cannot reach a completed
    // reconcile in the first place, and an upsert here would conjure a
    // confirmed baseline for a shop that mapped nothing.
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("reads a null authority column as the SHOPIFY default, the way every other consumer does", async () => {
    // resolveInventoryAuthority treats anything that isn't an explicit SQUARE
    // as SHOPIFY, nulls included, and assertReviewedContextUnchanged compares
    // that resolved value. Matching the raw string here would read a null
    // column as drift and dead-letter a baseline that never left its regime.
    await setBaselineConfirmed("shop.example", {
      inventoryAuthority: "SHOPIFY",
      squareSyncLocationId: "SQ_LOC_1",
      shopifyLocationGid: "gid://shopify/Location/1",
    });

    expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
      where: {
        shop: "shop.example",
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
        OR: [
          { inventoryAuthority: null },
          { inventoryAuthority: { not: "SQUARE" } },
        ],
      },
      data: { baselineConfirmedAt: expect.any(Date) },
    });
  });

  it("stamps nothing when the shop left the reviewed regime while the baseline ran", async () => {
    db.shopSettings.updateMany.mockResolvedValueOnce({ count: 0 });

    // Zero rows IS the race, and the caller (reconcile-job.ts) fails the job
    // terminally on it rather than confirming a baseline nobody reviewed.
    await expect(
      setBaselineConfirmed("shop.example", {
        inventoryAuthority: "SQUARE",
        squareSyncLocationId: "SQ_LOC_1",
        shopifyLocationGid: "gid://shopify/Location/1",
      }),
    ).resolves.toBe(0);
  });

  it("sets the master inventory sync toggle", async () => {
    await setInventorySyncEnabled("shop.example", true);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith({
      where: { shop: "shop.example" },
      create: { shop: "shop.example", inventorySyncEnabled: true },
      update: { inventorySyncEnabled: true },
      select: SHOP_SETTINGS_SELECT,
    });
  });
});
