import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
// The module imports shopify.server (for unauthenticated.admin) and the sync
// engine at module scope; every test here injects the read/repair ports, so the
// real admin client and platform reads are never reached. Mock shopify.server
// so nothing tries to build a real Admin client.
vi.mock("../app/shopify.server", () => ({
  unauthenticated: { admin: vi.fn() },
}));
// The catalog-refresh side effect is a spy: the point of the autoRefreshEnabled
// tests below is whether a durable trigger is written AT ALL for a given shop.
vi.mock("../app/.server/square/refresh", () => ({
  scheduleDeltaRefresh: vi.fn(async () => {}),
}));
// PARTIAL mock: every other export (getSyncConfig, the preview planners,
// fetchShopifyAvailableAtLocation) stays real, so the tests above that lean on
// the module's actual behaviour are untouched. Only reconcileInventory is
// replaced, because the DEFAULT repair port is the thing under test — its
// options argument is the consent gate, and injecting deps.reconcile would
// bypass the very line that carries it. Hoisted for the same reason as the
// other factories here: vi.mock is lifted above ordinary top-level statements.
const { reconcileInventoryMock } = vi.hoisted(() => ({
  reconcileInventoryMock: vi.fn(),
}));
vi.mock("../app/.server/shopify/inventory-sync", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/shopify/inventory-sync")
    >();
  return { ...actual, reconcileInventory: reconcileInventoryMock };
});

import prisma from "../app/db.server";
import { scheduleDeltaRefresh } from "../app/.server/square/refresh";
import {
  RECONCILIATION_INTERVAL_MS,
  detectInventoryDrift,
  drainDueReconciliations,
  runShopReconciliation,
  scheduleCatalogRefreshIfAutoRefreshEnabled,
  type InventoryDriftReport,
} from "../app/.server/reconciliation-schedule";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

function mappedConfig(authority: "SQUARE" | "SHOPIFY" = "SQUARE") {
  return {
    // Drift DETECTION is read-only, which is also why no operator hold applies
    // here: the suspension is folded into `enabled` for the write paths and is
    // deliberately not a field of its own (see SyncConfig).
    enabled: false,
    authority,
    squareLocationId: "LOC-SQ",
    shopifyLocationGid: "gid://shopify/Location/1",
    canWriteSquareInventory: true,
    canWriteShopifyInventory: true,
  };
}

function scheduleRow(shop: string, runAfter: Date) {
  return { shop, runAfter, createdAt: new Date(), updatedAt: new Date() };
}

// -----------------------------------------------------------------------
// detectInventoryDrift — strictly read-only
// -----------------------------------------------------------------------

describe("detectInventoryDrift — read-only drift detection", () => {
  it("counts change / in_sync / skipped from the mapped-location reads, writing nothing", async () => {
    db.variantLink.findMany.mockResolvedValue([
      { id: "L1", squareVariationId: "V1", inventoryItemId: "II1" },
      { id: "L2", squareVariationId: "V2", inventoryItemId: "II2" },
      { id: "L3", squareVariationId: "V3", inventoryItemId: "II3" },
    ]);

    const report = await detectInventoryDrift(SHOP, {
      syncEnabled: async () => true,
      getConfig: async () => mappedConfig("SQUARE"),
      loadAdmin: async () => ({ admin: {} as never }),
      // Square is authoritative: L1 differs (10 vs 4 → change), L2 agrees
      // (7 vs 7 → in_sync), L3 has no Square count (→ skipped).
      fetchSquareCounts: async () =>
        new Map([
          ["V1", new Map([["LOC-SQ", 10]])],
          ["V2", new Map([["LOC-SQ", 7]])],
        ]),
      fetchShopifyAvailable: async () =>
        new Map([
          ["II1", 4],
          ["II2", 7],
          ["II3", 99],
        ]),
    });

    expect(report).toEqual<InventoryDriftReport>({
      applicable: true,
      total: 3,
      drift: 1,
      inSync: 1,
      skipped: 1,
      unsupportedFractional: 0,
    });
    // No writes of any kind on the read-only path.
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).not.toHaveBeenCalled();
    expect(db.syncLock.create).not.toHaveBeenCalled();
  });

  it("returns not-applicable when no mapped location pair", async () => {
    const report = await detectInventoryDrift(SHOP, {
      syncEnabled: async () => true,
      getConfig: async () => ({ ...mappedConfig(), squareLocationId: null }),
    });
    expect(report.applicable).toBe(false);
    // Never even reads the links when there is nothing to compare.
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
  });

  it("reads NOTHING from either platform when the merchant has inventory sync switched off", async () => {
    const getConfig = vi.fn();
    const fetchSquareCounts = vi.fn();
    const fetchShopifyAvailable = vi.fn();

    const report = await detectInventoryDrift(SHOP, {
      // The merchant's own toggle, read separately from SyncConfig.enabled so
      // read-only detection is never silenced by a write-side gate.
      syncEnabled: async () => false,
      getConfig,
      fetchSquareCounts,
      fetchShopifyAvailable,
    });

    expect(report.applicable).toBe(false);
    // No config resolution, no link read, and — the point — no platform reads:
    // a disabled feature must not spend the merchant's API budget every cycle.
    expect(getConfig).not.toHaveBeenCalled();
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
    expect(fetchSquareCounts).not.toHaveBeenCalled();
    expect(fetchShopifyAvailable).not.toHaveBeenCalled();
  });

  it("returns total 0 (applicable) when there are no linked variants", async () => {
    db.variantLink.findMany.mockResolvedValue([]);
    const report = await detectInventoryDrift(SHOP, {
      syncEnabled: async () => true,
      getConfig: async () => mappedConfig(),
    });
    expect(report).toEqual({
      applicable: true,
      total: 0,
      drift: 0,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
    });
  });

  it("does not count a fractional-capable variation as drift (P1-5 guard)", async () => {
    db.variantLink.findMany.mockResolvedValue([
      { id: "L1", squareVariationId: "V1", inventoryItemId: "II1" },
    ]);
    // Cached measurement precision > 0: the unit permits fractional counts, so
    // the variation is UNSUPPORTED_FRACTIONAL_INVENTORY even though today's
    // count is whole. Without the precision lookup this would be classified
    // SUPPORTED and reported as ordinary drift, which is what would invite a
    // rounded repair once inventory writes are re-enabled.
    db.squareVariation.findMany.mockResolvedValue([
      { squareVariationId: "V1", measurementPrecision: 2 },
    ]);

    const report = await detectInventoryDrift(SHOP, {
      syncEnabled: async () => true,
      getConfig: async () => mappedConfig("SQUARE"),
      loadAdmin: async () => ({ admin: {} as never }),
      // Quantities disagree (10 vs 4) — identical to the drift case above.
      fetchSquareCounts: async () =>
        new Map([["V1", new Map([["LOC-SQ", 10]])]]),
      fetchShopifyAvailable: async () => new Map([["II1", 4]]),
    });

    expect(report.drift).toBe(0);
    // Counted as BLOCKED, not as "the authoritative side had nothing to say":
    // the schedule row and the merchant-facing preview bucket the same plan the
    // same way, so a fractional link cannot read as an ordinary skip here and as
    // unsupported there.
    expect(report.unsupportedFractional).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.total).toBe(1);
  });

  it("counts only ACTIVE links, so a tombstoned pair cannot inflate the report (P1-4.3)", async () => {
    // The row set the shop actually has: one live pair that disagrees, and one
    // the P1-4 tombstone already retired. Reading through the WHERE clause
    // rather than a fixed resolved value is the point of this test: the gated
    // repair re-filters ACTIVE, so a tombstoned link counted here would be
    // drift no repair could ever clear.
    const rows = [
      {
        id: "L1",
        status: "ACTIVE",
        squareVariationId: "V1",
        inventoryItemId: "II1",
      },
      {
        id: "L2",
        status: "SOURCE_DELETED",
        squareVariationId: "V2",
        inventoryItemId: "II2",
      },
    ];
    db.variantLink.findMany.mockImplementation(
      async ({ where }: { where: { status?: string } }) =>
        rows.filter((row) => !where.status || row.status === where.status),
    );

    const report = await detectInventoryDrift(SHOP, {
      syncEnabled: async () => true,
      getConfig: async () => mappedConfig("SQUARE"),
      loadAdmin: async () => ({ admin: {} as never }),
      // Both pairs disagree. Only the ACTIVE one may reach the report.
      fetchSquareCounts: async () =>
        new Map([
          ["V1", new Map([["LOC-SQ", 10]])],
          ["V2", new Map([["LOC-SQ", 10]])],
        ]),
      fetchShopifyAvailable: async () =>
        new Map([
          ["II1", 4],
          ["II2", 4],
        ]),
    });

    expect(report.total).toBe(1);
    expect(report.drift).toBe(1);
    expect(db.variantLink.findMany.mock.calls[0][0].where).toMatchObject({
      shop: SHOP,
      status: "ACTIVE",
      // Baselined only: an unreviewed link is invisible to the timer, on both
      // the detection and the repair side.
      lastSyncedQty: { not: null },
    });
  });
});

// -----------------------------------------------------------------------
// runShopReconciliation — catalog repair + read-only detect + gated repair
// -----------------------------------------------------------------------

describe("runShopReconciliation", () => {
  const report = (drift: number, total = drift): InventoryDriftReport => ({
    applicable: true,
    total,
    drift,
    inSync: total - drift,
    skipped: 0,
    unsupportedFractional: 0,
  });

  it("always schedules the catalog refresh, even before inventory detection", async () => {
    const scheduleCatalogRefresh = vi.fn(async () => {});
    await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh,
      detectDrift: async () => report(0, 0),
    });
    expect(scheduleCatalogRefresh).toHaveBeenCalledWith(SHOP);
  });

  for (const decision of ["denied", "unverified"] as const) {
    it(`does no provider work when billing is ${decision}`, async () => {
      const scheduleCatalogRefresh = vi.fn(async () => {});
      const detectDrift = vi.fn(async () => report(2));
      const reconcile = vi.fn();

      const result = await runShopReconciliation(SHOP, {
        billingDecision: async () => decision,
        scheduleCatalogRefresh,
        detectDrift,
        reconcile,
        log: () => {},
      });

      expect(result.status).toBe(`billing_${decision}`);
      expect(scheduleCatalogRefresh).not.toHaveBeenCalled();
      expect(detectDrift).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
    });
  }

  it("reports, and does not write, when the gated reconcile refuses the shop", async () => {
    // The drain owns no gate of its own: every surviving one (per-shop toggle,
    // mapped location pair, granted scopes, sync lock) lives inside
    // reconcileInventory. A refused repair must still be RECORDED, because a
    // silently-skipped shop and an in-sync shop look identical on the row.
    const reconcile = vi.fn(async () => ({
      status: "not_configured" as const,
      pushed: 0,
      errors: 0,
    }));
    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => report(3),
      reconcile,
      log: () => {},
    });
    expect(result.status).toBe("repair_not_configured");
    expect(result.drift).toBe(3);
    expect(result.pushed).toBe(0);
  });

  it("routes repair through the gated reconcile when drift exists", async () => {
    const reconcile = vi.fn(async () => ({
      status: "completed" as const,
      pushed: 3,
      errors: 0,
    }));
    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => report(3),
      reconcile,
    });
    expect(reconcile).toHaveBeenCalledWith(SHOP);
    expect(result.status).toBe("repair_completed");
    expect(result.pushed).toBe(3);
  });

  it("the DEFAULT repair port asks reconcileInventory for BASELINED links only", async () => {
    // No `reconcile` injected: injecting it is exactly what would hide the bug,
    // because the consent gate lives in the default port's options argument. An
    // unbaselined link (lastSyncedQty null) has never been covered by a
    // merchant-reviewed baseline, and the timer must not assert stock on one.
    reconcileInventoryMock.mockResolvedValue({
      status: "completed" as const,
      pushed: 1,
      errors: 0,
    });

    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => report(1),
      log: () => {},
    });

    expect(reconcileInventoryMock).toHaveBeenCalledWith(SHOP, {
      baselinedOnly: true,
    });
    expect(result.status).toBe("repair_completed");
  });

  it("reports in_sync and never reconciles when there is no drift", async () => {
    const reconcile = vi.fn();
    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => report(0, 5),
      reconcile,
    });
    expect(result.status).toBe("in_sync");
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("still attempts the catalog refresh when detection throws, and reports error", async () => {
    const scheduleCatalogRefresh = vi.fn(async () => {});
    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh,
      detectDrift: async () => {
        throw new Error("Shopify read failed");
      },
      log: () => {},
    });
    expect(scheduleCatalogRefresh).toHaveBeenCalledWith(SHOP);
    expect(result.status).toBe("error");
    expect(result.error).toContain("Shopify read failed");
  });

  it("records the HTTP status when detection throws a bare Response, not [object Response]", async () => {
    // The default detectDrift calls unauthenticated.admin(shop), which throws a
    // BARE Response when a shop's offline token cannot be refreshed. This result
    // is written to the schedule row's lastError, the only record a cycle
    // leaves, and String()ing a Response put the literal "[object Response]"
    // there — an operator could not tell an expired session from anything else.
    const result = await runShopReconciliation(SHOP, {
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => {
        throw new Response(undefined, {
          status: 500,
          statusText: "Internal Server Error",
        });
      },
      log: () => {},
    });
    expect(result.status).toBe("error");
    expect(result.error).not.toContain("[object Response]");
    expect(result.error).toBe("HTTP 500 Internal Server Error");
  });
});

// -----------------------------------------------------------------------
// autoRefreshEnabled — the operator kill switch, honoured by the timer too
// -----------------------------------------------------------------------

describe("periodic catalog refresh respects the autoRefreshEnabled kill switch", () => {
  // filterAutoRefreshEnabledShops selects the shops whose flag is FALSE and
  // excludes them, so this mock is "SHOP is quieted".
  function quiet(shop: string) {
    db.shopSettings.findMany.mockResolvedValue([{ shop }]);
  }

  it("writes no refresh trigger for a shop whose autoRefreshEnabled is false", async () => {
    quiet(SHOP);
    await scheduleCatalogRefreshIfAutoRefreshEnabled(SHOP);
    expect(scheduleDeltaRefresh).not.toHaveBeenCalled();
  });

  it("writes the refresh trigger for a shop whose flag is still on", async () => {
    db.shopSettings.findMany.mockResolvedValue([]); // nothing disabled
    await scheduleCatalogRefreshIfAutoRefreshEnabled(SHOP);
    expect(scheduleDeltaRefresh).toHaveBeenCalledWith(SHOP);
  });

  it("runShopReconciliation's DEFAULT catalog refresh triggers nothing for a quieted shop", async () => {
    quiet(SHOP);
    // No scheduleCatalogRefresh injected — this exercises the real default, the
    // path the 6-hourly drain actually takes.
    await runShopReconciliation(SHOP, {
      detectDrift: async () => ({
        applicable: false,
        total: 0,
        drift: 0,
        inSync: 0,
        skipped: 0,
        unsupportedFractional: 0,
      }),
      log: () => {},
    });
    expect(scheduleDeltaRefresh).not.toHaveBeenCalled();
  });

  it("a due tick for a quieted shop escalates to NO refresh at all (not even a full one)", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    db.reconciliationSchedule.findMany.mockResolvedValue([
      scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z")),
    ]);
    quiet(SHOP);

    // End-to-end through the drain, with only the inventory ports injected: the
    // catalog half runs for real. A shop with no catalogSyncedAt baseline would
    // otherwise escalate to a FULL catalog refresh — the heaviest Square load —
    // against the very shop the operator silenced.
    await drainDueReconciliations({
      now: () => now,
      detectDrift: async () => ({
        applicable: false,
        total: 0,
        drift: 0,
        inSync: 0,
        skipped: 0,
        unsupportedFractional: 0,
      }),
      log: () => {},
    });

    expect(scheduleDeltaRefresh).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.upsert).not.toHaveBeenCalled();
  });

  it("still runs the periodic refresh for a shop that is NOT quieted", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    db.reconciliationSchedule.findMany.mockResolvedValue([
      scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z")),
    ]);
    db.shopSettings.findMany.mockResolvedValue([]);

    await drainDueReconciliations({
      now: () => now,
      detectDrift: async () => ({
        applicable: false,
        total: 0,
        drift: 0,
        inSync: 0,
        skipped: 0,
        unsupportedFractional: 0,
      }),
      log: () => {},
    });

    expect(scheduleDeltaRefresh).toHaveBeenCalledWith(SHOP);
  });
});

// -----------------------------------------------------------------------
// drainDueReconciliations — durable, idempotent, resumable scheduling
// -----------------------------------------------------------------------

describe("drainDueReconciliations — scheduling", () => {
  it("seeds a create-only schedule row per connected shop (never resetting an existing one)", async () => {
    db.squareConnection.findMany.mockResolvedValue([
      { shop: "s1" },
      { shop: "s2" },
    ]);
    db.squareConnection.findUnique.mockImplementation(
      async ({ where }: { where: { shop: string } }) => ({
        shop: where.shop,
      }),
    );
    const now = new Date("2026-07-23T12:00:00Z");

    await drainDueReconciliations({
      now: () => now,
      runShop: async () => ({
        shop: "x",
        status: "in_sync",
        drift: 0,
      }),
    });

    expect(db.reconciliationSchedule.upsert).toHaveBeenCalledTimes(2);
    const first = db.reconciliationSchedule.upsert.mock.calls[0][0];
    expect(first.where).toEqual({ shop: "s1" });
    expect(first.create.runAfter).toEqual(now);
    // Empty update → an existing row's runAfter and last-run summary survive.
    expect(first.update).toEqual({});
  });

  it("does not recreate a schedule when the connection disappeared after the seed scan", async () => {
    db.squareConnection.findMany.mockResolvedValue([{ shop: SHOP }]);
    // disconnectSquareData won the lifecycle lock and deleted the connection
    // after findMany returned but before this candidate acquired the lock.
    db.squareConnection.findUnique.mockResolvedValue(null);

    await drainDueReconciliations({
      now: () => new Date("2026-07-23T12:00:00Z"),
      runShop: async () => ({
        shop: SHOP,
        status: "in_sync",
        drift: 0,
      }),
    });

    expect(db.reconciliationSchedule.upsert).not.toHaveBeenCalled();
  });

  it("claims a due tick by advancing runAfter under a guarded compare-and-set BEFORE running", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    const due = scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z"));
    db.reconciliationSchedule.findMany.mockResolvedValue([due]);

    const runShop = vi.fn(async () => ({
      shop: SHOP,
      status: "in_sync" as const,
      drift: 0,
    }));
    const summary = await drainDueReconciliations({
      now: () => now,
      runShop,
    });

    // The claim is guarded on the EXACT runAfter observed, and advances a full
    // interval so the tick can't fire again until next cycle.
    const claim = db.reconciliationSchedule.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({ shop: SHOP, runAfter: due.runAfter });
    expect(claim.data.runAfter).toEqual(
      new Date(now.getTime() + RECONCILIATION_INTERVAL_MS),
    );
    expect(runShop).toHaveBeenCalledWith(SHOP, expect.anything());
    expect(summary).toMatchObject({ due: 1, ran: 1 });
  });

  it("does NOT run a tick whose guarded claim was lost to a concurrent drain (idempotent)", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    db.reconciliationSchedule.findMany.mockResolvedValue([
      scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z")),
    ]);
    // A concurrent drain already claimed it → our guarded update matches 0 rows.
    db.reconciliationSchedule.updateMany.mockResolvedValue({ count: 0 });

    const runShop = vi.fn();
    const summary = await drainDueReconciliations({ now: () => now, runShop });

    expect(runShop).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ due: 1, ran: 0 });
  });

  it("returns a claimed tick without starting provider work when leadership is lost during the claim", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    const due = scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z"));
    db.reconciliationSchedule.findMany.mockResolvedValue([due]);
    let checks = 0;
    const runShop = vi.fn();

    const summary = await drainDueReconciliations({
      now: () => now,
      shouldContinue: () => {
        checks += 1;
        return checks < 4;
      },
      runShop,
    });

    expect(runShop).not.toHaveBeenCalled();
    expect(db.reconciliationSchedule.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        shop: SHOP,
        runAfter: new Date(now.getTime() + RECONCILIATION_INTERVAL_MS),
      },
      data: { runAfter: now },
    });
    expect(summary).toMatchObject({ due: 1, ran: 0 });
  });

  it("resumes a schedule left due by a prior process and records the observable result", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    // A row persisted by an earlier (crashed/restarted) process, still due.
    db.reconciliationSchedule.findMany.mockResolvedValue([
      scheduleRow(SHOP, new Date("2026-07-23T05:00:00Z")),
    ]);

    await drainDueReconciliations({
      now: () => now,
      runShop: async () => ({
        shop: SHOP,
        status: "repair_not_configured",
        drift: 4,
      }),
    });

    // Observable result is recorded on the row (guarded on shop only).
    const recordCalls = db.reconciliationSchedule.updateMany.mock
      .calls as Array<
      [{ where: Record<string, unknown>; data: Record<string, unknown> }]
    >;
    const record = recordCalls.find((call) => "lastStatus" in call[0].data);
    expect(record).toBeDefined();
    expect(record?.[0].where).toEqual({ shop: SHOP });
    expect(record?.[0].data).toMatchObject({
      lastRunAt: now,
      lastStatus: "repair_not_configured",
      lastDriftCount: 4,
      lastRepairPushed: null,
      lastError: null,
    });
  });

  it("skips a row that is not yet due", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    // findMany is the due filter (runAfter <= now); a not-due row simply isn't
    // returned. Model that here with an empty result and assert nothing runs.
    db.reconciliationSchedule.findMany.mockResolvedValue([]);
    const runShop = vi.fn();
    const summary = await drainDueReconciliations({ now: () => now, runShop });
    expect(runShop).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ due: 0, ran: 0 });
    // The due query is bounded by now.
    const where = db.reconciliationSchedule.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ runAfter: { lte: now } });
  });

  it("respects the surviving gates end-to-end: a due drift tick reports a refused repair, having written nothing", async () => {
    const now = new Date("2026-07-23T12:00:00Z");
    db.reconciliationSchedule.findMany.mockResolvedValue([
      scheduleRow(SHOP, new Date("2026-07-23T06:00:00Z")),
    ]);
    // What reconcileInventory returns for a shop whose per-shop toggle is off
    // or whose location pair is incomplete. The drain must not paper over it:
    // drift is real and unrepaired, and the row has to say so.
    const reconcile = vi.fn(async () => ({
      status: "not_configured" as const,
      pushed: 0,
      errors: 0,
    }));

    await drainDueReconciliations({
      now: () => now,
      // Real per-shop cycle, injected ports.
      scheduleCatalogRefresh: async () => {},
      detectDrift: async () => ({
        applicable: true,
        total: 2,
        drift: 2,
        inSync: 0,
        skipped: 0,
        unsupportedFractional: 0,
      }),
      reconcile,
      log: () => {},
    });

    const recordCalls = db.reconciliationSchedule.updateMany.mock
      .calls as Array<
      [{ where: Record<string, unknown>; data: Record<string, unknown> }]
    >;
    const record = recordCalls.find((call) => "lastStatus" in call[0].data);
    expect(record?.[0].data.lastStatus).toBe("repair_not_configured");
    expect(record?.[0].data.lastDriftCount).toBe(2);
    // The drain itself issued no inventory mutation of any kind.
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });
});
