import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// See tests/inventory-sync-push.test.ts for why these are vi.hoisted: the
// mock factories below reference them, and vi.mock factories are hoisted
// above ordinary top-level statements — a plain `const` here would still be
// in its temporal dead zone the first time a factory runs.
const {
  adminGraphqlMock,
  fetchInventoryByLocationMock,
  billingCheck,
  cachedBilling,
  pricingConfig,
} = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  fetchInventoryByLocationMock: vi.fn(),
  billingCheck: vi.fn(),
  cachedBilling: vi.fn(),
  pricingConfig: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));

// The App Pricing entitlement gate (mirrors tests/inventory-sync-config.test.ts).
// Defaulted to "gate switched off" in beforeEach so every pre-billing test in
// this file behaves exactly as it did before the gate existed.
vi.mock("../app/.server/shopify/app-pricing", () => ({
  checkShopifyBillingAccess: billingCheck,
  cachedShopifyBillingAccess: cachedBilling,
  shopifyAppPricingConfig: pricingConfig,
}));

vi.mock("../app/.server/square/inventory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/inventory")>();
  return { ...actual, fetchInventoryByLocation: fetchInventoryByLocationMock };
});

import prisma from "../app/db.server";
import {
  invalidateSyncConfig,
  reconcileInventory,
} from "../app/.server/shopify/inventory-sync";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`shop`)",
    { code: "P2002", clientVersion: "6.16.3" },
  );
}

function trackedResponse(ids: string[], tracked = true): Response {
  return jsonResponse({
    data: { nodes: ids.map((id) => ({ id, tracked })) },
  });
}

// The graphql mock serves two operations: the reconcile-time tracked lookup
// (answered as already-tracked by default) and the inventory pushes.
function pushCallsOf(mock: typeof adminGraphqlMock) {
  return mock.mock.calls.filter(([query]) =>
    (query as string).includes("QuadruInventorySetQuantities"),
  );
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  // The gate turned OFF (SHOPIFY_APP_PRICING_ENABLED unset) — the state every
  // test in this file except the billing block below runs under.
  pricingConfig.mockReset();
  pricingConfig.mockReturnValue(null);
  cachedBilling.mockReset();
  cachedBilling.mockReturnValue(null);
  billingCheck.mockReset();
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.squareConnection.findUnique.mockResolvedValue(null);
  fetchInventoryByLocationMock.mockResolvedValue(new Map());
  // The reconcile SET path now runs through the durable @idempotent runner
  // (B2b-2); its guarded begin/transition updateMany writes must match one row.
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  // mockImplementation (not mockResolvedValue) so a multi-batch test gets a
  // fresh Response per call — a Response's body can only be read once, and
  // mockResolvedValue would hand out the very same object on every call.
  adminGraphqlMock.mockImplementation(
    async (query: string, options?: { variables?: { ids?: string[] } }) =>
      query.includes("QuadruInventoryItemTracked")
        ? trackedResponse(options?.variables?.ids ?? [])
        : jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
  );
});

describe("reconcileInventory", () => {
  it("does nothing when sync is disabled, but still releases the lock it took", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "not_configured", pushed: 0, errors: 0 });
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.syncLock.deleteMany).toHaveBeenCalled();
  });

  it("returns without pushing when the sync lock is already held by another run", async () => {
    db.syncLock.create.mockRejectedValueOnce(p2002());
    db.syncLock.findUnique.mockResolvedValue({
      shop: SHOP,
      syncLogId: "other-run",
      lockedAt: new Date(), // fresh — not stale, so this attempt loses.
    });

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "busy", pushed: 0, errors: 0 });
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    // Never owned the lock, so it must not release someone else's.
    expect(db.syncLock.delete).not.toHaveBeenCalled();
    expect(db.syncLock.deleteMany).not.toHaveBeenCalled();
  });

  // The reconcile path's failure lines are the ones the error-rate alert and the
  // containment procedure read (docs/monitoring.md, L12 and L9), so their shape
  // is part of the contract: one JSON object, selectable by level and by shop.
  // The stack is on the line for the same reason the event name is not enough —
  // "sync-lock-acquire-failed" says a lock write threw somewhere below
  // acquireSyncLock, and only the stack says where.
  it("logs a lock failure as one structured line, stack included", async () => {
    const boom = new Error("connection pool exhausted");
    db.syncLock.create.mockRejectedValueOnce(boom);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    let result;
    let written: string[];
    try {
      result = await reconcileInventory(SHOP);
    } finally {
      // Read the calls out BEFORE restoring: mockRestore wipes the history
      // along with the implementation.
      written = consoleError.mock.calls.map((call) => String(call[0]));
      consoleError.mockRestore();
    }

    expect(result).toEqual({ status: "busy", pushed: 0, errors: 0 });
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0]);
    expect(line).toMatchObject({
      type: "inventory-reconcile",
      level: "error",
      event: "sync-lock-acquire-failed",
      shop: SHOP,
      message: expect.stringContaining("connection pool exhausted"),
    });
    // Not merely present: the frames from the throw itself, which is the only
    // part of the line that locates an unexpected one.
    expect(line.stack).toBe(boom.stack);
  });

  it("skips variations Square reports no count for, and pushes an explicit zero as zero", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfillInventoryItemIds: nothing to backfill
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
        { id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" },
      ]);
    // VAR1 has an explicit zero count at the mapped location; VAR2 is absent
    // entirely (untracked there) and must NOT be asserted as zero, or a
    // wrong-location mapping wipes real Shopify stock.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 0]])]]),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    const pushes = pushCallsOf(adminGraphqlMock);
    expect(pushes).toHaveLength(1);
    const [, options] = pushes[0];
    expect(options.variables.input.quantities).toEqual([
      {
        inventoryItemId: "gid://shopify/InventoryItem/1",
        locationId: SHOPIFY_LOCATION_GID,
        quantity: 0,
        changeFromQuantity: null,
      },
    ]);
  });

  it("rejects a fraction-permitting variation, never pushes it, and clears its watermark", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
        { id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" },
      ]);
    // VAR1's Square unit permits two decimals — UNSUPPORTED even though its
    // current count is a whole 5; VAR2 is whole-unit and syncs normally.
    db.squareVariation.findMany.mockResolvedValue([
      { squareVariationId: "VAR1", measurementPrecision: 2 },
      { squareVariationId: "VAR2", measurementPrecision: 0 },
    ]);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([
        ["VAR1", new Map([[SQUARE_LOCATION_ID, 5]])],
        ["VAR2", new Map([[SQUARE_LOCATION_ID, 7]])],
      ]),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    const pushes = pushCallsOf(adminGraphqlMock);
    expect(pushes).toHaveLength(1);
    expect(pushes[0][1].variables.input.quantities).toEqual([
      {
        inventoryItemId: "gid://shopify/InventoryItem/2",
        locationId: SHOPIFY_LOCATION_GID,
        quantity: 7,
        changeFromQuantity: null,
      },
    ]);
    // The rejected link is left unbaselined (watermark cleared) so the live
    // push/reverse paths stay inert for it.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["link-1"] } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "CONFLICT",
        error: expect.stringContaining("fractional"),
      }),
    });
  });

  it("rejects a non-integral Square count even when precision isn't cached", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
      ]);
    // No cached precision row, but Square reports a fractional live count.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 2.5]])]]),
    );

    const result = await reconcileInventory(SHOP);

    // Every link was fractional-rejected: a completed run that synced nothing,
    // NOT the wrong-mapping ERROR tripwire.
    expect(result).toEqual({ status: "completed", pushed: 0, errors: 0 });
    expect(pushCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "CONFLICT",
      }),
    });
  });

  it("aborts with an ERROR when no linked variation has any count at the mapped location", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
      ]);
    fetchInventoryByLocationMock.mockResolvedValue(new Map());

    const result = await reconcileInventory(SHOP);

    // The likeliest cause is a wrong Square location in Settings; writing
    // nothing and surfacing an ERROR beats zeroing the whole storefront.
    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    expect(pushCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "ERROR",
        error: expect.stringContaining("Check the Square location"),
      }),
    });
  });

  it("pushes in batches of at most 100", async () => {
    const links = Array.from({ length: 150 }, (_, i) => ({
      id: `link-${i}`,
      squareVariationId: `VAR${i}`,
      inventoryItemId: `gid://shopify/InventoryItem/${i}`,
    }));
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(links);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map(
        links.map((link) => [
          link.squareVariationId,
          new Map([[SQUARE_LOCATION_ID, 3]]),
        ]),
      ),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 150, errors: 0 });
    const pushes = pushCallsOf(adminGraphqlMock);
    expect(pushes).toHaveLength(2);
    const firstBatch = pushes[0][1].variables.input.quantities;
    const secondBatch = pushes[1][1].variables.input.quantities;
    expect(firstBatch).toHaveLength(100);
    expect(secondBatch).toHaveLength(50);
  });

  it("advances each link's watermark to the pushed quantity on success, stamping the ordering guard forward to the baseline", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
      ]);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 12]])]]),
    );

    await reconcileInventory(SHOP);

    // Both baseline stamps drop in-flight events computed before the
    // baseline read: reconciliation supersedes them, and one replaying
    // against the fresh watermark would mint a phantom delta. Both sides'
    // stamps, because an authority flip re-enables through this same path
    // and the other source's guard may still be NULL.
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 12,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: expect.any(Date),
        lastCountEventAt: expect.any(Date),
      },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "RECONCILE", status: "SUCCESS", delta: 1 }),
    });
  });

  it("logs a SyncEvent ERROR for a failed batch and continues pushing the rest", async () => {
    const links = Array.from({ length: 101 }, (_, i) => ({
      id: `link-${i}`,
      squareVariationId: `VAR${i}`,
      inventoryItemId: `gid://shopify/InventoryItem/${i}`,
    }));
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(links);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map(
        links.map((link) => [
          link.squareVariationId,
          new Map([[SQUARE_LOCATION_ID, 3]]),
        ]),
      ),
    );
    // Query-aware: the tracked lookup answers normally while the FIRST push
    // batch fails and the second succeeds.
    let pushCount = 0;
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return trackedResponse(options?.variables?.ids ?? []);
        }
        pushCount += 1;
        return pushCount === 1
          ? jsonResponse({
              data: {
                inventorySetQuantities: {
                  userErrors: [{ code: "SOME_ERROR", message: "nope" }],
                },
              },
            })
          : jsonResponse({
              data: { inventorySetQuantities: { userErrors: [] } },
            });
      },
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 100 });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "ERROR",
        delta: 100,
      }),
    });
  });

  it("enables tracking on untracked inventory items before pushing", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
      ]);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 4]])]]),
    );
    // Imported before sync was enabled: the variant exists untracked, and
    // inventorySetQuantities would reject it without the tracking flip.
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return trackedResponse(options?.variables?.ids ?? [], false);
        }
        if (query.includes("QuadruInventoryItemTrack(")) {
          return jsonResponse({
            data: {
              inventoryItemUpdate: {
                inventoryItem: { id: "gid://shopify/InventoryItem/1", tracked: true },
                userErrors: [],
              },
            },
          });
        }
        return jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } });
      },
    );

    await reconcileInventory(SHOP);

    const trackCalls = adminGraphqlMock.mock.calls.filter(([query]) =>
      (query as string).includes("QuadruInventoryItemTrack("),
    );
    expect(trackCalls).toHaveLength(1);
    expect(trackCalls[0][1].variables).toEqual({
      id: "gid://shopify/InventoryItem/1",
    });
    // The tracking flip happens before the push batch.
    const queryOrder = adminGraphqlMock.mock.calls.map(([query]) => query as string);
    const trackIndex = queryOrder.findIndex((q) => q.includes("QuadruInventoryItemTrack("));
    const pushIndex = queryOrder.findIndex((q) => q.includes("QuadruInventorySetQuantities"));
    expect(trackIndex).toBeGreaterThan(-1);
    expect(trackIndex).toBeLessThan(pushIndex);
  });

  // Enabling tracking INITIALIZES Shopify's available to 0, and there is no
  // undo. A link Square reports no count for is one this run deliberately
  // writes nothing to (the skip-absent rule), so flipping it tracked would make
  // a sellable variant unsellable on the strength of a location mapping that
  // may itself be the mistake — the hazard the Shopify-authoritative reconcile
  // refuses outright.
  it("never enables tracking for a link Square reports no count for at the mapped location", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
        { id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" },
      ]);
    // VAR1 is counted at the mapped location; VAR2 is absent there.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 4]])]]),
    );
    // BOTH items are untracked, so the only thing deciding which one gets
    // flipped is whether the reconcile staged it.
    adminGraphqlMock.mockImplementation(
      async (
        query: string,
        options?: { variables?: { ids?: string[]; id?: string } },
      ) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return trackedResponse(options?.variables?.ids ?? [], false);
        }
        if (query.includes("QuadruInventoryItemTrack(")) {
          return jsonResponse({
            data: {
              inventoryItemUpdate: {
                inventoryItem: { id: options?.variables?.id, tracked: true },
                userErrors: [],
              },
            },
          });
        }
        return jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } });
      },
    );

    await reconcileInventory(SHOP);

    const trackedIds = adminGraphqlMock.mock.calls
      .filter(([query]) => (query as string).includes("QuadruInventoryItemTrack("))
      .map(([, options]) => options.variables.id);
    expect(trackedIds).toEqual(["gid://shopify/InventoryItem/1"]);
    // Scoped at the lookup too: link-2's tracked state is never even read.
    const lookups = adminGraphqlMock.mock.calls.filter(([query]) =>
      (query as string).includes("QuadruInventoryItemTracked"),
    );
    expect(lookups).toHaveLength(1);
    expect(lookups[0][1].variables.ids).toEqual([
      "gid://shopify/InventoryItem/1",
    ]);
  });

  // The same rule seen from the wrong-mapping case the tripwire exists for:
  // nothing staged means nothing tracked, so a mis-picked Square location can't
  // flip the whole catalog to tracked/unsellable on its way to the ERROR it
  // correctly reports.
  it("tracks nothing at all when the wrong-mapping tripwire fires", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: "gid://shopify/InventoryItem/1" },
        { id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" },
      ]);
    fetchInventoryByLocationMock.mockResolvedValue(new Map());

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 2 });
    // Not one Shopify write, and not even a tracked-state read.
    expect(adminGraphqlMock).not.toHaveBeenCalled();
  });

  // The lock's lockedAt is what the containment runbook reads to tell a live
  // sweep from an orphaned row, and what STALE_SYNC_LOCK_MS lets a later run
  // steal on. Stamped only at acquisition, a sweep longer than that window went
  // invisible and stealable while it was still writing stock.
  it("heartbeats the sync lock at every batch boundary", async () => {
    const links = Array.from({ length: 150 }, (_, i) => ({
      id: `link-${i}`,
      squareVariationId: `VAR${i}`,
      inventoryItemId: `gid://shopify/InventoryItem/${i}`,
    }));
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(links);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map(
        links.map((link) => [
          link.squareVariationId,
          new Map([[SQUARE_LOCATION_ID, 3]]),
        ]),
      ),
    );

    await reconcileInventory(SHOP);

    // One per batch (150 links → 2), each guarded on this run's own token so a
    // lock already stolen is refreshed under nobody.
    expect(db.syncLock.updateMany).toHaveBeenCalledTimes(2);
    expect(db.syncLock.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, syncLogId: expect.any(String) },
      data: { lockedAt: expect.any(Date) },
    });
  });

  // baselinedOnly is the consent gate the scheduled repair runs behind: a link
  // with a null lastSyncedQty has never been covered by a merchant-reviewed
  // baseline, so the timer must not assert the authoritative platform's count
  // on it. The interactive confirm flow deliberately runs WITHOUT the gate,
  // because stamping that first watermark is the whole point of confirming.
  it("selects only baselined links when baselinedOnly is set", async () => {
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await reconcileInventory(SHOP, { baselinedOnly: true });

    expect(db.variantLink.findMany.mock.calls[1][0].where).toMatchObject({
      shop: SHOP,
      status: "ACTIVE",
      lastSyncedQty: { not: null },
    });
  });

  it("does NOT filter on the watermark by default, so a confirm can baseline a new link", async () => {
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await reconcileInventory(SHOP);

    expect(db.variantLink.findMany.mock.calls[1][0].where).not.toHaveProperty(
      "lastSyncedQty",
    );
  });

  it("releases the sync lock after a successful run", async () => {
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await reconcileInventory(SHOP);

    expect(db.syncLock.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ shop: SHOP }) }),
    );
    expect(db.syncLock.deleteMany).toHaveBeenCalled();
  });

  // The baseline path skips config.enabled on purpose (confirming the baseline
  // is what turns the merchant's toggle on), which is exactly why the
  // entitlement has to be re-checked here: a durable RECONCILE_INVENTORY job
  // can sit in the queue, and keep retrying, right across a cancellation.
  describe("the App Pricing entitlement gates the allowUnenabled baseline", () => {
    const PRICING = { organizationId: "1", accessToken: "t" };
    const DENIED = {
      hasAccess: false,
      source: "shopify-app-pricing" as const,
      planHandle: null,
      trialEndsAt: null,
      stale: false,
    };

    beforeEach(() => {
      // The queued-baseline shape: the merchant's own toggle is still off,
      // because this run is what would unlock it.
      db.shopSettings.findUnique.mockResolvedValue(
        shopSettingsRow({ inventorySyncEnabled: false }),
      );
      // The gate logs one JSON line per denial / unverifiable check.
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    it("refuses a CONFIRMED denial before the sync lock, and writes nothing", async () => {
      pricingConfig.mockReturnValue(PRICING);
      billingCheck.mockResolvedValue(DENIED);

      const result = await reconcileInventory(SHOP, { allowUnenabled: true });

      expect(result).toEqual({ status: "billing_denied", pushed: 0, errors: 0 });
      // Refused BEFORE the lock, like the operator suspension, so a denied run
      // leaves nothing behind that would block the run this shop is entitled to
      // the moment a plan is chosen.
      expect(db.syncLock.create).not.toHaveBeenCalled();
      expect(adminGraphqlMock).not.toHaveBeenCalled();
      expect(fetchInventoryByLocationMock).not.toHaveBeenCalled();
      expect(db.variantLink.updateMany).not.toHaveBeenCalled();
      expect(db.providerOperation.upsert).not.toHaveBeenCalled();
    });

    it("answers a cached denial the same way, with zero I/O", async () => {
      pricingConfig.mockReturnValue(PRICING);
      cachedBilling.mockReturnValue(DENIED);

      const result = await reconcileInventory(SHOP, { allowUnenabled: true });

      expect(result).toEqual({ status: "billing_denied", pushed: 0, errors: 0 });
      expect(billingCheck).not.toHaveBeenCalled();
    });

    // Fail OPEN on unverified, exactly as getSyncConfig and api-billing-gate do:
    // a Partner API outage proves nothing about entitlement and must not stop a
    // paying merchant's baseline.
    it("proceeds when the billing check REJECTS", async () => {
      pricingConfig.mockReturnValue(PRICING);
      billingCheck.mockRejectedValue(new Error("Partner API unreachable"));
      db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      const result = await reconcileInventory(SHOP, { allowUnenabled: true });

      expect(result).toEqual({ status: "completed", pushed: 0, errors: 0 });
      // It really did run: the lock was taken and released.
      expect(db.syncLock.create).toHaveBeenCalled();
      expect(db.syncLock.deleteMany).toHaveBeenCalled();
    });

    it("spends nothing on the gate when App Pricing is switched off", async () => {
      pricingConfig.mockReturnValue(null);
      db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      const result = await reconcileInventory(SHOP, { allowUnenabled: true });

      expect(result).toEqual({ status: "completed", pushed: 0, errors: 0 });
      expect(billingCheck).not.toHaveBeenCalled();
    });

    // The enabled path is unchanged: there the same denial is already folded
    // into getSyncConfig().enabled, so it stops as "not_configured" — the
    // outcome every existing caller already handles.
    it("leaves the enabled path reporting not_configured, not billing_denied", async () => {
      db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
      pricingConfig.mockReturnValue(PRICING);
      billingCheck.mockResolvedValue(DENIED);

      const result = await reconcileInventory(SHOP);

      expect(result).toEqual({
        status: "not_configured",
        pushed: 0,
        errors: 0,
      });
    });
  });
});
