import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";
import { makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
// The completion path clears the cached comparison when a refresh lands; mock it
// so these tests never build a real context. (Not reached by the injected-runner
// or contention cases, but keeps the module import side-effect-free.)
vi.mock("../app/.server/catalog-compare", () => ({
  clearComparisonContextCache: vi.fn(),
}));

import prisma from "../app/db.server";
import {
  DELTA_DEBOUNCE_MS,
  drainDueRefreshTriggers,
  scheduleDeltaRefresh,
  type TriggerRunOutcome,
} from "../app/.server/square/refresh";

// P1-2.4 replaced the process-local setTimeout debounce and the detached,
// discard-on-contention refresh with a durable SquareRefreshTrigger row plus a
// completion-aware drain. These tests pin the durability contract:
//  - a burst coalesces into one owed, debounced trigger (no in-memory timer);
//  - a trigger is cleared ONLY after its delta completes;
//  - a trigger that contends with a running refresh is RETAINED, never dropped;
//  - a trigger is not lost if the process is interrupted mid-refresh;
//  - a shop the operator has silenced (autoRefreshEnabled off) is skipped by the
//    drain and its trigger retained — durability is exactly why the kill switch
//    has to be honoured HERE and not only where triggers are scheduled.

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a";

beforeEach(() => {
  // The RefreshLock row is one row per shop and outlives a single test, just
  // as it outlives a single refresh — reset it between cases.
  db.__seedRefreshLease(null);
});

function dueTrigger(shop: string, runAfter: Date) {
  return { shop, runAfter, createdAt: new Date(), updatedAt: new Date() };
}

// A refresh lease held by another, live process (P2-7.2): `leaseUntil` in the
// future is what makes it un-stealable — age no longer enters into it.
function liveLease(refreshLogId: string) {
  const now = new Date();
  return {
    shop: SHOP,
    refreshLogId,
    ownerId: "refresh-other-process",
    fencingToken: 7n,
    lockedAt: now,
    leaseUntil: new Date(now.getTime() + 60_000),
    heartbeatAt: now,
  };
}

describe("scheduleDeltaRefresh — durable debounce", () => {
  it("upserts one coalescing trigger per shop with runAfter = now + debounce, and no in-memory timer", async () => {
    const before = Date.now();
    await scheduleDeltaRefresh(SHOP);

    expect(db.squareRefreshTrigger.upsert).toHaveBeenCalledTimes(1);
    const args = db.squareRefreshTrigger.upsert.mock.calls[0][0];
    // Keyed on shop → a burst coalesces onto ONE row.
    expect(args.where).toEqual({ shop: SHOP });
    expect(args.create.shop).toBe(SHOP);
    const created = args.create.runAfter as Date;
    expect(created.getTime()).toBeGreaterThanOrEqual(before + DELTA_DEBOUNCE_MS);
    // The update path re-arms the SAME row's deadline — that re-arm IS the
    // debounce, now durable instead of a cleared/reset setTimeout.
    expect(args.update.runAfter).toBeInstanceOf(Date);
  });

  it("honors a custom, shorter delay", async () => {
    const before = Date.now();
    await scheduleDeltaRefresh(SHOP, 100);
    const runAfter = db.squareRefreshTrigger.upsert.mock.calls[0][0].create
      .runAfter as Date;
    expect(runAfter.getTime()).toBeGreaterThanOrEqual(before + 100);
    expect(runAfter.getTime()).toBeLessThan(before + DELTA_DEBOUNCE_MS);
  });
});

describe("drainDueRefreshTriggers — durable trigger lifecycle", () => {
  const past = new Date(Date.now() - 60_000);

  it("only queries triggers whose runAfter has elapsed", async () => {
    const now = new Date();
    await drainDueRefreshTriggers({
      now: () => now,
      runDelta: async () => "completed",
    });
    expect(db.squareRefreshTrigger.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { runAfter: { lte: now } },
        orderBy: { runAfter: "asc" },
      }),
    );
  });

  it("clears the trigger only after the delta completes", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);

    const summary = await drainDueRefreshTriggers({
      runDelta: async () => "completed",
    });

    // Guarded on the runAfter we observed, so a newer event's future bump is
    // preserved rather than deleted out from under it.
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, runAfter: { lte: past } },
    });
    expect(db.squareRefreshTrigger.updateMany).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ drained: 1, completed: 1, retained: 0 });
  });

  it("clears the trigger for a disconnected merchant (noop) instead of looping forever", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    await drainDueRefreshTriggers({ runDelta: async () => "noop" });
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalled();
  });

  it("RETAINS a durable pending trigger when a refresh is already running (contention)", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    const now = new Date();

    const summary = await drainDueRefreshTriggers({
      now: () => now,
      runDelta: async () => "contended",
    });

    // Retained, never dropped on the assumption another event will arrive.
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, runAfter: { lte: past } },
      data: { runAfter: expect.any(Date) },
    });
    // Pushed into the future so the drain doesn't hot-loop against the running
    // refresh.
    const bumped = db.squareRefreshTrigger.updateMany.mock.calls[0][0].data
      .runAfter as Date;
    expect(bumped.getTime()).toBeGreaterThan(now.getTime());
    expect(summary).toMatchObject({ retained: 1, completed: 0 });
  });

  it("does NOT lose the trigger when the process is interrupted mid-refresh (runner throws)", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);

    const summary = await drainDueRefreshTriggers({
      runDelta: async () => {
        throw new Error("killed mid-refresh");
      },
    });

    // The row survives a crash: deletion only ever follows a completed refresh.
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalled();
    expect(summary).toMatchObject({ drained: 1, retained: 1 });
  });

  it("retains the trigger on a refresh error", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    await drainDueRefreshTriggers({ runDelta: async () => "error" });
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalled();
  });

  it("processes each due shop independently — one shop's failure doesn't stall the batch", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger("shop-a", past),
      dueTrigger("shop-b", past),
    ]);
    const runDelta = vi.fn(
      async (shop: string): Promise<TriggerRunOutcome> =>
        shop === "shop-a" ? "error" : "completed",
    );

    const summary = await drainDueRefreshTriggers({ runDelta });

    expect(runDelta).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ drained: 2, completed: 1, retained: 1 });
  });

  it("starts no later shop after leadership is lost mid-pass", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger("shop-a", past),
      dueTrigger("shop-b", past),
    ]);
    let shouldContinue = true;
    const runDelta = vi.fn(async () => {
      shouldContinue = false;
      return "completed" as const;
    });

    const summary = await drainDueRefreshTriggers({
      shouldContinue: () => shouldContinue,
      runDelta,
    });

    expect(runDelta).toHaveBeenCalledTimes(1);
    expect(runDelta).toHaveBeenCalledWith("shop-a");
    expect(summary).toMatchObject({ drained: 1, completed: 1 });
  });
});

describe("drainDueRefreshTriggers — billing gate", () => {
  const past = new Date("2026-08-07T00:00:00Z");
  const now = new Date("2026-08-07T01:00:00Z");

  for (const decision of ["denied", "unverified"] as const) {
    it(`retains the trigger and reads no Square data when billing is ${decision}`, async () => {
      db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
        dueTrigger(SHOP, past),
      ]);
      const runDelta = vi.fn(async (): Promise<TriggerRunOutcome> => "completed");
      vi.spyOn(console, "info").mockImplementation(() => {});

      const summary = await drainDueRefreshTriggers({
        now: () => now,
        runDelta,
        billingDecision: async () => decision,
      });

      expect(runDelta).not.toHaveBeenCalled();
      expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
      const retainedAt = db.squareRefreshTrigger.updateMany.mock.calls[0][0].data
        .runAfter as Date;
      expect(retainedAt.getTime()).toBeGreaterThanOrEqual(
        now.getTime() + 14 * 60 * 1000,
      );
      expect(summary).toMatchObject({
        drained: 1,
        completed: 0,
        retained: 0,
        paused: 1,
      });
    });
  }
});

describe("drainDueRefreshTriggers — operator kill switch", () => {
  const past = new Date(Date.now() - 60_000);

  // autoRefreshEnabled has no merchant-facing setter: it exists so an operator
  // can quiet ONE shop mid-incident by flipping the column, without a deploy.
  // Every scheduling site already gated on it, but a SquareRefreshTrigger row is
  // durable — one persisted a second before the flip kept draining afterwards,
  // so the switch could not stop the refreshes it exists to stop. These drive
  // the real filterAutoRefreshEnabledShops query rather than the injectable
  // dependency, because the gate IS that query.
  function silence(...shops: string[]) {
    db.shopSettings.findMany.mockResolvedValue(
      shops.map((shop) => ({ shop })) as never,
    );
  }

  it("skips a silenced shop and RETAINS its trigger instead of running the delta", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    silence(SHOP);
    const now = new Date();
    const runDelta = vi.fn(async (): Promise<TriggerRunOutcome> => "completed");

    const summary = await drainDueRefreshTriggers({ now: () => now, runDelta });

    // Nothing ran: no Square call, no RefreshLog row, no lease taken.
    expect(runDelta).not.toHaveBeenCalled();
    expect(db.refreshLog.create).not.toHaveBeenCalled();

    // Retained, not cleared. The kill switch is flipped back at the end of the
    // incident and nothing in that flip re-schedules the coalesced catalog
    // change this row stands for, so dropping it would leave the cache stale
    // until an unrelated webhook happened to arrive.
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalledWith({
      where: { shop: SHOP, runAfter: { lte: past } },
      data: { runAfter: expect.any(Date) },
    });
    // Pushed out so the drain doesn't hot-loop, and only far enough that the
    // shop resumes within a retry window of the flag going back on.
    const bumped = db.squareRefreshTrigger.updateMany.mock.calls[0][0].data
      .runAfter as Date;
    expect(bumped.getTime()).toBeGreaterThan(now.getTime());

    // Counted apart from `retained` so a silenced shop reads differently from a
    // struggling one in the drain's own numbers.
    expect(summary).toMatchObject({
      drained: 1,
      completed: 0,
      retained: 0,
      paused: 1,
    });
  });

  it("silences only the flagged shop — the rest of the batch drains normally", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger("shop-a", past),
      dueTrigger("shop-b", past),
    ]);
    silence("shop-a");
    const runDelta = vi.fn(async (): Promise<TriggerRunOutcome> => "completed");

    const summary = await drainDueRefreshTriggers({ runDelta });

    expect(runDelta).toHaveBeenCalledTimes(1);
    expect(runDelta).toHaveBeenCalledWith("shop-b");
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalledWith({
      where: { shop: "shop-b", runAfter: { lte: past } },
    });
    expect(summary).toMatchObject({ drained: 2, completed: 1, paused: 1 });
  });

  it("asks once for the whole batch, not once per shop", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger("shop-a", past),
      dueTrigger("shop-b", past),
    ]);

    await drainDueRefreshTriggers({ runDelta: async () => "completed" });

    expect(db.shopSettings.findMany).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: { in: ["shop-a", "shop-b"] }, autoRefreshEnabled: false },
      }),
    );
  });

  it("resumes a shop the moment the operator flips the flag back on", async () => {
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    // Nobody silenced: the retained row is still there and now due.
    const runDelta = vi.fn(async (): Promise<TriggerRunOutcome> => "completed");

    const summary = await drainDueRefreshTriggers({ runDelta });

    expect(runDelta).toHaveBeenCalledWith(SHOP);
    expect(summary).toMatchObject({ completed: 1, paused: 0 });
  });
});

describe("drainDueRefreshTriggers — default runner wiring", () => {
  it("retains the trigger when the per-shop refresh lock is already held by another refresh", async () => {
    const past = new Date(Date.now() - 60_000);
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    // A delta path: a connection WITH a baseline watermark (so no full-refresh
    // escalation), driving the real runDeltaRefreshToCompletion.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        catalogSyncedAt: new Date("2026-07-01T00:00:00.000Z"),
      }),
    );
    // The lease is held by another, still-renewing refresh → contention,
    // never a steal.
    db.__seedRefreshLease(liveLease("other-log"));

    const summary = await drainDueRefreshTriggers();

    // The redundant DELTA log row is removed (no spurious dashboard failure) and
    // the trigger is retained rather than discarded.
    expect(db.refreshLog.delete).toHaveBeenCalled();
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalled();
    expect(summary).toMatchObject({ drained: 1, retained: 1, completed: 0 });
  });

  it("CLEARS the trigger for a shop whose Square grant was revoked, instead of retrying every 5s forever", async () => {
    const past = new Date(Date.now() - 60_000);
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    // A latched auth failure: Square definitively rejected our credentials, so
    // markAuthFailed stamped the connection. Every call from here 401s until
    // the merchant reconnects.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, {
        catalogSyncedAt: new Date("2026-07-01T00:00:00.000Z"),
        authFailedAt: new Date("2026-07-27T01:52:00.000Z"),
      }),
    );

    const summary = await drainDueRefreshTriggers();

    // The trigger is DELETED. Retaining it is what produced the incident: the
    // row comes back due in TRIGGER_RETRY_MS and fails identically, ~700 times
    // an hour, across restarts, because the row is durable.
    expect(db.squareRefreshTrigger.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, runAfter: { lte: past } },
    });
    expect(db.squareRefreshTrigger.updateMany).not.toHaveBeenCalled();

    // Bailing BEFORE the log row matters as much as clearing the trigger: an
    // ERROR RefreshLog per attempt is ~16k rows/day of growth, and the newest
    // one drives the dashboard's "last refresh failed" banner.
    expect(db.refreshLog.create).not.toHaveBeenCalled();

    expect(summary).toMatchObject({ drained: 1, completed: 1, retained: 0 });
  });

  it("records NO failure when the no-baseline FULL escalation contends with a running refresh", async () => {
    const past = new Date(Date.now() - 60_000);
    db.squareRefreshTrigger.findMany.mockResolvedValueOnce([
      dueTrigger(SHOP, past),
    ]);
    // No catalogSyncedAt watermark → the drain escalates to a full refresh.
    // This is exactly the connect-time window, where the connect-time full
    // refresh is usually still holding the lock.
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { catalogSyncedAt: null }),
    );
    db.__seedRefreshLease(liveLease("connect-time-full-log"));

    const summary = await drainDueRefreshTriggers();

    // getLatestRefreshLog picks the newest startedAt, so an ERROR row written
    // here would mask the genuinely running refresh behind a false "Needs
    // attention" banner — once per 5s retry. Contention must leave no log.
    const markedError = db.refreshLog.update.mock.calls.some(
      (call: PrismaCallArgs) => call[0]?.data?.status === "ERROR",
    );
    expect(markedError).toBe(false);
    expect(db.refreshLog.delete).toHaveBeenCalled();
    // ...and the durable trigger is still RETAINED (P1-2.4), never discarded.
    expect(db.squareRefreshTrigger.deleteMany).not.toHaveBeenCalled();
    expect(db.squareRefreshTrigger.updateMany).toHaveBeenCalled();
    expect(summary).toMatchObject({ drained: 1, retained: 1, completed: 0 });
  });
});
