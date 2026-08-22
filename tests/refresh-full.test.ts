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

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a";
const WATERMARK = "2026-07-09T00:00:00.000Z";

const ITEM_ID = "ITEM1";
const VARIATION_A_ID = "VARA";
const VARIATION_B_ID = "VARB";

const itemObject: CatalogObject = {
  type: "ITEM",
  id: ITEM_ID,
  version: 1,
  present_at_all_locations: true,
  item_data: {
    name: "Widget",
    description_plaintext: "A nice widget",
    product_type: "REGULAR",
    is_archived: false,
    image_ids: ["IMG1"],
    reporting_category: { id: "CAT1" },
    variations: [
      {
        type: "ITEM_VARIATION",
        id: VARIATION_A_ID,
        item_variation_data: {
          item_id: ITEM_ID,
          name: "Regular",
          sku: "SKU-A",
          ordinal: 0,
          pricing_type: "FIXED_PRICING",
          price_money: { amount: 500, currency: "USD" },
          stockable: true,
          sellable: true,
          measurement_unit_id: "UNIT1",
        },
      },
      {
        type: "ITEM_VARIATION",
        id: VARIATION_B_ID,
        item_variation_data: {
          item_id: ITEM_ID,
          name: "Bulk",
          sku: "SKU-B",
          ordinal: 1,
          pricing_type: "VARIABLE_PRICING",
          stockable: false,
          sellable: true,
        },
      },
    ],
  },
};

const imageObject: CatalogObject = {
  type: "IMAGE",
  id: "IMG1",
  image_data: { url: "https://example.com/img1.png" },
};

const categoryObject: CatalogObject = {
  type: "CATEGORY",
  id: "CAT1",
  category_data: { name: "Widgets" },
};

const unitObject: CatalogObject = {
  type: "MEASUREMENT_UNIT",
  id: "UNIT1",
  measurement_unit_data: {
    measurement_unit: { custom_unit: { name: "Bag" } },
    precision: 0,
  },
};

const LOCATIONS = [
  { id: "LOC1", name: "Main", status: "ACTIVE" },
  { id: "LOC2", name: "Warehouse", status: "ACTIVE" },
];

function findLogUpdateCall(logId: string, status: string) {
  return db.refreshLog.update.mock.calls.find(
    ([args]: [PrismaCallArgs]) =>
      args.where?.id === logId && args.data?.status === status,
  );
}

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("startFullRefresh — happy path", () => {
  it("fetches, writes, and sweeps a full catalog snapshot", async () => {
    const batchRetrieveBodies: Array<{ catalog_object_ids?: string[] }> = [];

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) {
        return jsonResponse({ locations: LOCATIONS });
      }
      // /v2/catalog/list carries no latest_time, so the full refresh spends one
      // search request up front to read Square's clock for the next delta.
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list")) {
        if (url.includes("cursor=page2")) {
          return jsonResponse({
            objects: [imageObject, categoryObject, unitObject],
          });
        }
        return jsonResponse({ cursor: "page2", objects: [itemObject] });
      }
      if (url.includes("/v2/inventory/counts/batch-retrieve")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        batchRetrieveBodies.push(body);
        return jsonResponse({
          counts: [
            {
              catalog_object_id: VARIATION_A_ID,
              location_id: "LOC1",
              state: "IN_STOCK",
              quantity: "10",
            },
            {
              catalog_object_id: VARIATION_A_ID,
              location_id: "LOC2",
              state: "IN_STOCK",
              quantity: "5",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);

    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    // --- late-page resolution: IMAGE/CATEGORY objects arrived on page 2,
    // after the ITEM that references them on page 1.
    expect(db.squareItem.upsert).toHaveBeenCalledTimes(1);
    const itemUpsertArgs = db.squareItem.upsert.mock.calls[0][0];
    expect(itemUpsertArgs.where).toEqual({
      shop_squareItemId: { shop: SHOP, squareItemId: ITEM_ID },
    });
    expect(itemUpsertArgs.create.imageUrl).toBe("https://example.com/img1.png");
    expect(itemUpsertArgs.create.categoryName).toBe("Widgets");

    // --- price range + variable pricing flag.
    expect(itemUpsertArgs.create.priceMinCents).toBe(500);
    expect(itemUpsertArgs.create.priceMaxCents).toBe(500);
    expect(itemUpsertArgs.create.hasVariablePrice).toBe(true);

    // --- skuMin: the lower of the two variation SKUs, "SKU-A" < "SKU-B".
    expect(itemUpsertArgs.create.skuMin).toBe("SKU-A");

    // --- soldByText: only variation A has a resolvable unit ("Bag").
    expect(itemUpsertArgs.create.soldByText).toBe("Bag");

    // --- variation B (non-stockable) never gets inventory, and its id never
    // reaches the inventory endpoint.
    expect(db.squareVariation.upsert).toHaveBeenCalledTimes(2);
    const variationUpsertCalls: PrismaCallArgs[] =
      db.squareVariation.upsert.mock.calls.map(
        ([args]: [PrismaCallArgs]) => args,
      );
    const variationB = variationUpsertCalls.find(
      (args: PrismaCallArgs) =>
        args.create.squareVariationId === VARIATION_B_ID,
    );
    // `null` inventory is stored via Prisma.DbNull (JSON-column null sentinel),
    // not a plain JS null.
    expect(variationB?.create.inventory).toBe(Prisma.DbNull);
    const variationA = variationUpsertCalls.find(
      (args: PrismaCallArgs) =>
        args.create.squareVariationId === VARIATION_A_ID,
    );
    expect(variationA?.create.inventoryTotal).toBe(15);

    // --- measurement precision is cached (to-do.md P1-5.1): variation A's
    // unit (UNIT1) declares precision 0 (whole-unit), variation B has no unit.
    expect(variationA?.create.measurementPrecision).toBe(0);
    expect(variationB?.create.measurementPrecision).toBeNull();

    expect(batchRetrieveBodies).toHaveLength(1);
    expect(batchRetrieveBodies[0].catalog_object_ids).toEqual([VARIATION_A_ID]);

    // --- sweep: stale rows (not stamped with this run's log id) are collected,
    // scoped to this shop, so the shared tombstone transaction can delete their
    // cache rows AND tombstone any link that pointed at them. The extra
    // lastRefreshedAt cutoff keeps rows a concurrent writer touched DURING this
    // run out of the permanent tombstone — see the race tests below.
    const [sweepArgs] = db.squareItem.findMany.mock.calls[0];
    expect(sweepArgs.select).toEqual({ squareItemId: true });
    expect(sweepArgs.where.shop).toBe(SHOP);
    expect(sweepArgs.where.OR).toEqual([
      { syncStamp: null },
      { syncStamp: { not: refreshLogId } },
    ]);
    expect(sweepArgs.where.lastRefreshedAt.lt).toBeInstanceOf(Date);

    // --- the watermark Square gave us is stored, so the next sync can be a
    // delta rather than another full dump.
    expect(db.squareConnection.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
      data: { catalogSyncedAt: new Date(WATERMARK) },
    });

    // --- final RefreshLog row.
    const successCall = findLogUpdateCall(refreshLogId, "SUCCESS");
    expect(successCall).toBeDefined();
    const [args] = successCall!;
    expect(args.data).toMatchObject({
      status: "SUCCESS",
      itemsFetched: 1,
      variationsFetched: 2,
      categoriesFetched: 1,
      locationsFetched: 2,
    });
  });
});

describe("startFullRefresh — fractional measurement precision", () => {
  /** Runs a full refresh over the standard catalog with UNIT1 replaced by
   *  `unit` (omit to leave UNIT1 out of the catalog pages entirely), and
   *  returns the precision cached for variation A. */
  async function precisionFor(unit: CatalogObject | null): Promise<unknown> {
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
        if (url.includes("cursor=page2")) {
          return jsonResponse({
            objects: [imageObject, categoryObject, ...(unit ? [unit] : [])],
          });
        }
        return jsonResponse({ cursor: "page2", objects: [itemObject] });
      }
      if (url.includes("/v2/inventory/counts/batch-retrieve")) {
        return jsonResponse({
          counts: [
            {
              catalog_object_id: VARIATION_A_ID,
              location_id: "LOC1",
              state: "IN_STOCK",
              quantity: "10",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    const variationA = db.squareVariation.upsert.mock.calls
      .map(([args]: [PrismaCallArgs]) => args)
      .find(
        (args: PrismaCallArgs) =>
          args.create.squareVariationId === VARIATION_A_ID,
      );
    return variationA?.create.measurementPrecision;
  }

  it("caches precision > 0 for a fraction-permitting unit", async () => {
    // Same catalog, but UNIT1 now permits two decimal places — the guard reads
    // this to reject the variation as UNSUPPORTED_FRACTIONAL_INVENTORY even when
    // its current count is whole.
    expect(
      await precisionFor({
        type: "MEASUREMENT_UNIT",
        id: "UNIT1",
        measurement_unit_data: {
          measurement_unit: { weight_unit: "IMPERIAL_POUND" },
          precision: 2,
        },
      }),
    ).toBe(2);
  });

  it("defaults an OMITTED precision to Square's documented 3, not 0", async () => {
    // Square's CatalogMeasurementUnit reference documents `precision` as "An
    // integer between 0 and 5 that represents the maximum number of positions
    // allowed after the decimal in quantities measured with this unit." with
    // "Default: 3". Caching 0 here would call a unit that permits THREE decimal
    // places whole-unit — classifying a fraction-capable variation as
    // SUPPORTED, letting it be baselined and written to Shopify. This is the
    // permissive default inside a guard whose whole job is to be conservative.
    expect(
      await precisionFor({
        type: "MEASUREMENT_UNIT",
        id: "UNIT1",
        measurement_unit_data: {
          measurement_unit: { weight_unit: "IMPERIAL_POUND" },
          // No `precision` key at all.
        },
      }),
    ).toBe(3);
  });

  it("defaults to 3 when the referenced unit object never arrived", async () => {
    // The variation names measurement_unit_id UNIT1, but no MEASUREMENT_UNIT
    // object came back in the catalog pages, so its precision is unreadable.
    // null would mean "no unit at all" — which reads as integer-safe — so an
    // unresolvable unit must fail closed instead.
    expect(await precisionFor(null)).toBe(3);
  });
});

describe("startFullRefresh — skuMin", () => {
  /** Runs a full refresh over a minimal single-item catalog whose variations
   *  carry the given SKUs (undefined = no SKU on that variation), and returns
   *  the skuMin cached for the item. Each variation is VARIABLE_PRICING and
   *  non-stockable so the fixture needs no price/inventory setup unrelated to
   *  the SKU under test. */
  async function skuMinFor(skus: Array<string | undefined>): Promise<unknown> {
    const skuItemObject: CatalogObject = {
      type: "ITEM",
      id: ITEM_ID,
      version: 1,
      present_at_all_locations: true,
      item_data: {
        name: "Widget",
        is_archived: false,
        variations: skus.map((sku, index) => ({
          type: "ITEM_VARIATION",
          id: `VAR${index}`,
          item_variation_data: {
            item_id: ITEM_ID,
            name: `Variation ${index}`,
            ...(sku !== undefined ? { sku } : {}),
            pricing_type: "VARIABLE_PRICING",
            stockable: false,
            sellable: true,
          },
        })),
      },
    };

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list")) {
        return jsonResponse({ objects: [skuItemObject] });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    const itemUpsertArgs = db.squareItem.upsert.mock.calls[0][0];
    return itemUpsertArgs.create.skuMin;
  }

  it("normalizes case and whitespace before comparing", async () => {
    // "  sku-b  " normalizes to "SKU-B", "SKU-a" to "SKU-A" — "SKU-A" wins,
    // and the stored value is the normalized form, not either raw SKU.
    expect(await skuMinFor(["  sku-b  ", "SKU-a"])).toBe("SKU-A");
  });

  it("picks the minimum across every variation", async () => {
    expect(await skuMinFor(["SKU-C", "SKU-A", "SKU-B"])).toBe("SKU-A");
  });

  it("selects under localeCompare, the ordering the column sorts by", async () => {
    // Punctuation is where localeCompare and code-unit `<` disagree: ICU
    // weighs "_" below letters, code units weigh it above. The stored value
    // must be the one the ORDER BY would rank first, or a row sorts by a
    // different SKU than it stores (PR 109 review).
    expect(await skuMinFor(["AA", "A_1"])).toBe("A_1");
  });

  it("is null when no variation has a SKU", async () => {
    expect(await skuMinFor([undefined, undefined])).toBeNull();
  });

  it("a blank SKU does not win over a real SKU on another variation", async () => {
    // A variation whose sku is present but whitespace-only normalizes to
    // null (normalizeSku), so it must not win the comparison.
    expect(await skuMinFor(["   ", "SKU-A"])).toBe("SKU-A");
  });

  it("a whitespace-only SKU reads the same as no SKU at all", async () => {
    expect(await skuMinFor(["   "])).toBeNull();
  });
});

// --------------------------------------------------------------------------
// Sweep safety. The sweep no longer just deletes cache rows — it feeds
// tombstoneDeletedObjects, which PERMANENTLY flips an ACTIVE ProductLink to
// TARGET_DELETED. A false positive there silently stops a product syncing until
// the merchant repairs it by hand, so "this row has the wrong syncStamp" must
// never be enough on its own.
// --------------------------------------------------------------------------

// One cached SquareItem row, only the columns the sweep filters on.
interface StaleRow {
  squareItemId: string;
  syncStamp: string | null;
  lastRefreshedAt: Date;
}

// Applies the sweep's own where clause to an in-memory row set, so these tests
// exercise the real filter rather than restating it.
function applyStaleWhere(where: PrismaCallArgs, rows: StaleRow[]): StaleRow[] {
  if (where.shop !== SHOP) return [];
  const cutoff: Date | undefined = where.lastRefreshedAt?.lt;
  return rows.filter((row) => {
    const stale = (where.OR as PrismaCallArgs[]).some((clause) =>
      clause.syncStamp === null
        ? row.syncStamp === null
        : row.syncStamp !== clause.syncStamp.not,
    );
    return stale && (!cutoff || row.lastRefreshedAt < cutoff);
  });
}

// Ids handed to the tombstone transaction (empty when it short-circuited).
function tombstonedItemIds(): string[] {
  const call = db.productLink.findMany.mock.calls.find(
    ([args]: [PrismaCallArgs]) => args?.where?.squareItemId?.in,
  );
  return call ? call[0].where.squareItemId.in : [];
}

// The snapshot every sweep test pulls: one item, no extra pages.
function stubSnapshotFetch(): void {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
    if (url.includes("/v2/catalog/search")) {
      return jsonResponse({ latest_time: WATERMARK });
    }
    if (url.includes("/v2/catalog/list")) {
      return jsonResponse({ objects: [itemObject] });
    }
    if (url.includes("/v2/inventory/counts/batch-retrieve")) {
      return jsonResponse({ counts: [] });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
}

describe("startFullRefresh — sweep tombstones only confidently-absent items", () => {
  it("spares an item exported to Square DURING the snapshot fetch", async () => {
    // Regression: the merchant clicks "Refresh library"; the catalog pull takes
    // minutes; mid-flight they export a product. publishProductToSquare records
    // an ACTIVE EXPORT link and refreshSingleItem(trustUncached) seeds the cache
    // row with syncStamp null — refreshSingleItem takes no refresh lock, so
    // nothing stops this. The new item is real, but it post-dates the snapshot,
    // so the raw stale set contains it and the tombstone would kill a link that
    // was created seconds ago.
    stubSnapshotFetch();
    const rows: StaleRow[] = [
      // Really gone from Square: last written by an earlier run.
      {
        squareItemId: "DELETED_IN_SQUARE",
        syncStamp: "previous-log",
        lastRefreshedAt: new Date(Date.now() - 60_000),
      },
      // Exported while this run was fetching.
      {
        squareItemId: "EXPORTED_MID_REFRESH",
        syncStamp: null,
        lastRefreshedAt: new Date(Date.now() + 60_000),
      },
    ];
    db.squareItem.findMany.mockImplementation(async (args: PrismaCallArgs) =>
      applyStaleWhere(args.where, rows).map((row) => ({
        squareItemId: row.squareItemId,
      })),
    );

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    expect(tombstonedItemIds()).toEqual(["DELETED_IN_SQUARE"]);
  });

  it("spares an item a per-item save rewrote with its OLD stamp mid-run", async () => {
    // Regression, narrower variant: writeCatalogSnapshot stamps ITEM1, then a
    // per-item save or bulk edit lands before the sweep. refreshSingleItem
    // deliberately re-writes the row with the stamp it read earlier — the
    // PREVIOUS run's — so a healthy, just-saved item reads as stale.
    stubSnapshotFetch();
    const rows: StaleRow[] = [
      {
        squareItemId: ITEM_ID,
        syncStamp: "previous-log",
        lastRefreshedAt: new Date(Date.now() + 60_000),
      },
    ];
    db.squareItem.findMany.mockImplementation(async (args: PrismaCallArgs) =>
      applyStaleWhere(args.where, rows).map((row) => ({
        squareItemId: row.squareItemId,
      })),
    );

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    // Nothing to tombstone, so the transaction short-circuits entirely: no
    // cache row deleted, no link touched.
    expect(tombstonedItemIds()).toEqual([]);
    expect(db.productLink.updateMany).not.toHaveBeenCalled();
  });
});

describe("startFullRefresh — fetch-phase failure", () => {
  it("marks the RefreshLog ERROR and writes nothing when the catalog fetch fails", async () => {
    // A socket failure is AMBIGUOUS and the catalog pull is a read, so the
    // shared provider-call policy retries it under the worker budget before
    // the run gives up (P2-9.2). Fake timers keep that backoff deterministic.
    vi.useFakeTimers();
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
        throw new Error("network down");
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(findLogUpdateCall(refreshLogId, "ERROR")).toBeDefined();

    // The watermark is read before the catalog pull but must only be persisted
    // once every write has landed. Advancing it here would make the next delta
    // skip everything this failed run should have written.
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();

    expect(db.squareItem.upsert).not.toHaveBeenCalled();
  });
});

describe("startFullRefresh — watermark request", () => {
  it("reads Square's clock with exactly ONE search request, even when Square returns a cursor", async () => {
    // Regression: the watermark read used to go through searchCatalogObjects,
    // which drains every page. `limit` is a page size, not a "stop after N",
    // so a 5000-item catalog meant ~5000 sequential requests on every connect.
    let searchCalls = 0;

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
      if (url.includes("/v2/catalog/search")) {
        searchCalls += 1;
        // Square hands back a cursor whenever more pages exist. Anything that
        // follows it here is walking the whole catalog. Throw on the second
        // call rather than letting the old code paginate forever and exhaust
        // the heap — an OOM is a crash, not a test failure.
        if (searchCalls > 1) {
          throw new Error(
            `watermark read followed the cursor: ${searchCalls} search requests`,
          );
        }
        return jsonResponse({
          objects: [],
          cursor: "page-2",
          latest_time: WATERMARK,
        });
      }
      if (url.includes("/v2/catalog/list"))
        return jsonResponse({ objects: [] });
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    expect(searchCalls).toBe(1);
    expect(db.squareConnection.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
      data: { catalogSyncedAt: new Date(WATERMARK) },
    });
  });

  it("does not send include_related_objects — no caller reads related objects", async () => {
    const bodies: string[] = [];
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
      if (url.includes("/v2/catalog/search")) {
        bodies.push(String(init?.body ?? ""));
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list"))
        return jsonResponse({ objects: [] });
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });

    expect(bodies[0]).not.toContain("include_related_objects");
  });
});

// The two Square clocks the Sidekick index keeps. The watermark Square reports
// is the newest catalog EDIT, which on a catalog nobody has touched is weeks
// old and stays weeks old however many refreshes succeed; it is published as
// the DATA clock and nothing else. What a full refresh additionally proves is
// that the index MATCHED Square at the moment it started reading, and that is
// the clock staleness is measured from.
describe("startFullRefresh — Sidekick verification clock", () => {
  it("dates the confirmation from before the crawl, not from Square's watermark", async () => {
    const runStartedAt = Date.now();
    db.sidekickReadState.findUnique.mockResolvedValue({
      shop: SHOP,
      squareDataAt: null,
      squareVerifiedAt: null,
      squareConnected: true,
      squareComplete: true,
    });
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: WATERMARK });
      }
      if (url.includes("/v2/catalog/list"))
        return jsonResponse({ objects: [] });
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await vi.waitFor(() => {
      expect(findLogUpdateCall(refreshLogId, "SUCCESS")).toBeDefined();
    });
    const [args] = await vi.waitFor(() => {
      const call = db.sidekickReadState.upsert.mock.calls.at(-1);
      expect(call).toBeDefined();
      return call!;
    });

    // The data clock is Square's own latest_time, verbatim.
    expect(args.update.squareDataAt).toEqual(new Date(WATERMARK));
    // The verification clock is this run's own start, which is a different
    // instant and the only one that says anything about whether the index is
    // current.
    expect(args.update.squareVerifiedAt).not.toEqual(new Date(WATERMARK));
    expect(args.update.squareVerifiedAt.getTime()).toBeGreaterThanOrEqual(
      runStartedAt,
    );
    expect(args.update.squareVerifiedAt.getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });
});
