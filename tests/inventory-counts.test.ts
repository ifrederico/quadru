import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  applyInventoryCounts,
  inventoryBalancesFromCounts,
} from "../app/.server/square/inventory";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a";
const VARIATION_ID = "VAR1";

// The merge reads the row through SELECT ... FOR UPDATE, not findUnique, so the
// row lock is held for the rest of the transaction. `rows` is what that select
// returns; an empty array means the variation isn't cached.
// `inventoryCalculatedAt` is the per-location source watermark (to-do.md
// P2-6.1) — { [locationId]: ISO-8601 } for the newest count already applied.
function cachedInventory(
  inventory: unknown,
  inventoryCalculatedAt: unknown = null,
) {
  db.$queryRaw.mockResolvedValue([{ inventory, inventoryCalculatedAt }]);
}

function count(overrides: Record<string, unknown> = {}) {
  return {
    catalog_object_id: VARIATION_ID,
    catalog_object_type: "ITEM_VARIATION",
    location_id: "LOC1",
    quantity: "10",
    state: "IN_STOCK",
    ...overrides,
  };
}

function updateData() {
  const [args] = db.squareVariation.updateMany.mock.calls[0];
  return args.data;
}

beforeEach(() => {
  cachedInventory(null);
});

describe("applyInventoryCounts", () => {
  it("writes a per-location count and its total", async () => {
    const updated = await applyInventoryCounts(SHOP, [count()]);

    expect(updated).toBe(1);
    expect(updateData()).toEqual({
      inventory: { LOC1: 10 },
      inventoryTotal: 10,
      inventoryCalculatedAt: Prisma.DbNull,
    });
    expect(db.sidekickSkuEntry.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, source: "SQUARE", sourceId: VARIATION_ID },
      data: { inventory: 10 },
    });
  });

  it("merges into existing locations rather than replacing the map", async () => {
    // The webhook reports only the locations that changed. Replacing the whole
    // map would silently zero out every other location's stock.
    cachedInventory({ LOC1: 3, LOC2: 7 });

    await applyInventoryCounts(SHOP, [
      count({ location_id: "LOC1", quantity: "10" }),
    ]);

    expect(updateData()).toEqual({
      inventory: { LOC1: 10, LOC2: 7 },
      inventoryTotal: 17,
      inventoryCalculatedAt: Prisma.DbNull,
    });
  });

  it("drops a location that left IN_STOCK instead of leaving a stale quantity", async () => {
    cachedInventory({ LOC1: 5, LOC2: 2 });

    await applyInventoryCounts(SHOP, [
      count({ location_id: "LOC1", state: "SOLD", quantity: "5" }),
    ]);

    expect(updateData()).toEqual({
      inventory: { LOC2: 2 },
      inventoryTotal: 2,
      inventoryCalculatedAt: Prisma.DbNull,
    });
  });

  it("stores an emptied inventory as SQL NULL, matching the refresh path", async () => {
    // writeItemRow writes Prisma.DbNull / null for a variation with no stock.
    // Writing {} / 0 here instead would make the item page render "0" after a
    // webhook and "—" after a refresh, for the same logical state.
    cachedInventory({ LOC1: 5 });

    await applyInventoryCounts(SHOP, [
      count({ location_id: "LOC1", state: "SOLD", quantity: "5" }),
    ]);

    // Identity, not toEqual: Prisma.DbNull is a class instance with no
    // enumerable properties, so `expect({}).toEqual(Prisma.DbNull)` passes and
    // the assertion would be vacuous.
    expect(updateData().inventory).toBe(Prisma.DbNull);
    expect(updateData().inventoryTotal).toBeNull();
  });

  it("reads the row with a FOR UPDATE lock, not a plain findUnique", async () => {
    // Two inventory webhooks for the same variation arrive concurrently and are
    // applied detached. Without the row lock the second merge is computed from
    // a base the first already replaced, dropping a location.
    await applyInventoryCounts(SHOP, [count()]);

    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalled();
    expect(db.squareVariation.findUnique).not.toHaveBeenCalled();
    const sql = db.$queryRaw.mock.calls[0][0].join("?");
    expect(sql).toMatch(/FOR UPDATE/);
  });

  it("applies several locations for one variation in a single update", async () => {
    await applyInventoryCounts(SHOP, [
      count({ location_id: "LOC1", quantity: "4" }),
      count({ location_id: "LOC2", quantity: "6" }),
    ]);

    expect(db.squareVariation.updateMany).toHaveBeenCalledTimes(1);
    expect(updateData()).toEqual({
      inventory: { LOC1: 4, LOC2: 6 },
      inventoryTotal: 10,
      inventoryCalculatedAt: Prisma.DbNull,
    });
  });

  it("no-ops on a variation we haven't cached yet", async () => {
    // A brand-new item whose delta hasn't landed. The delta will fetch its
    // inventory; inventing a row here would create an orphan.
    db.$queryRaw.mockResolvedValue([]);

    const updated = await applyInventoryCounts(SHOP, [count()]);

    expect(updated).toBe(0);
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
    expect(db.sidekickSkuEntry.updateMany).not.toHaveBeenCalled();
  });

  it("ignores counts missing a variation or location id", async () => {
    const updated = await applyInventoryCounts(SHOP, [
      count({ catalog_object_id: undefined }),
      count({ location_id: undefined }),
    ]);

    expect(updated).toBe(0);
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
  });

  it("scopes the update to the shop", async () => {
    await applyInventoryCounts(SHOP, [count()]);

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    expect(args.where).toEqual({ shop: SHOP, squareVariationId: VARIATION_ID });
  });
});

// to-do.md P2-6.1. The row lock above orders two concurrent merges but says
// nothing about which one is NEWER: Square does not order its deliveries, and
// the durable webhook inbox can replay one long after acceptance. The stored
// per-location watermark is what decides.
describe("applyInventoryCounts — calculated_at watermark", () => {
  const T10 = "2026-07-20T12:00:10.000Z";
  const T05 = "2026-07-20T12:00:05.000Z";
  const T20 = "2026-07-20T12:00:20.000Z";

  it("refuses a redelivered count Square calculated before the stored one", async () => {
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    const updated = await applyInventoryCounts(SHOP, [
      count({ quantity: "3", calculated_at: T05 }),
    ]);

    // Nothing left to write, so the row is not touched at all.
    expect(updated).toBe(0);
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
    expect(db.sidekickSkuEntry.updateMany).not.toHaveBeenCalled();
  });

  it("applies a count Square calculated after the stored one and re-stamps it", async () => {
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    await applyInventoryCounts(SHOP, [
      count({ quantity: "3", calculated_at: T20 }),
    ]);

    expect(updateData()).toEqual({
      inventory: { LOC1: 3 },
      inventoryTotal: 3,
      inventoryCalculatedAt: { LOC1: T20 },
    });
  });

  it("applies a redelivery of the SAME calculated_at idempotently", async () => {
    // Equality has to pass: a delivery replayed by the durable inbox carries
    // identical content, and refusing it would leave a row that a crash
    // interrupted mid-write permanently half-repaired.
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    await applyInventoryCounts(SHOP, [
      count({ quantity: "10", calculated_at: T10 }),
    ]);

    expect(updateData().inventory).toEqual({ LOC1: 10 });
  });

  it("keeps the fresh locations of a payload whose other location is stale", async () => {
    // Dropping the whole delivery because one location is behind would discard
    // the siblings, which are the newest information we have for them.
    cachedInventory({ LOC1: 10, LOC2: 4 }, { LOC1: T10, LOC2: T10 });

    const updated = await applyInventoryCounts(SHOP, [
      count({ location_id: "LOC1", quantity: "3", calculated_at: T05 }),
      count({ location_id: "LOC2", quantity: "9", calculated_at: T20 }),
    ]);

    expect(updated).toBe(1);
    expect(updateData()).toEqual({
      inventory: { LOC1: 10, LOC2: 9 },
      inventoryTotal: 19,
      inventoryCalculatedAt: { LOC1: T10, LOC2: T20 },
    });
  });

  it("refuses a stale clear, so a replayed SOLD cannot erase a newer count", async () => {
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    const updated = await applyInventoryCounts(SHOP, [
      count({ state: "SOLD", quantity: "10", calculated_at: T05 }),
    ]);

    expect(updated).toBe(0);
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
  });

  it("persists a fresh clear as a tombstone and rejects an older restock", async () => {
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    await applyInventoryCounts(SHOP, [
      count({ state: "SOLD", quantity: "10", calculated_at: T20 }),
    ]);

    expect(updateData()).toEqual({
      inventory: Prisma.DbNull,
      inventoryTotal: null,
      inventoryCalculatedAt: { LOC1: T20 },
    });

    vi.clearAllMocks();
    cachedInventory(null, { LOC1: T20 });
    const updated = await applyInventoryCounts(SHOP, [
      count({ quantity: "10", calculated_at: T10 }),
    ]);

    expect(updated).toBe(0);
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
  });

  it("still applies when the payload carries no calculated_at", async () => {
    // No ordering information means arrival order is all there is; blocking the
    // write would be worse than applying it.
    cachedInventory({ LOC1: 10 }, { LOC1: T10 });

    await applyInventoryCounts(SHOP, [count({ quantity: "7" })]);

    expect(updateData()).toEqual({
      inventory: { LOC1: 7 },
      inventoryTotal: 7,
      // The stored watermark survives, so the next stale replay is still caught.
      inventoryCalculatedAt: { LOC1: T10 },
    });
  });
});

describe("inventoryBalancesFromCounts", () => {
  it("separates available and committed stock and derives on hand", () => {
    const balances = inventoryBalancesFromCounts([
      count({ quantity: "8", state: "IN_STOCK" }),
      count({ quantity: "2", state: "RESERVED_FOR_SALE" }),
      count({ quantity: "1", state: "SOLD" }),
    ]);

    expect(balances.get(VARIATION_ID)?.get("LOC1")).toEqual({
      available: 8,
      committed: 2,
      onHand: 10,
    });
  });

  it("adds paginated or repeated state counts for the same location", () => {
    const balances = inventoryBalancesFromCounts([
      count({ quantity: "1.5", state: "IN_STOCK" }),
      count({ quantity: "2.5", state: "IN_STOCK" }),
      count({ quantity: "1", state: "RESERVED_FOR_SALE" }),
    ]);

    expect(balances.get(VARIATION_ID)?.get("LOC1")).toEqual({
      available: 4,
      committed: 1,
      onHand: 5,
    });
  });
});
