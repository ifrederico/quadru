import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
// The refresh invalidates the cached catalog comparison when it finishes;
// the mock lets the tests assert that without building a real context.
// normalizeSku is buildItemRow's real dependency (skuMin), not a spy target
// here, so it is restated rather than mocked away.
vi.mock("../app/.server/catalog-compare", () => ({
  clearComparisonContextCache: vi.fn(),
  normalizeSku: (sku: string | null | undefined) => {
    if (!sku) return null;
    const normalized = sku.trim().toUpperCase();
    return normalized.length > 0 ? normalized : null;
  },
}));

import prisma from "../app/db.server";
import { clearComparisonContextCache } from "../app/.server/catalog-compare";
import { startDeltaRefresh } from "../app/.server/square/refresh";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a";
const SINCE = new Date("2026-07-01T00:00:00.000Z");
// Square's clock on the FIRST page of the search response.
const FIRST_PAGE_TIME = "2026-07-02T00:00:00.000Z";
const LAST_PAGE_TIME = "2026-07-03T00:00:00.000Z";

const ITEM_ID = "ITEM1";
const VARIATION_ID = "VAR1";
const CATEGORY_ID = "CAT1";
const UNIT_ID = "UNIT1";

const itemObject = {
  type: "ITEM",
  id: ITEM_ID,
  version: 3,
  item_data: {
    name: "Earl Grey",
    categories: [{ id: CATEGORY_ID }],
    reporting_category: { id: CATEGORY_ID },
    variations: [
      {
        type: "ITEM_VARIATION",
        id: VARIATION_ID,
        item_variation_data: {
          item_id: ITEM_ID,
          name: "100g",
          sku: "EG-100",
          price_money: { amount: 1200, currency: "USD" },
          stockable: true,
        },
      },
    ],
  },
};

const categoryObject = {
  type: "CATEGORY",
  id: CATEGORY_ID,
  category_data: { name: "Black Tea" },
};

// Every fetch the delta path can make. Tests override `search` / `batch` to
// shape the scenario; everything else answers empty so an unexpected call
// surfaces as a thrown "Unexpected fetch" rather than a silent pass.
function stubFetch(options: {
  searchPages?: unknown[];
  batchResponse?: unknown;
  onBatch?: (body: { object_ids?: string[] }) => void;
  searchThrows?: boolean;
}) {
  const pages = options.searchPages ?? [
    { objects: [], latest_time: FIRST_PAGE_TIME },
  ];
  let pageIndex = 0;

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/v2/catalog/search")) {
      if (options.searchThrows) throw new Error("network down");
      const page = pages[Math.min(pageIndex, pages.length - 1)];
      pageIndex += 1;
      return jsonResponse(page as object);
    }
    if (url.includes("/v2/catalog/batch-retrieve")) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      options.onBatch?.(body);
      return jsonResponse((options.batchResponse ?? { objects: [] }) as object);
    }
    if (url.includes("/v2/inventory/counts/batch-retrieve")) {
      return jsonResponse({ counts: [] });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
}

async function waitForLogStatus(status: string) {
  await vi.waitFor(() => {
    const call = db.refreshLog.update.mock.calls.find(
      ([args]: [PrismaCallArgs]) => args.data?.status === status,
    );
    expect(call).toBeDefined();
  });
}

beforeEach(() => {
  // One RefreshLock row per shop, exactly as in Postgres — start each test
  // from "no lease has ever been taken".
  db.__seedRefreshLease(null);
  db.squareConnection.findUnique.mockResolvedValue(
    makeSquareConnection(SHOP, { catalogSyncedAt: SINCE }),
  );
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("startDeltaRefresh — baseline", () => {
  it("runs a FULL refresh when there is no watermark yet", async () => {
    // Without begin_time, SearchCatalogObjects returns the entire catalog —
    // which the delta path would upsert without ever sweeping.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { catalogSyncedAt: null }),
    );
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/locations")) return jsonResponse({ locations: [] });
      if (url.includes("/v2/catalog/search")) {
        return jsonResponse({ latest_time: FIRST_PAGE_TIME });
      }
      if (url.includes("/v2/catalog/list"))
        return jsonResponse({ objects: [] });
      throw new Error(`Unexpected fetch to ${url}`);
    });

    await startDeltaRefresh(SHOP);

    const created = db.refreshLog.create.mock.calls.map(
      ([args]: [PrismaCallArgs]) => args.data.type,
    );
    expect(created).toContain("FULL");
    expect(created).not.toContain("DELTA");
  });

  it("returns null and starts nothing when the shop has no Square connection", async () => {
    db.squareConnection.findUnique.mockResolvedValue(null);

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();
    expect(db.refreshLog.create).not.toHaveBeenCalled();
  });

  it("never throws, even when the database is down", async () => {
    // Its callers are the OAuth callback (one redirect from Square's consent
    // screen), the dashboard loader, and a webhook that owes Square a 2xx.
    // None of them can afford an exception from a background sync.
    db.squareConnection.findUnique.mockRejectedValue(new Error("db down"));

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();
  });

  it("never throws when the log row can't be created", async () => {
    db.refreshLog.create.mockRejectedValue(new Error("db down"));

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();
  });
});

describe("startDeltaRefresh — revoked grant", () => {
  // A latched auth failure: Square definitively rejected our credentials, so
  // markAuthFailed stamped the connection. Every call from here 401s until the
  // merchant reconnects. The drain already gates on this; these cover the
  // request-handler entry point, which the on-open self-heal in
  // app/routes/app._index.tsx drives.
  const AUTH_FAILED_AT = new Date("2026-07-27T01:52:00.000Z");

  it("starts nothing once the Square grant is revoked", async () => {
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        catalogSyncedAt: SINCE,
        authFailedAt: AUTH_FAILED_AT,
      }),
    );
    stubFetch({ searchPages: [{ objects: [], latest_time: FIRST_PAGE_TIME }] });

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();

    // Bailing BEFORE the log row matters as much as skipping the Square call:
    // the newest RefreshLog drives the dashboard's "last refresh failed"
    // banner, and isSyncStaleOnOpen measures from its completedAt — so an
    // ERROR row here is what re-armed the on-open self-heal 15 minutes later,
    // for as long as the merchant kept opening the app.
    expect(db.refreshLog.create).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not escalate to a full refresh when there is also no watermark", async () => {
    // The no-baseline branch runs a FULL refresh, which 401s just as hard.
    // The gate has to sit above it, not below.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        catalogSyncedAt: null,
        authFailedAt: AUTH_FAILED_AT,
      }),
    );

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();

    expect(db.refreshLog.create).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("still runs once the merchant reconnects and persistTokens clears the stamp", async () => {
    // The reconnect path (app.square-auth-complete.tsx) calls startDeltaRefresh
    // right after persistTokens, which clears authFailedAt. Gating on a stale
    // read would strand a shop that just fixed its connection.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        catalogSyncedAt: SINCE,
        authFailedAt: null,
      }),
    );
    stubFetch({ searchPages: [{ objects: [], latest_time: FIRST_PAGE_TIME }] });

    await expect(startDeltaRefresh(SHOP)).resolves.not.toBeNull();
    await waitForLogStatus("SUCCESS");
  });
});

describe("startDeltaRefresh — sweep gating", () => {
  it("never sweeps: a delta only stamps what it touched, so a sweep would delete the whole cache", async () => {
    stubFetch({ searchPages: [{ objects: [], latest_time: FIRST_PAGE_TIME }] });

    const { refreshLogId } = (await startDeltaRefresh(SHOP))!;
    await waitForLogStatus("SUCCESS");

    // sweepStale's signature: a syncStamp-based OR filter. Nothing in the
    // delta path may ever issue one.
    const sweepCalls = db.squareItem.deleteMany.mock.calls.filter(
      ([args]: [PrismaCallArgs]) => args.where?.OR !== undefined,
    );
    expect(sweepCalls).toHaveLength(0);
    expect(db.squareCategory.deleteMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ OR: expect.anything() }),
      }),
    );
    expect(refreshLogId).toBeDefined();
  });
});

describe("startDeltaRefresh — watermark discipline", () => {
  it("advances the watermark to the FIRST page's latest_time, not the last", async () => {
    // A paginated begin_time search is not a consistent snapshot. Taking the
    // last page's (later) timestamp would skip an object edited behind the
    // cursor; the first page's is the earliest an interleaved edit could land.
    stubFetch({
      searchPages: [
        { objects: [], cursor: "page2", latest_time: FIRST_PAGE_TIME },
        { objects: [], latest_time: LAST_PAGE_TIME },
      ],
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareConnection.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
      data: { catalogSyncedAt: new Date(FIRST_PAGE_TIME) },
    });
  });

  it("does not advance the watermark when the sync throws", async () => {
    stubFetch({ searchThrows: true });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("ERROR");

    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
  });

  it("leaves the watermark alone when Square returns no latest_time", async () => {
    stubFetch({ searchPages: [{ objects: [] }] });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
  });
});

describe("startDeltaRefresh — deletions", () => {
  it("deletes an item Square reports as is_deleted, without re-fetching it", async () => {
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        {
          objects: [{ type: "ITEM", id: ITEM_ID, is_deleted: true }],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
    // A deleted item must not end up in the affected set.
    expect(objectIdsAsked.flat()).not.toContain(ITEM_ID);
  });

  it("nulls out items pointing at a deleted category, so no dangling name renders", async () => {
    stubFetch({
      searchPages: [
        {
          objects: [{ type: "CATEGORY", id: CATEGORY_ID, is_deleted: true }],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareCategory.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareCategoryId: CATEGORY_ID },
    });
    expect(db.squareItem.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, categorySquareId: CATEGORY_ID },
      data: { categorySquareId: null, categoryName: null },
    });
  });
});

describe("startDeltaRefresh — reverse lookups", () => {
  it("patches a category rename in place instead of re-fetching every item", async () => {
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        { objects: [categoryObject], latest_time: FIRST_PAGE_TIME },
      ],
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareItem.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, categorySquareId: CATEGORY_ID },
      data: { categoryName: "Black Tea" },
    });
    // A rename can fan out to thousands of items; none of them get re-fetched.
    expect(objectIdsAsked.flat()).toHaveLength(0);
  });

  it("resolves a deleted variation's parent from our cache — the stub carries no item_id", async () => {
    // Square returns deleted objects as bare stubs: no item_variation_data,
    // so the payload cannot tell us which item just lost a variation.
    db.squareVariation.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        {
          objects: [
            { type: "ITEM_VARIATION", id: VARIATION_ID, is_deleted: true },
          ],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      batchResponse: { objects: [itemObject] },
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(objectIdsAsked.flat()).toContain(ITEM_ID);
    expect(db.squareItem.upsert).toHaveBeenCalled();
  });

  it("rebuilds items whose measurement unit was renamed", async () => {
    // A unit rename bumps no item's version, but every variation that
    // references it now caches a stale unitName (and its item a stale
    // soldByText).
    db.squareVariation.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        {
          objects: [{ type: "MEASUREMENT_UNIT", id: UNIT_ID }],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      batchResponse: { objects: [itemObject] },
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    // Shop scope and the unit fan-out predicate are the contract; the
    // projection is not, so a widened select is not a failure here.
    expect(db.squareVariation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: SHOP, measurementUnitId: { in: [UNIT_ID] } },
      }),
    );
    expect(objectIdsAsked.flat()).toContain(ITEM_ID);
  });

  it("deletes an affected item that batch-retrieve does not return", async () => {
    db.squareVariation.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    stubFetch({
      searchPages: [
        {
          objects: [
            { type: "ITEM_VARIATION", id: VARIATION_ID, is_deleted: true },
          ],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      // Square answered 200 and omitted the item: it no longer exists.
      batchResponse: { objects: [] },
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
  });
});

describe("startDeltaRefresh — writes", () => {
  it("stamps written rows with the delta's own log id", async () => {
    stubFetch({
      searchPages: [{ objects: [itemObject], latest_time: FIRST_PAGE_TIME }],
      batchResponse: {
        objects: [itemObject],
        related_objects: [categoryObject],
      },
    });

    const { refreshLogId } = (await startDeltaRefresh(SHOP))!;
    await waitForLogStatus("SUCCESS");

    const [upsertArgs] = db.squareItem.upsert.mock.calls[0];
    expect(upsertArgs.create.syncStamp).toBe(refreshLogId);
    // Distinct from any future FULL's log id, so it can neither shield this
    // row from a legitimate sweep nor be mistaken for one.
    expect(refreshLogId).toMatch(/^mock-log-/);
  });

  it("re-derives categoryName from the batch-retrieve related objects", async () => {
    stubFetch({
      searchPages: [{ objects: [itemObject], latest_time: FIRST_PAGE_TIME }],
      batchResponse: {
        objects: [itemObject],
        related_objects: [categoryObject],
      },
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    const [upsertArgs] = db.squareItem.upsert.mock.calls[0];
    expect(upsertArgs.create.categoryName).toBe("Black Tea");
  });
});

describe("startDeltaRefresh — lease contention", () => {
  it("drops silently when a refresh already holds the lease, leaving no failed log", async () => {
    // The next delta re-scans the same window, since the watermark hasn't
    // moved. Marking this ERROR would show "last refresh failed" in the
    // dashboard for a refresh that was merely redundant.
    const now = new Date();
    db.__seedRefreshLease({
      shop: SHOP,
      refreshLogId: "other-log",
      ownerId: "refresh-other-process",
      fencingToken: 42n,
      lockedAt: now,
      leaseUntil: new Date(now.getTime() + 60_000), // live, not stealable
      heartbeatAt: now,
    });
    stubFetch({});

    await expect(startDeltaRefresh(SHOP)).resolves.toBeNull();

    expect(db.refreshLog.delete).toHaveBeenCalled();
    const errorUpdates = db.refreshLog.update.mock.calls.filter(
      ([args]: [PrismaCallArgs]) => args.data?.status === "ERROR",
    );
    expect(errorUpdates).toHaveLength(0);
  });
});

describe("isSyncStaleOnOpen", () => {
  const NOW = new Date("2026-07-09T12:00:00.000Z").getTime();
  const log = (overrides: Record<string, unknown> = {}) => ({
    status: "SUCCESS",
    startedAt: new Date(NOW - 60 * 60 * 1000),
    completedAt: new Date(NOW - 60 * 60 * 1000),
    ...overrides,
  });

  it("never syncs without a baseline — startDeltaRefresh would escalate to a full dump", async () => {
    // A shop whose Square catalog is genuinely empty never gets a watermark,
    // so keying off staleness alone would full-refresh on every page load.
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    expect(isSyncStaleOnOpen(null, log(), NOW)).toBe(false);
  });

  it("syncs when the last refresh finished longer ago than the window", async () => {
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    expect(isSyncStaleOnOpen(SINCE, log(), NOW)).toBe(true);
  });

  it("does not sync when the last refresh is recent", async () => {
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    const recent = log({ completedAt: new Date(NOW - 60 * 1000) });
    expect(isSyncStaleOnOpen(SINCE, recent, NOW)).toBe(false);
  });

  it("does not stack a sync on top of a running one", async () => {
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    const running = log({ status: "RUNNING", completedAt: null });
    expect(isSyncStaleOnOpen(SINCE, running, NOW)).toBe(false);
  });

  it("syncs when there is a baseline but no refresh log at all", async () => {
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    expect(isSyncStaleOnOpen(SINCE, null, NOW)).toBe(true);
  });

  it("falls back to startedAt when an errored log never completed", async () => {
    const { isSyncStaleOnOpen } = await import("../app/.server/square/refresh");
    const stuck = log({ status: "ERROR", completedAt: null });
    expect(isSyncStaleOnOpen(SINCE, stuck, NOW)).toBe(true);
  });
});

describe("startDeltaRefresh — deleted references", () => {
  it("rebuilds items referencing a DELETED image, clearing the dead URL", async () => {
    // Regression: a `!is_deleted` guard used to drop deleted IMAGE objects
    // before the reverse lookup. Deleting an image doesn't bump the referencing
    // item's version, so nothing else would ever repair its imageUrl.
    db.squareItem.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        {
          objects: [{ type: "IMAGE", id: "IMG1", is_deleted: true }],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      batchResponse: { objects: [itemObject] },
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(objectIdsAsked.flat()).toContain(ITEM_ID);
  });

  it("rebuilds items referencing a DELETED measurement unit", async () => {
    db.squareVariation.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    const objectIdsAsked: string[][] = [];
    stubFetch({
      searchPages: [
        {
          objects: [
            { type: "MEASUREMENT_UNIT", id: UNIT_ID, is_deleted: true },
          ],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      batchResponse: { objects: [itemObject] },
      onBatch: (body) => objectIdsAsked.push(body.object_ids ?? []),
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    // Shop scope and the unit fan-out predicate are the contract; the
    // projection is not, so a widened select is not a failure here.
    expect(db.squareVariation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: SHOP, measurementUnitId: { in: [UNIT_ID] } },
      }),
    );
    expect(objectIdsAsked.flat()).toContain(ITEM_ID);
  });

  it("resolves changed variations' parents in ONE query, not one per variation", async () => {
    db.squareVariation.findMany.mockResolvedValue([{ squareItemId: ITEM_ID }]);
    stubFetch({
      searchPages: [
        {
          objects: [
            { type: "ITEM_VARIATION", id: "V1", is_deleted: true },
            { type: "ITEM_VARIATION", id: "V2", is_deleted: true },
            { type: "ITEM_VARIATION", id: "V3", is_deleted: true },
          ],
          latest_time: FIRST_PAGE_TIME,
        },
      ],
      batchResponse: { objects: [itemObject] },
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(db.squareVariation.findUnique).not.toHaveBeenCalled();
    // The point is the single batched predicate, not the projection.
    expect(db.squareVariation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: SHOP, squareVariationId: { in: ["V1", "V2", "V3"] } },
      }),
    );
  });
});

describe("startDeltaRefresh — lease ownership", () => {
  it("aborts without writing when its lease was taken mid-flight", async () => {
    // wipeSquareCache (merchant change) or a steal replaces the lease. The old
    // run must not write its now-worthless snapshot.
    stubFetch({
      searchPages: [{ objects: [itemObject], latest_time: FIRST_PAGE_TIME }],
      batchResponse: { objects: [itemObject] },
    });
    // Acquire succeeds, then every guarded renewal matches no row — which is
    // exactly what a stolen lease looks like from the loser's side.
    db.refreshLock.updateMany.mockResolvedValue({ count: 0 });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("ERROR");

    expect(db.squareItem.upsert).not.toHaveBeenCalled();
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
    const [args] = db.refreshLog.update.mock.calls.find(
      ([a]: [PrismaCallArgs]) => a.data?.status === "ERROR",
    )!;
    // Not a failure the merchant should be told to retry.
    expect(args.data.errorMessage).toBe("Superseded by a newer refresh");
  });

  it("renews and releases only its own lease, never a successor's", async () => {
    stubFetch({ searchPages: [{ objects: [], latest_time: FIRST_PAGE_TIME }] });

    const { refreshLogId } = (await startDeltaRefresh(SHOP))!;
    await waitForLogStatus("SUCCESS");

    const lease = db.__refreshLease();
    expect(db.refreshLock.updateMany.mock.calls.length).toBeGreaterThan(0);
    for (const [args] of db.refreshLock.updateMany.mock.calls) {
      expect(args.where).toMatchObject({
        shop: SHOP,
        ownerId: expect.stringMatching(/^refresh-/),
        fencingToken: expect.anything(),
      });
    }
    // Freed, not deleted — the row carries the monotonic fencing token.
    expect(db.refreshLock.delete).not.toHaveBeenCalled();
    expect(lease.refreshLogId).toBeNull();
    expect(refreshLogId).toBeTruthy();
  });
});

describe("startDeltaRefresh — comparison cache invalidation", () => {
  // The fresh-install bug: Home computes (and caches) the comparison while
  // the Square tables are still empty, the refresh finishes seconds later,
  // and without invalidation the metrics keep reporting zero Square items
  // right next to the "N items fetched" success line.
  it("clears the shop's cached comparison after a successful refresh", async () => {
    vi.mocked(clearComparisonContextCache).mockClear();
    stubFetch({});

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");

    expect(clearComparisonContextCache).toHaveBeenCalledWith(SHOP);
  });

  it("leaves the cache alone when the sync throws", async () => {
    vi.mocked(clearComparisonContextCache).mockClear();
    stubFetch({ searchThrows: true });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("ERROR");

    expect(clearComparisonContextCache).not.toHaveBeenCalled();
  });
});

// The Sidekick index carries TWO Square clocks and a delta moves only one of
// them. squareDataAt is Square's own latest_time (the newest catalog CHANGE),
// so on a catalog nobody has edited it cannot move at all; squareVerifiedAt is
// when a refresh last CONFIRMED the index against Square, which is the question
// staleness actually asks. Before the split, a shop like the owner's, with
// daily successful deltas and a catalog last edited a week earlier, reported
// "Square: stale" to Sidekick forever.
describe("startDeltaRefresh — Sidekick verification clock", () => {
  async function lastReadStateUpsert(): Promise<PrismaCallArgs> {
    // The read-model write is the last thing the run does, AFTER the log row is
    // marked SUCCESS, so waiting on the log is not enough to observe it.
    return vi.waitFor(() => {
      const call = db.sidekickReadState.upsert.mock.calls.at(-1);
      expect(call).toBeDefined();
      return call![0];
    });
  }

  it("confirms the index even when Square reports nothing changed", async () => {
    // The quiet catalog. Square answers the begin_time window with no objects
    // and the same latest_time the watermark already held, so there is nothing
    // to write and nothing to advance, and that empty answer is the strongest
    // proof available that the index still matches Square.
    const runStartedAt = Date.now();
    db.sidekickReadState.findUnique.mockResolvedValue({
      shop: SHOP,
      squareDataAt: SINCE,
      squareVerifiedAt: null,
      squareConnected: true,
      squareComplete: true,
    });
    stubFetch({
      searchPages: [{ objects: [], latest_time: SINCE.toISOString() }],
    });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("SUCCESS");
    const args = await lastReadStateUpsert();

    // The data clock stands exactly where it stood: nothing was edited.
    expect(args.update.squareDataAt).toEqual(SINCE);
    // The verification clock moves to when this run started reading Square.
    expect(args.update.squareVerifiedAt.getTime()).toBeGreaterThanOrEqual(
      runStartedAt,
    );
    expect(args.update.squareVerifiedAt.getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });

  it("leaves both clocks alone when the sync fails", async () => {
    // A failed delta confirms nothing. The read-model write is on the success
    // path only, so the index keeps whatever it last proved.
    stubFetch({ searchThrows: true });

    await startDeltaRefresh(SHOP);
    await waitForLogStatus("ERROR");

    expect(db.sidekickReadState.upsert).not.toHaveBeenCalled();
  });
});
