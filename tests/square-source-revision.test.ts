import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import type { CatalogObject } from "../app/.server/square/catalog";
import { startFullRefresh } from "../app/.server/square/refresh";
import {
  isAtLeastAsNew,
  mergeLocationCounts,
  notNewerThan,
  sourceRevisionOf,
} from "../app/.server/square/source-revision";

// Source-revision guards on the mutable Square read model (to-do.md P2-6.1).
//
// These rows are cached copies of records Square owns and several writers race
// for them, so the order writes ARRIVE at the database says nothing about which
// one carries the newer truth. Each row therefore stores the revision of the
// source record it was built from, and every write is applied only when
// stored <= incoming.

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a";
const WATERMARK = "2026-07-09T00:00:00.000Z";
const ITEM_ID = "ITEM1";
const VARIATION_ID = "VARA";

// The snapshot the refresh below fetches: item at version 7, one stockable
// variation at version 4 holding 10 units at LOC1.
const itemObject: CatalogObject = {
  type: "ITEM",
  id: ITEM_ID,
  version: 7,
  updated_at: "2026-07-09T10:00:00.000Z",
  present_at_all_locations: true,
  item_data: {
    name: "Widget",
    is_archived: false,
    variations: [
      {
        type: "ITEM_VARIATION",
        id: VARIATION_ID,
        version: 4,
        updated_at: "2026-07-09T10:00:00.000Z",
        item_variation_data: {
          item_id: ITEM_ID,
          name: "Regular",
          sku: "SKU-A",
          pricing_type: "FIXED_PRICING",
          price_money: { amount: 500, currency: "USD" },
          stockable: true,
          sellable: true,
        },
      },
    ],
  },
};

const LOCATIONS = [
  { id: "LOC1", name: "Main", status: "ACTIVE" },
  { id: "LOC2", name: "Warehouse", status: "ACTIVE" },
];

function stubSquareFetch(
  counts: Array<Record<string, unknown>> = [
    {
      catalog_object_id: VARIATION_ID,
      location_id: "LOC1",
      state: "IN_STOCK",
      quantity: "10",
    },
  ],
) {
  const fetchMock = vi.mocked(fetch);
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/v2/locations")) return jsonResponse({ locations: LOCATIONS });
    if (url.includes("/v2/catalog/search")) {
      return jsonResponse({ latest_time: WATERMARK });
    }
    if (url.includes("/v2/catalog/list")) {
      return jsonResponse({ objects: [itemObject] });
    }
    if (url.includes("/v2/inventory/counts/batch-retrieve")) {
      return jsonResponse({ counts });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
}

async function runFullRefresh() {
  const { refreshLogId } = await startFullRefresh(SHOP);
  await vi.waitFor(() => {
    const call = db.refreshLog.update.mock.calls.find(
      ([args]: [PrismaCallArgs]) =>
        args.where?.id === refreshLogId && args.data?.status === "SUCCESS",
    );
    expect(call).toBeDefined();
  });
}

/** Pretend the item is already cached at `version`, so the refresh takes the
 *  guarded-update path rather than the first-sighting path. */
function cacheItemAt(version: bigint, applied: number) {
  db.squareItem.findUnique.mockResolvedValue({
    id: "cached-item-row",
    version,
    sourceUpdatedAt: new Date("2026-07-09T10:00:00.000Z"),
  });
  db.squareItem.updateMany.mockResolvedValue({ count: applied });
}

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("notNewerThan / isAtLeastAsNew", () => {
  it("prefers Square's version over updated_at", () => {
    // Two edits inside the same second share an updated_at; only the version
    // orders them, so it has to win when both are present.
    expect(
      notNewerThan({ version: 9n, sourceUpdatedAt: new Date("2026-01-01") }),
    ).toEqual({ OR: [{ version: null }, { version: { lte: 9n } }] });
  });

  it("falls back to updated_at when a payload carries no version", () => {
    const at = new Date("2026-07-09T10:00:00.000Z");
    expect(notNewerThan({ version: null, sourceUpdatedAt: at })).toEqual({
      OR: [{ sourceUpdatedAt: null }, { sourceUpdatedAt: { lte: at } }],
    });
  });

  it("guards nothing when the payload carries no revision at all", () => {
    // There is nothing to compare, so the write proceeds as it did before the
    // guard existed rather than being silently blocked forever.
    expect(notNewerThan({ version: null, sourceUpdatedAt: null })).toEqual({});
  });

  it("admits an equal revision so a replay can repair a half-written row", () => {
    const same = { version: 4n, sourceUpdatedAt: null };
    expect(isAtLeastAsNew(same, same)).toBe(true);
  });

  it("refuses a strictly older revision", () => {
    expect(
      isAtLeastAsNew(
        { version: 9n, sourceUpdatedAt: null },
        { version: 8n, sourceUpdatedAt: null },
      ),
    ).toBe(false);
  });

  it("reads version and updated_at off a raw catalog object", () => {
    expect(sourceRevisionOf({ version: 12, updated_at: "2026-07-09T10:00:00Z" })).toEqual({
      version: 12n,
      sourceUpdatedAt: new Date("2026-07-09T10:00:00Z"),
    });
    expect(sourceRevisionOf({})).toEqual({
      version: null,
      sourceUpdatedAt: null,
    });
  });
});

describe("mergeLocationCounts", () => {
  const stored = {
    inventory: { LOC1: 10, LOC2: 4 },
    inventoryCalculatedAt: {
      LOC1: "2026-07-20T12:00:10.000Z",
      LOC2: "2026-07-20T12:00:10.000Z",
    },
  };

  it("refuses a location whose incoming count Square calculated earlier", () => {
    const merged = mergeLocationCounts(
      stored,
      new Map([
        [
          "LOC1",
          { quantity: 3, calculatedAt: new Date("2026-07-20T12:00:05.000Z") },
        ],
      ]),
    );

    expect(merged.inventory).toEqual({ LOC1: 10, LOC2: 4 });
    expect(merged.staleLocationIds).toEqual(["LOC1"]);
  });

  it("applies the fresh locations of a payload whose other location is stale", () => {
    // The whole delivery must not be dropped because one of its locations is
    // behind: the siblings it carries are the newest information we have.
    const merged = mergeLocationCounts(
      stored,
      new Map([
        [
          "LOC1",
          { quantity: 3, calculatedAt: new Date("2026-07-20T12:00:05.000Z") },
        ],
        [
          "LOC2",
          { quantity: 9, calculatedAt: new Date("2026-07-20T12:00:20.000Z") },
        ],
      ]),
    );

    expect(merged.inventory).toEqual({ LOC1: 10, LOC2: 9 });
    expect(merged.inventoryTotal).toBe(19);
    expect(merged.staleLocationIds).toEqual(["LOC1"]);
  });

  it("applies an unstamped write but keeps the ordering it already had", () => {
    // Clearing the watermark would forget the ordering earlier stamped events
    // established and let the next stale replay straight through.
    const merged = mergeLocationCounts(
      stored,
      new Map([["LOC1", { quantity: 6, calculatedAt: null }]]),
    );

    expect(merged.inventory).toEqual({ LOC1: 6, LOC2: 4 });
    expect(merged.inventoryCalculatedAt?.LOC1).toBe("2026-07-20T12:00:10.000Z");
  });

  it("stores an emptied map as null, matching the refresh path", () => {
    const merged = mergeLocationCounts(
      { inventory: { LOC1: 5 }, inventoryCalculatedAt: null },
      new Map([["LOC1", { quantity: null, calculatedAt: null }]]),
    );

    expect(merged.inventory).toBeNull();
    expect(merged.inventoryTotal).toBeNull();
  });

  it("keeps a clear tombstone so an older count cannot resurrect stock", () => {
    const cleared = mergeLocationCounts(
      {
        inventory: { LOC1: 5 },
        inventoryCalculatedAt: { LOC1: "2026-07-20T12:00:10.000Z" },
      },
      new Map([
        [
          "LOC1",
          {
            quantity: null,
            calculatedAt: new Date("2026-07-20T12:00:20.000Z"),
          },
        ],
      ]),
    );

    expect(cleared.inventory).toBeNull();
    expect(cleared.inventoryCalculatedAt).toEqual({
      LOC1: "2026-07-20T12:00:20.000Z",
    });

    const replayed = mergeLocationCounts(
      cleared,
      new Map([
        [
          "LOC1",
          {
            quantity: 5,
            calculatedAt: new Date("2026-07-20T12:00:15.000Z"),
          },
        ],
      ]),
    );
    expect(replayed.inventory).toBeNull();
    expect(replayed.inventoryCalculatedAt).toEqual({
      LOC1: "2026-07-20T12:00:20.000Z",
    });
    expect(replayed.staleLocationIds).toEqual(["LOC1"]);
  });
});

describe("full refresh — catalog revision guard", () => {
  it("guards the cached item write on the revision Square reported", async () => {
    cacheItemAt(5n, 1);
    stubSquareFetch();

    await runFullRefresh();

    const [args] = db.squareItem.updateMany.mock.calls[0];
    expect(args.where).toMatchObject({
      shop: SHOP,
      squareItemId: ITEM_ID,
      OR: [{ version: null }, { version: { lte: 7n } }],
    });
    expect(args.data.version).toBe(7n);
    expect(args.data.sourceUpdatedAt).toEqual(
      new Date("2026-07-09T10:00:00.000Z"),
    );
  });

  it("drops the whole item write when a newer revision is already cached", async () => {
    // Postgres evaluates the guard inside the UPDATE, so a newer cached row
    // matches nothing and the statement reports zero rows written. The
    // variations of that refused snapshot must not be written either — the
    // writer that got there first already wrote its own.
    cacheItemAt(9n, 0);
    stubSquareFetch();

    await runFullRefresh();

    expect(db.squareItem.upsert).not.toHaveBeenCalled();
    expect(db.squareVariation.upsert).not.toHaveBeenCalled();
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
  });

  it("guards each variation write on the variation's own revision", async () => {
    cacheItemAt(5n, 1);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: VARIATION_ID,
        inventory: null,
        inventoryCalculatedAt: null,
      },
    ]);
    stubSquareFetch();

    await runFullRefresh();

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    expect(args.where).toMatchObject({
      shop: SHOP,
      squareVariationId: VARIATION_ID,
      OR: [{ version: null }, { version: { lte: 4n } }],
    });
    expect(args.data.version).toBe(4n);
  });
});

// The FIRST-sighting write path (the cache has no row yet) must honor the guard
// too. The read that decides "first sighting" holds no lock, so a concurrent
// writer — a connect-time full refresh racing product-edit webhooks, another
// refresh, or the durable inbox — can INSERT the row (possibly at a newer
// revision) before the write lands. The create-branch is therefore
// create-or-nothing and the columns land through the revision-guarded update, so
// an older snapshot can never overwrite a newer concurrent insert (to-do.md
// P2-6.1; review fixes P2-6).
describe("full refresh — first-sighting revision guard", () => {
  it("guards the first-sighting item write instead of overwriting a concurrent insert", async () => {
    // squareItem.findUnique defaults to null -> first sighting.
    stubSquareFetch();

    await runFullRefresh();

    const [itemUpsert] = db.squareItem.upsert.mock.calls[0];
    // The conflict branch must NOT blindly re-write the snapshot's columns — a
    // concurrent writer may have inserted a newer revision since the read.
    expect(itemUpsert.update).toEqual({});
    expect(itemUpsert.create.version).toBe(7n);

    // Our columns land only through the revision-guarded update.
    const guarded = db.squareItem.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) => args.where?.squareItemId === ITEM_ID,
    );
    expect(guarded?.[0].where).toMatchObject({
      OR: [{ version: null }, { version: { lte: 7n } }],
    });
    expect(guarded?.[0].data.version).toBe(7n);
  });

  it("drops the first-sighting write and its variations when a concurrent writer stored a newer revision", async () => {
    // Absent at the first-sighting read, but a concurrent writer inserted
    // version 9 before our create landed: the guarded update matches nothing and
    // the re-read reveals the strictly-newer winner, so our variations must not
    // be written or swept — the winner wrote its own.
    db.squareItem.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        version: 9n,
        sourceUpdatedAt: new Date("2026-07-09T10:00:00.000Z"),
      });
    db.squareItem.updateMany.mockResolvedValue({ count: 0 });
    stubSquareFetch();

    await runFullRefresh();

    expect(db.squareItem.upsert).toHaveBeenCalled();
    expect(db.squareVariation.upsert).not.toHaveBeenCalled();
    expect(db.squareVariation.updateMany).not.toHaveBeenCalled();
    expect(db.squareVariation.deleteMany).not.toHaveBeenCalled();
  });

  it("guards the first-sighting variation write instead of overwriting a concurrent insert", async () => {
    // Cache the item so it takes the existing-row path, isolating the variation
    // as the first sighting (squareVariation.findMany defaults to []).
    cacheItemAt(5n, 1);
    stubSquareFetch();

    await runFullRefresh();

    const [variationUpsert] = db.squareVariation.upsert.mock.calls[0];
    expect(variationUpsert.update).toEqual({});
    expect(variationUpsert.create.version).toBe(4n);

    const guarded = db.squareVariation.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) =>
        args.where?.squareVariationId === VARIATION_ID,
    );
    expect(guarded?.[0].where).toMatchObject({
      OR: [{ version: null }, { version: { lte: 4n } }],
    });
  });

  it("guards the first-sighting category write instead of overwriting a concurrent insert", async () => {
    cacheItemAt(5n, 1);
    const categoryObject: CatalogObject = {
      type: "CATEGORY",
      id: "CAT1",
      version: 3,
      updated_at: "2026-07-09T10:00:00.000Z",
      category_data: { name: "Tea" },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) {
        return jsonResponse({ locations: LOCATIONS });
      }
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list")) {
        return jsonResponse({ objects: [itemObject, categoryObject] });
      }
      if (url.includes("/v2/inventory/counts/batch-retrieve")) {
        return jsonResponse({ counts: [] });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    await runFullRefresh();

    const [categoryUpsert] = db.squareCategory.upsert.mock.calls[0];
    expect(categoryUpsert.update).toEqual({});
    expect(categoryUpsert.create.version).toBe(3n);

    const guarded = db.squareCategory.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) => args.where?.squareCategoryId === "CAT1",
    );
    expect(guarded?.[0].where).toMatchObject({
      OR: [{ version: null }, { version: { lte: 3n } }],
    });
  });
});

describe("full refresh — inventory calculated_at guard", () => {
  it("keeps a location the snapshot never saw but a newer count did", async () => {
    // The full refresh's fetch takes minutes. An inventory webhook that lands
    // in that window adds a location the in-flight snapshot cannot know about;
    // treating the snapshot as authoritative for every location would delete it.
    cacheItemAt(5n, 1);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: VARIATION_ID,
        inventory: { LOC1: 10, LOC2: 99 },
        inventoryCalculatedAt: { LOC2: "2999-01-01T00:00:00.000Z" },
      },
    ]);
    stubSquareFetch();

    await runFullRefresh();

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    expect(args.data.inventory).toEqual({ LOC1: 10, LOC2: 99 });
    expect(args.data.inventoryTotal).toBe(109);
  });

  it("refuses a snapshot count older than the cached location watermark", async () => {
    cacheItemAt(5n, 1);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: VARIATION_ID,
        inventory: { LOC1: 42 },
        inventoryCalculatedAt: { LOC1: "2999-01-01T00:00:00.000Z" },
      },
    ]);
    stubSquareFetch();

    await runFullRefresh();

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    expect(args.data.inventory).toEqual({ LOC1: 42 });
  });

  it("stamps each location with Square's calculated_at for that count", async () => {
    cacheItemAt(5n, 1);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: VARIATION_ID,
        inventory: null,
        inventoryCalculatedAt: null,
      },
    ]);
    stubSquareFetch([
      {
        catalog_object_id: VARIATION_ID,
        location_id: "LOC1",
        state: "IN_STOCK",
        quantity: "10",
        calculated_at: "2026-07-20T12:00:10.000Z",
      },
    ]);

    await runFullRefresh();

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    expect(args.data.inventoryCalculatedAt).toEqual({
      LOC1: "2026-07-20T12:00:10.000Z",
    });
  });

  it("clears a non-stockable variation's inventory outright", async () => {
    cacheItemAt(5n, 1);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: VARIATION_ID,
        inventory: { LOC1: 3 },
        inventoryCalculatedAt: { LOC1: "2999-01-01T00:00:00.000Z" },
      },
    ]);
    const nonStockable: CatalogObject = {
      ...itemObject,
      item_data: {
        ...itemObject.item_data,
        variations: [
          {
            ...itemObject.item_data!.variations![0],
            item_variation_data: {
              ...itemObject.item_data!.variations![0].item_variation_data,
              stockable: false,
            },
          },
        ],
      },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) {
        return jsonResponse({ locations: LOCATIONS });
      }
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list")) {
        return jsonResponse({ objects: [nonStockable] });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    await runFullRefresh();

    const [args] = db.squareVariation.updateMany.mock.calls[0];
    // Square tracks no inventory for it, so there is no count to order
    // against — the cached entry goes, watermark and all.
    expect(args.data.inventory).toBe(Prisma.DbNull);
    expect(args.data.inventoryCalculatedAt).toBe(Prisma.DbNull);
  });
});
