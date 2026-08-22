import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { SquareApiError } from "../app/.server/square/client";
import { ItemNotFoundError, refreshSingleItem } from "../app/.server/square/refresh";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a";
const ITEM_ID = "ITEM1";
const CATALOG_OBJECT_PATH = `/v2/catalog/object/${encodeURIComponent(ITEM_ID)}?include_related_objects=true`;

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("refreshSingleItem — ownership guard", () => {
  it("throws ItemNotFoundError and never calls Square when the item isn't cached for this shop", async () => {
    db.squareItem.findUnique.mockResolvedValue(null);
    const fetchMock = vi.mocked(fetch);

    await expect(refreshSingleItem(SHOP, ITEM_ID)).rejects.toBeInstanceOf(ItemNotFoundError);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.refreshLog.create).not.toHaveBeenCalled();
    expect(db.squareItem.findUnique).toHaveBeenCalledWith({
      where: { shop_squareItemId: { shop: SHOP, squareItemId: ITEM_ID } },
    });
  });
});

describe("refreshSingleItem — Square says the object is gone", () => {
  beforeEach(() => {
    db.squareItem.findUnique.mockResolvedValue({
      id: "row-1",
      shop: SHOP,
      squareItemId: ITEM_ID,
      syncStamp: "old-log",
    });
  });

  it("deletes the cached row on a 404 from Square", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(CATALOG_OBJECT_PATH)) {
        return jsonResponse({ errors: [{ code: "NOT_FOUND" }] }, 404);
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const result = await refreshSingleItem(SHOP, ITEM_ID);

    expect(result).toEqual({ deleted: true });
    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
  });

  it("deletes the cached row when Square returns is_deleted: true", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(CATALOG_OBJECT_PATH)) {
        return jsonResponse({
          object: { type: "ITEM", id: ITEM_ID, is_deleted: true },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const result = await refreshSingleItem(SHOP, ITEM_ID);

    expect(result).toEqual({ deleted: true });
    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
  });

  it("records the error on the item row and the RefreshLog, then rethrows, on a 500", async () => {
    // A 500 is AMBIGUOUS and this is a read, so the shared provider-call
    // policy retries it under the worker budget before giving up (P2-9.2).
    // Fake timers keep that backoff deterministic instead of making the test
    // sit through it.
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(CATALOG_OBJECT_PATH)) {
        return jsonResponse({ errors: [{ code: "INTERNAL_ERROR" }] }, 500);
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const rejected = expect(refreshSingleItem(SHOP, ITEM_ID)).rejects.toBeInstanceOf(
      SquareApiError,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;

    // Bounded: the worker budget's five attempts, then a terminal failure.
    expect(fetchMock).toHaveBeenCalledTimes(5);

    expect(db.squareItem.update).toHaveBeenCalledTimes(1);
    const updateArgs = db.squareItem.update.mock.calls[0][0];
    expect(updateArgs.where).toEqual({
      shop_squareItemId: { shop: SHOP, squareItemId: ITEM_ID },
    });
    expect(updateArgs.data.refreshError).toContain("500");

    expect(db.refreshLog.update).toHaveBeenCalledTimes(1);
    const logArgs = db.refreshLog.update.mock.calls[0][0];
    expect(logArgs.data.status).toBe("ERROR");
    expect(logArgs.data.errorMessage).toContain("500");
  });
});

// --------------------------------------------------------------------------
// P2-7.1 — one item and its variations are ONE atomic generation.
//
// The parent SquareItem upsert used to run outside the transaction that wrote
// the variations, so a failure between them committed a parent describing a
// variation set that was never written: new name/price/variationCount over the
// previous generation's rows. These tests pin the parent, the variation
// upserts and the stale-variation delete inside a SINGLE transaction, so the
// database only ever holds a complete generation — the new one, or the old one.
// --------------------------------------------------------------------------

const VARIATION_A_ID = "VARA";
const VARIATION_B_ID = "VARB";

function itemObjectResponse() {
  return {
    object: {
      type: "ITEM",
      id: ITEM_ID,
      version: 2,
      item_data: {
        name: "Widget",
        variations: [
          {
            type: "ITEM_VARIATION",
            id: VARIATION_A_ID,
            item_variation_data: {
              item_id: ITEM_ID,
              name: "Regular",
              sku: "SKU-A",
              pricing_type: "FIXED_PRICING",
              price_money: { amount: 500, currency: "USD" },
              stockable: false,
              sellable: true,
            },
          },
          {
            type: "ITEM_VARIATION",
            id: VARIATION_B_ID,
            item_variation_data: {
              item_id: ITEM_ID,
              name: "Bulk",
              sku: "SKU-B",
              pricing_type: "VARIABLE_PRICING",
              stockable: false,
              sellable: true,
            },
          },
        ],
      },
    },
    related_objects: [],
  };
}

// Records WHICH transaction each cache write ran in. `txId: null` means no
// transaction was open — an unprotected write. Every transaction the process
// opens gets its own id, so the Sidekick index rebuild that follows a
// successful refresh can't be mistaken for the item's own transaction.
interface WriteTracker {
  writes: Array<{ op: string; txId: number | null }>;
  optionsById: Map<number, PrismaCallArgs>;
}

function trackItemWrites(
  db: PrismaMock,
  onVariationUpsert?: () => void,
): WriteTracker {
  const tracker: WriteTracker = { writes: [], optionsById: new Map() };
  const open: number[] = [];
  let nextTxId = 0;
  const currentTx = () => (open.length > 0 ? open[open.length - 1] : null);

  db.$transaction.mockImplementation(
    async (arg: PrismaCallArgs, options?: PrismaCallArgs) => {
      const txId = ++nextTxId;
      tracker.optionsById.set(txId, options);
      open.push(txId);
      try {
        // The array form evaluates its member promises BEFORE $transaction is
        // called, so those writes are (correctly) recorded with no open
        // transaction — which is exactly what makes the pre-fix split visible.
        return Array.isArray(arg) ? await Promise.all(arg) : await arg(db);
      } finally {
        open.pop();
      }
    },
  );

  db.squareItem.upsert.mockImplementation(async (args: PrismaCallArgs) => {
    tracker.writes.push({ op: "item.upsert", txId: currentTx() });
    return { id: "item-row-1", ...(args?.create ?? {}) };
  });
  // The revision-guarded write (to-do.md P2-6.1) applies the item's mutable
  // columns through a guarded updateMany; a non-zero count means the row was NOT
  // superseded by a newer revision, so the variation writes proceed.
  db.squareItem.updateMany.mockImplementation(async () => {
    tracker.writes.push({ op: "item.updateMany", txId: currentTx() });
    return { count: 1 };
  });
  db.squareVariation.upsert.mockImplementation(async (args: PrismaCallArgs) => {
    tracker.writes.push({ op: "variation.upsert", txId: currentTx() });
    onVariationUpsert?.();
    return { id: "variation-row-1", ...(args?.create ?? {}) };
  });
  db.squareVariation.updateMany.mockImplementation(async () => {
    tracker.writes.push({ op: "variation.updateMany", txId: currentTx() });
    return { count: 1 };
  });
  db.squareVariation.deleteMany.mockImplementation(async () => {
    tracker.writes.push({ op: "variation.deleteMany", txId: currentTx() });
    return { count: 0 };
  });

  return tracker;
}

describe("refreshSingleItem — atomic item + variation write", () => {
  beforeEach(() => {
    db.squareItem.findUnique.mockResolvedValue({
      id: "item-row-1",
      shop: SHOP,
      squareItemId: ITEM_ID,
      syncStamp: "old-log",
    });
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(CATALOG_OBJECT_PATH)) {
        return jsonResponse(itemObjectResponse());
      }
      if (url.includes("/v2/inventory/counts/batch-retrieve")) {
        return jsonResponse({ counts: [] });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
  });

  it("writes the parent, every variation and the stale-variation delete in ONE transaction", async () => {
    const tracker = trackItemWrites(db);

    await expect(refreshSingleItem(SHOP, ITEM_ID)).resolves.toEqual({
      deleted: false,
    });

    // Every cache write for this item ran inside a transaction. The parent's
    // mutable columns land through a revision-guarded updateMany (P2-6.1), and
    // each variation is a create-or-nothing upsert followed by its own guarded
    // updateMany — all inside the one interactive transaction (P2-7.1).
    expect(tracker.writes.map((write) => write.op)).toEqual([
      "item.updateMany",
      "variation.upsert",
      "variation.updateMany",
      "variation.upsert",
      "variation.updateMany",
      "variation.deleteMany",
    ]);
    const txIds = new Set(tracker.writes.map((write) => write.txId));
    expect(txIds.has(null)).toBe(false);
    // ...and it is the SAME transaction for all of them: the parent shares the
    // variations' transaction rather than committing ahead of them.
    expect(txIds.size).toBe(1);
    const itemTxId = tracker.writes[0].txId as number;

    // The stale-variation delete stays scoped to this shop's rows under this
    // item, keeping the surviving ids.
    const deleteWhere = db.squareVariation.deleteMany.mock.calls[0][0].where;
    expect(deleteWhere.shop).toBe(SHOP);
    expect(deleteWhere.itemId).toBe("item-row-1");
    expect(deleteWhere.squareVariationId.notIn).toEqual([
      VARIATION_A_ID,
      VARIATION_B_ID,
    ]);

    // Prisma's default interactive-transaction budget is 5s, and db.server.ts
    // sets no global transactionOptions — an item with a few hundred variations
    // issues that many sequential round trips, so the budget is raised here
    // deliberately rather than left to the default.
    const options = tracker.optionsById.get(itemTxId);
    expect(options.timeout).toBeGreaterThan(5_000);
    expect(options.maxWait).toBeGreaterThan(2_000);
  });

  it("keeps the parent inside the failing transaction when a variation write dies", async () => {
    // The second variation upsert fails (a constraint violation, a dropped
    // connection, a P2028). The parent write must be part of the SAME
    // transaction, so Postgres rolls it back with the variations and the
    // previous complete generation survives. Written outside, it would have
    // committed a parent that advertises a variation set nobody ever wrote.
    let variationCalls = 0;
    const tracker = trackItemWrites(db, () => {
      variationCalls += 1;
      if (variationCalls === 2) throw new Error("variation write failed");
    });

    await expect(refreshSingleItem(SHOP, ITEM_ID)).rejects.toThrow(
      "variation write failed",
    );

    const itemWrites = tracker.writes.filter(
      (write) => write.op === "item.updateMany",
    );
    expect(itemWrites).toHaveLength(1);
    // Nothing escaped the aborted transaction: every write, the parent
    // included, ran inside the one transaction that is now rolling back.
    const txIds = new Set(tracker.writes.map((write) => write.txId));
    expect(txIds.has(null)).toBe(false);
    expect(txIds.size).toBe(1);

    // The failure is still reported the usual way: the RefreshLog goes ERROR
    // (with the generic message an unrecognised error is sanitised to) and the
    // item row keeps a refreshError for the merchant.
    const logArgs = db.refreshLog.update.mock.calls[0][0];
    expect(logArgs.data.status).toBe("ERROR");
    expect(db.squareItem.update).toHaveBeenCalledTimes(1);
    expect(db.squareItem.update.mock.calls[0][0].data.refreshError).toEqual(
      expect.any(String),
    );
  });
});
