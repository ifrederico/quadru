import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaCallArgs, type PrismaMock } from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import type { CatalogObject } from "../app/.server/square/catalog";
import {
  RefreshAlreadyRunningError,
  getLatestRefreshLog,
  startFullRefresh,
} from "../app/.server/square/refresh";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a";
const STALE_RUNNING_MS = 20 * 60 * 1000;

// A lease held by ANOTHER process. `leaseUntil` — not age — decides whether it
// is stealable, which is the whole point of P2-7.2: a holder that keeps
// renewing is alive however long it has been running.
function otherLease(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    shop: SHOP,
    refreshLogId: "other-log-id",
    ownerId: "refresh-other-process",
    fencingToken: 100n,
    lockedAt: now,
    leaseUntil: new Date(now.getTime() + 60_000),
    heartbeatAt: now,
    ...overrides,
  };
}

const ITEM_ID = "ITEM1";
const itemObject: CatalogObject = {
  type: "ITEM",
  id: ITEM_ID,
  version: 1,
  present_at_all_locations: true,
  item_data: {
    name: "Widget",
    product_type: "REGULAR",
    is_archived: false,
    variations: [
      {
        type: "ITEM_VARIATION",
        id: "VARA",
        item_variation_data: {
          item_id: ITEM_ID,
          name: "Regular",
          sku: "SKU-A",
          ordinal: 0,
          pricing_type: "FIXED_PRICING",
          price_money: { amount: 500, currency: "USD" },
          stockable: true,
          sellable: true,
        },
      },
    ],
  },
};

/** Square answers for a full refresh. `onList` fires when the catalog list page
 *  is served — the deterministic hook for "something happened mid-fetch". */
function stubSquare(
  options: { objects?: CatalogObject[]; onList?: () => void } = {},
) {
  const fetchMock = vi.mocked(fetch);
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/v2/locations")) {
      return jsonResponse({
        locations: [{ id: "LOC1", name: "Main", status: "ACTIVE" }],
      });
    }
    if (url.includes("/v2/catalog/search")) {
      return jsonResponse({ latest_time: "2026-07-09T00:00:00.000Z" });
    }
    if (url.includes("/v2/catalog/list")) {
      options.onList?.();
      return jsonResponse({ objects: options.objects ?? [] });
    }
    if (url.includes("/v2/inventory/counts/batch-retrieve")) {
      return jsonResponse({ counts: [] });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
}

async function createdLogFrom(callIndex = 0) {
  return db.refreshLog.create.mock.results[callIndex].value;
}

function waitForLogStatus(logId: string, status: string) {
  return vi.waitFor(() => {
    const call = db.refreshLog.update.mock.calls.find(
      ([args]: [PrismaCallArgs]) =>
        args.where?.id === logId && args.data?.status === status,
    );
    expect(call).toBeDefined();
    return call;
  });
}

beforeEach(() => {
  // The lease row is process-wide state in the mock, exactly as it is one row
  // in Postgres. Start every test from "no lease has ever been taken".
  db.__seedRefreshLease(null);
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("startFullRefresh — lease contention", () => {
  it("loses to a live lease and leaves the holder's row untouched", async () => {
    const held = otherLease();
    db.__seedRefreshLease(held);
    stubSquare();

    await expect(startFullRefresh(SHOP)).rejects.toBeInstanceOf(
      RefreshAlreadyRunningError,
    );

    // The redundant log row is DELETED, not marked ERROR. getLatestRefreshLog
    // picks the newest startedAt, so an ERROR row written here would hide the
    // refresh that is genuinely running behind a critical "last refresh failed"
    // banner — for a merchant press that was merely redundant, and that the
    // route already answers with an info banner. Same policy as every other
    // contention branch; they share openRefreshRun.
    const createdLog = await createdLogFrom(0);
    expect(db.refreshLog.delete).toHaveBeenCalledWith({
      where: { id: createdLog.id },
    });
    const markedError = db.refreshLog.update.mock.calls.some(
      ([args]: [PrismaCallArgs]) => args.data?.status === "ERROR",
    );
    expect(markedError).toBe(false);

    // The conditional acquire changed nothing: same owner, same token, and the
    // holder's log was NOT marked interrupted.
    expect(db.__refreshLease()).toMatchObject({
      refreshLogId: "other-log-id",
      ownerId: "refresh-other-process",
      fencingToken: 100n,
    });
    expect(db.refreshLog.updateMany).not.toHaveBeenCalled();
    // The stale-lock delete/recreate race is gone — nothing deletes the row.
    expect(db.refreshLock.delete).not.toHaveBeenCalled();
  });

  it("steals an EXPIRED lease with a strictly greater fencing token", async () => {
    const expired = otherLease({
      leaseUntil: new Date(Date.now() - 1_000),
      fencingToken: 100n,
    });
    db.__seedRefreshLease(expired);
    stubSquare();

    const { refreshLogId } = await startFullRefresh(SHOP);

    // The dead holder's log is closed...
    expect(db.refreshLog.updateMany).toHaveBeenCalledWith({
      where: { id: "other-log-id", status: "RUNNING" },
      data: expect.objectContaining({
        status: "ERROR",
        errorMessage: expect.stringContaining("interrupted"),
      }),
    });
    // ...and the lease is ours under a token the victim can never match again.
    const lease = db.__refreshLease();
    expect(lease.refreshLogId).toBe(refreshLogId);
    expect(lease.fencingToken > 100n).toBe(true);

    await waitForLogStatus(refreshLogId, "SUCCESS");
  });
});

describe("startFullRefresh — lease renewal", () => {
  it("renews under (shop, ownerId, fencingToken) and frees the row without deleting it", async () => {
    stubSquare({ objects: [itemObject] });

    const { refreshLogId } = await startFullRefresh(SHOP);
    await waitForLogStatus(refreshLogId, "SUCCESS");

    const lease = db.__refreshLease();
    // Every renewal/release is guarded on our own identity, never on `shop`
    // alone — a run whose lease was stolen must not extend or free another's.
    expect(db.refreshLock.updateMany.mock.calls.length).toBeGreaterThan(0);
    for (const [args] of db.refreshLock.updateMany.mock.calls) {
      expect(args.where).toMatchObject({
        shop: SHOP,
        ownerId: expect.stringMatching(/^refresh-/),
        fencingToken: expect.anything(),
      });
    }
    // Released, not deleted: the row carries the monotonic token, so it has to
    // outlive the refresh that used it.
    expect(db.refreshLock.delete).not.toHaveBeenCalled();
    expect(lease).not.toBeNull();
    expect(lease.refreshLogId).toBeNull();
    expect(lease.leaseUntil.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("aborts without writing when a renewal reports the lease is gone", async () => {
    stubSquare({ objects: [itemObject] });
    // The successor took over while we were fetching: our guarded renewal
    // matches no row.
    db.refreshLock.updateMany.mockResolvedValue({ count: 0 });

    const { refreshLogId } = await startFullRefresh(SHOP);
    const [args] = (await waitForLogStatus(refreshLogId, "ERROR"))!;

    expect(db.squareItem.upsert).not.toHaveBeenCalled();
    expect(db.squareLocation.upsert).not.toHaveBeenCalled();
    expect(db.squareConnection.updateMany).not.toHaveBeenCalled();
    // Not a failure the merchant should be told to retry.
    expect(args.data.errorMessage).toBe("Superseded by a newer refresh");
  });
});

describe("startFullRefresh — fencing token on every catalog write", () => {
  it("writes nothing after a successor takes the lease, even if renewal still says yes", async () => {
    // The fence is the LAST line of defence: a worker can be stalled between
    // its renewal and its write (GC pause, slow socket) and come back after the
    // successor took over. Renewal is pinned to "still yours" here precisely to
    // isolate the fence — only the token check inside the write transaction can
    // stop this run.
    db.refreshLock.updateMany.mockResolvedValue({ count: 1 });
    stubSquare({
      objects: [itemObject],
      onList: () => {
        db.__seedRefreshLease(
          otherLease({
            refreshLogId: "successor-log",
            ownerId: "refresh-successor",
            fencingToken: 999n,
          }),
        );
      },
    });

    const { refreshLogId } = await startFullRefresh(SHOP);
    const [args] = (await waitForLogStatus(refreshLogId, "ERROR"))!;

    // Not one row of the superseded snapshot lands.
    expect(db.squareItem.upsert).not.toHaveBeenCalled();
    expect(db.squareVariation.upsert).not.toHaveBeenCalled();
    expect(db.squareLocation.upsert).not.toHaveBeenCalled();
    expect(db.squareCategory.upsert).not.toHaveBeenCalled();
    expect(args.data.errorMessage).toBe("Superseded by a newer refresh");
    // And the successor's lease is exactly as it left it.
    expect(db.__refreshLease()).toMatchObject({
      ownerId: "refresh-successor",
      fencingToken: 999n,
    });
  });
});

describe("getLatestRefreshLog", () => {
  it("marks a long-RUNNING log ERROR once no live lease backs it", async () => {
    db.refreshLog.findFirst.mockResolvedValue({
      id: "log-x",
      shop: SHOP,
      status: "RUNNING",
      startedAt: new Date(Date.now() - (STALE_RUNNING_MS + 60 * 1000)), // 21 min old.
    });
    db.__seedRefreshLease(
      otherLease({
        refreshLogId: "log-x",
        leaseUntil: new Date(Date.now() - 1_000), // expired: nobody is renewing.
      }),
    );

    const result = await getLatestRefreshLog(SHOP);

    expect(db.refreshLog.update).toHaveBeenCalledWith({
      where: { id: "log-x" },
      data: expect.objectContaining({
        status: "ERROR",
        errorMessage: expect.stringContaining("interrupted"),
      }),
    });
    // The expired lease is left alone: the next refresh takes it over in one
    // conditional statement instead of deleting and recreating it.
    expect(db.refreshLock.delete).not.toHaveBeenCalled();
    expect(db.refreshLock.deleteMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: "log-x", status: "ERROR" });
  });

  it("leaves a long-RUNNING log alone while its lease is still being renewed", async () => {
    // The old fixed-age rule failed a refresh purely for taking longer than 20
    // minutes. A live lease is proof of life, so the log stays RUNNING.
    const runningLog = {
      id: "log-long",
      shop: SHOP,
      status: "RUNNING",
      startedAt: new Date(Date.now() - (STALE_RUNNING_MS + 60 * 1000)),
    };
    db.refreshLog.findFirst.mockResolvedValue(runningLog);
    db.__seedRefreshLease(
      otherLease({
        refreshLogId: "log-long",
        leaseUntil: new Date(Date.now() + 60_000),
        heartbeatAt: new Date(),
      }),
    );

    const result = await getLatestRefreshLog(SHOP);

    expect(db.refreshLog.update).not.toHaveBeenCalled();
    expect(result).toBe(runningLog);
  });

  it("leaves a recent RUNNING log untouched", async () => {
    const recentLog = {
      id: "log-y",
      shop: SHOP,
      status: "RUNNING",
      startedAt: new Date(Date.now() - 60 * 1000), // 1 min old.
    };
    db.refreshLog.findFirst.mockResolvedValue(recentLog);

    const result = await getLatestRefreshLog(SHOP);

    expect(db.refreshLog.update).not.toHaveBeenCalled();
    expect(db.refreshLock.delete).not.toHaveBeenCalled();
    expect(result).toBe(recentLog);
  });
});
