// Proves the durable webhook-inbox worker (to-do.md P1-2.3): atomic
// lease claim / steal / renew / expiry (CAS + fencing token), jittered retry
// backoff, dead-lettering of terminal and attempt-exhausted failures,
// restart-resume of a crashed worker's in-flight row, idempotent reprocessing
// (the delivery id is re-passed as the sync idempotency anchor), and the
// metrics surface. The downstream processing functions are stubbed — their own
// idempotency and write gating are proven in their dedicated suites; here
// we prove the worker ROUTES to exactly those (gated) functions and coordinates
// durably.
import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
vi.mock("../app/.server/shopify/product-webhooks", () => ({
  applyProductUpdateWebhook: vi.fn(async () => {}),
  applyProductDeleteWebhook: vi.fn(async () => {}),
}));
vi.mock("../app/.server/shopify/inventory-sync", () => ({
  applyShopifyLevelToSquare: vi.fn(async () => {}),
  handleSquareCountEvent: vi.fn(async () => {}),
  DEDUP_SWEEP_INTERVAL_MS: 60_000,
  sweepExpiredDedupState: vi.fn(() => ({
    recentPushesSwept: 0,
    syncConfigsSwept: 0,
    previewTokensSwept: 0,
    recentPushesRemaining: 0,
  })),
}));
vi.mock("../app/.server/square/inventory", () => ({
  applyInventoryCounts: vi.fn(async () => 1),
}));
// Only teardownShop is stubbed — its own guard/ordering behavior is proven in
// tests/webhooks.test.ts. Everything else in the module stays real because
// app/shopify.server.ts (reachable from the worker's module graph) needs
// recordShopInstallation for its afterAuth hook.
vi.mock("../app/.server/teardown.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/teardown.server")>();
  return { ...actual, teardownShop: vi.fn(async () => ({ tornDown: true })) };
});
vi.mock("../app/.server/square/refresh", () => ({
  scheduleDeltaRefresh: vi.fn(),
  drainDueRefreshTriggers: vi.fn(async () => ({
    drained: 0,
    completed: 0,
    retained: 0,
    paused: 0,
  })),
}));
vi.mock("../app/.server/shop-settings", () => ({
  filterAutoRefreshEnabledShops: vi.fn(async (shops: string[]) => shops),
}));
// Stubbed rather than run against the Prisma mock: what the metrics loop has to
// prove here is the SHAPE of the second line it emits, not the four domains'
// queries, which have their own suite.
vi.mock("../app/.server/operational-metrics", () => ({
  OPERATIONAL_METRICS_LOG_TYPE: "quadru-metrics",
  collectOperationalCounters: vi.fn(async () => ({
    syncJobs: {
      pending: 12,
      processing: 1,
      retryable: 2,
      deadLetter: 3,
      oldestPendingAgeMs: 4_000,
    },
    reconciliation: {
      shopsWithDrift: 0,
      totalDrift: 0,
      shopsWithError: 0,
      oldestScheduleLagMs: 0,
    },
    leases: { webhookInboxExpired: 0, syncJobExpired: 0, staleSyncLocks: 0 },
    snapshots: { shops: 1, oldestSnapshotAgeMs: 10 },
  })),
  flattenOperationalCounters: vi.fn(() => ({
    syncJobPending: 12,
    syncJobDeadLetter: 3,
    staleSyncLocks: 0,
  })),
}));

import prisma from "../app/db.server";
import { collectOperationalCounters } from "../app/.server/operational-metrics";
import {
  applyProductDeleteWebhook,
  applyProductUpdateWebhook,
} from "../app/.server/shopify/product-webhooks";
import {
  applyShopifyLevelToSquare,
  handleSquareCountEvent,
} from "../app/.server/shopify/inventory-sync";
import { applyInventoryCounts } from "../app/.server/square/inventory";
import { scheduleDeltaRefresh } from "../app/.server/square/refresh";
import { filterAutoRefreshEnabledShops } from "../app/.server/shop-settings";
import { teardownShop } from "../app/.server/teardown.server";
import {
  claimWebhookInboxRow,
  collectWebhookInboxMetrics,
  completeWebhookInboxRow,
  computeBackoffMs,
  finishFailedWebhookInboxRow,
  processWebhookInboxRecord,
  renewWebhookInboxLease,
  runWebhookInboxWorkerOnce,
  getWorkerHealth,
  resetWorkerHealthForTests,
  startWebhookInboxWorker,
  WebhookInboxTerminalError,
  WORKER_MAX_IN_FLIGHT_MS,
  WORKER_STALE_INTERVAL_MULTIPLIER,
  type LeasedWebhookInboxRow,
  type WebhookInboxRow,
} from "../app/.server/webhook-inbox-worker";
import type { WorkerLeaderLease } from "../app/.server/worker-leader";

const db = prisma as unknown as PrismaMock;

const NOW = new Date("2026-07-23T12:00:00.000Z");
const OWNER = "worker-under-test";
const noLog = () => {};

function baseDeps(overrides = {}) {
  return {
    now: () => NOW,
    ownerId: OWNER,
    log: noLog,
    ...overrides,
  };
}

function candidate(overrides: Partial<WebhookInboxRow> = {}): WebhookInboxRow {
  return {
    id: "row-1",
    provider: "SHOPIFY",
    deliveryId: "delivery-1",
    shopOrMerchantId: "shop-a.myshopify.com",
    // Stored form: authenticate.webhook normalizes topics via topicForStorage
    // (`topic.toUpperCase().replace(/\/|\./g, "_")`), so rows carry the
    // uppercase-underscore form the real routes actually persist.
    topic: "PRODUCTS_UPDATE",
    payload: '{"id":1}',
    // X-Shopify-Triggered-At / Square's occurred_at. Only the lifecycle topics
    // read it, so the shared fixture leaves it null.
    sourceOccurredAt: null,
    // When the delivery was durably ACCEPTED — the anchor the Square fan-out
    // resolves connections against.
    receivedAt: new Date("2026-07-23T11:59:00.000Z"),
    status: "PENDING",
    attempts: 0,
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    createdAt: new Date("2026-07-23T11:59:00.000Z"),
    ...overrides,
  };
}

function leased(overrides: Partial<LeasedWebhookInboxRow> = {}): LeasedWebhookInboxRow {
  return {
    ...candidate(),
    status: "PROCESSING",
    attempts: 1,
    leaseOwner: OWNER,
    leaseToken: "token-1",
    leaseExpiresAt: new Date(NOW.getTime() + 30_000),
    ...overrides,
  };
}

describe("claimWebhookInboxRow — lease claim", () => {
  it("claims a PENDING row via a guarded CAS, minting a fresh token and incrementing attempts", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });

    const claimed = await claimWebhookInboxRow(baseDeps());

    expect(claimed).not.toBeNull();
    expect(claimed?.status).toBe("PROCESSING");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.leaseOwner).toBe(OWNER);
    expect(typeof claimed?.leaseToken).toBe("string");
    expect(claimed?.leaseExpiresAt.getTime()).toBe(NOW.getTime() + 30_000);

    const call = db.webhookInbox.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: "row-1", status: "PENDING", leaseToken: null });
    expect(call.data.status).toBe("PROCESSING");
    expect(call.data.leaseOwner).toBe(OWNER);
    expect(call.data.attempts).toEqual({ increment: 1 });
  });

  it("selects PENDING, due RETRYABLE, and expired PROCESSING rows, oldest first", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([]);
    await claimWebhookInboxRow(baseDeps());

    const call = db.webhookInbox.findMany.mock.calls[0][0];
    expect(call.orderBy).toEqual({ createdAt: "asc" });
    expect(call.where.OR).toEqual([
      { status: "PENDING" },
      { status: "RETRYABLE", nextAttemptAt: { lte: NOW } },
      { status: "PROCESSING", leaseExpiresAt: { lt: NOW } },
    ]);
  });

  it("skips a candidate it loses the CAS race for and claims the next one", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({ id: "row-lost" }),
      candidate({ id: "row-won" }),
    ]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const claimed = await claimWebhookInboxRow(baseDeps());
    expect(claimed?.id).toBe("row-won");
    expect(db.webhookInbox.updateMany).toHaveBeenCalledTimes(2);
  });

  it("returns null when nothing is claimable", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([]);
    expect(await claimWebhookInboxRow(baseDeps())).toBeNull();
  });
});

describe("claimWebhookInboxRow — lease steal / expiry", () => {
  it("steals an expired PROCESSING lease, guarded on the previous token and its expiry", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({
        id: "row-stale",
        status: "PROCESSING",
        attempts: 2,
        leaseOwner: "dead-worker",
        leaseToken: "stale-token",
        leaseExpiresAt: new Date(NOW.getTime() - 1_000),
      }),
    ]);
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });

    const claimed = await claimWebhookInboxRow(baseDeps());

    expect(claimed?.id).toBe("row-stale");
    expect(claimed?.attempts).toBe(3);
    expect(claimed?.leaseOwner).toBe(OWNER);
    expect(claimed?.leaseToken).not.toBe("stale-token");

    const where = db.webhookInbox.updateMany.mock.calls[0][0].where;
    expect(where).toEqual({
      id: "row-stale",
      status: "PROCESSING",
      leaseToken: "stale-token",
      leaseExpiresAt: { lt: NOW },
    });
  });
});

describe("renewWebhookInboxLease", () => {
  it("extends the lease when still owned (fence matches)", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });
    const row = leased();
    const ok = await renewWebhookInboxLease(row, baseDeps());
    expect(ok).toBe(true);
    expect(row.leaseExpiresAt.getTime()).toBe(NOW.getTime() + 30_000);
    expect(db.webhookInbox.updateMany.mock.calls[0][0].where).toEqual({
      id: "row-1",
      leaseOwner: OWNER,
      leaseToken: "token-1",
      status: "PROCESSING",
    });
  });

  it("returns false when the lease was stolen (fence no longer matches)", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 0 });
    const ok = await renewWebhookInboxLease(leased(), baseDeps());
    expect(ok).toBe(false);
  });
});

describe("completeWebhookInboxRow — fencing", () => {
  it("marks COMPLETED and clears the lease when the fence matches", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });
    const ok = await completeWebhookInboxRow(leased(), baseDeps());
    expect(ok).toBe(true);
    const call = db.webhookInbox.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ leaseToken: "token-1", status: "PROCESSING" });
    expect(call.data).toMatchObject({
      status: "COMPLETED",
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
  });

  it("does not complete (returns false) when fenced out by a newer owner", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await completeWebhookInboxRow(leased(), baseDeps())).toBe(false);
  });
});

describe("computeBackoffMs — jittered exponential backoff", () => {
  it("grows exponentially and applies equal jitter", () => {
    const deps = baseDeps({ backoffBaseMs: 1_000, backoffMaxMs: 60_000 });
    // attempts=1 → capped 1000, half 500; random 0 → 500, random 1 → 1000.
    expect(computeBackoffMs(1, { ...deps, random: () => 0 })).toBe(500);
    expect(computeBackoffMs(1, { ...deps, random: () => 1 })).toBe(1_000);
    // attempts=3 → capped 4000, half 2000.
    expect(computeBackoffMs(3, { ...deps, random: () => 0 })).toBe(2_000);
    expect(computeBackoffMs(3, { ...deps, random: () => 0.5 })).toBe(3_000);
  });

  it("caps the exponential term before jitter", () => {
    const deps = baseDeps({ backoffBaseMs: 1_000, backoffMaxMs: 60_000, random: () => 0 });
    // attempts=10 → 1000*512 capped to 60000, half 30000.
    expect(computeBackoffMs(10, deps)).toBe(30_000);
  });
});

describe("finishFailedWebhookInboxRow — retry vs dead-letter", () => {
  it("schedules a RETRYABLE backoff for a transient failure", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });
    const outcome = await finishFailedWebhookInboxRow(
      leased({ attempts: 1 }),
      new Error("Square timed out"),
      baseDeps({ backoffBaseMs: 1_000, backoffMaxMs: 60_000, random: () => 0 }),
    );
    expect(outcome).toBe("RETRYABLE");
    const data = db.webhookInbox.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("RETRYABLE");
    expect(data.lastError).toBe("Square timed out");
    expect((data.nextAttemptAt as Date).getTime()).toBe(NOW.getTime() + 500);
    expect(data.leaseToken).toBeNull();
  });

  it("dead-letters a terminal (never-retryable) failure regardless of attempts", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });
    const outcome = await finishFailedWebhookInboxRow(
      leased({ attempts: 1 }),
      new WebhookInboxTerminalError("unhandled topic"),
      baseDeps(),
    );
    expect(outcome).toBe("DEAD_LETTER");
    const data = db.webhookInbox.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe("DEAD_LETTER");
    expect(data.lastError).toBe("unhandled topic");
  });

  it("dead-letters once attempts are exhausted", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 1 });
    const outcome = await finishFailedWebhookInboxRow(
      leased({ attempts: 5 }),
      new Error("still failing"),
      baseDeps({ maxAttempts: 5 }),
    );
    expect(outcome).toBe("DEAD_LETTER");
    expect(db.webhookInbox.updateMany.mock.calls[0][0].data.status).toBe(
      "DEAD_LETTER",
    );
  });

  it("returns LOST (writes nothing terminal) when fenced out", async () => {
    db.webhookInbox.updateMany.mockResolvedValueOnce({ count: 0 });
    const outcome = await finishFailedWebhookInboxRow(
      leased({ attempts: 1 }),
      new Error("transient"),
      baseDeps(),
    );
    expect(outcome).toBe("LOST");
  });
});

describe("processWebhookInboxRecord — routes to the inline processing logic", () => {
  it("Shopify PRODUCTS_UPDATE → applyProductUpdateWebhook(shop, payload)", async () => {
    await processWebhookInboxRecord(
      candidate({ topic: "PRODUCTS_UPDATE", payload: '{"id":42}' }),
      baseDeps(),
    );
    expect(applyProductUpdateWebhook).toHaveBeenCalledWith(
      "shop-a.myshopify.com",
      { id: 42 },
      // "worker", the LONG transaction budget (to-do.md P2-10.5). This drain is
      // the one waiter that must genuinely sit out an index flip on the shop's
      // SHOPIFY advisory lock: nothing is waiting on an HTTP response, the
      // delivery is already durable, and giving up burns a bounded inbox attempt
      // and can dead-letter the delivery, leaving the index stale. The webhook
      // ROUTES pass "inline" instead and fail fast rather than hold one of about
      // five pooled connections open for the whole wait.
      "worker",
    );
  });

  it("Shopify PRODUCTS_DELETE → applyProductDeleteWebhook(shop, payload)", async () => {
    await processWebhookInboxRecord(
      candidate({ topic: "PRODUCTS_DELETE", payload: '{"id":7}' }),
      baseDeps(),
    );
    expect(applyProductDeleteWebhook).toHaveBeenCalledWith(
      "shop-a.myshopify.com",
      { id: 7 },
      // Same reasoning as the products/update case above: a dead-lettered
      // products/delete resurrects a product the merchant deleted.
      "worker",
    );
  });

  it("Shopify INVENTORY_LEVELS_UPDATE → applyShopifyLevelToSquare with the delivery id as the idempotency key", async () => {
    await processWebhookInboxRecord(
      candidate({
        topic: "INVENTORY_LEVELS_UPDATE",
        deliveryId: "wh-123",
        payload: '{"inventory_item_id":1,"location_id":2,"available":9}',
      }),
      baseDeps(),
    );
    expect(applyShopifyLevelToSquare).toHaveBeenCalledWith(
      "shop-a.myshopify.com",
      "wh-123",
      { inventory_item_id: 1, location_id: 2, available: 9 },
      new Date("2026-07-23T11:59:00.000Z"),
    );
  });

  it("Square catalog.version.updated → scheduleDeltaRefresh for each refreshable shop", async () => {
    db.squareConnection.findMany.mockResolvedValueOnce([
      { shop: "shop-a.myshopify.com" },
      { shop: "shop-b.myshopify.com" },
    ]);
    await processWebhookInboxRecord(
      candidate({
        provider: "SQUARE",
        topic: "catalog.version.updated",
        shopOrMerchantId: "MERCHANT1",
        payload: '{"type":"catalog.version.updated"}',
      }),
      baseDeps(),
    );
    expect(scheduleDeltaRefresh).toHaveBeenCalledWith("shop-a.myshopify.com");
    expect(scheduleDeltaRefresh).toHaveBeenCalledWith("shop-b.myshopify.com");
  });

  it("Square inventory.count.updated → applyInventoryCounts + handleSquareCountEvent per shop", async () => {
    db.squareConnection.findMany.mockResolvedValueOnce([
      { shop: "shop-a.myshopify.com" },
    ]);
    const payload = JSON.stringify({
      type: "inventory.count.updated",
      data: { object: { inventory_counts: [{ catalog_object_id: "V1" }] } },
    });
    await processWebhookInboxRecord(
      candidate({
        provider: "SQUARE",
        topic: "inventory.count.updated",
        deliveryId: "evt-9",
        shopOrMerchantId: "MERCHANT1",
        payload,
      }),
      baseDeps(),
    );
    expect(applyInventoryCounts).toHaveBeenCalledWith("shop-a.myshopify.com", [
      { catalog_object_id: "V1" },
    ]);
    expect(handleSquareCountEvent).toHaveBeenCalledWith(
      "shop-a.myshopify.com",
      "evt-9",
      [{ catalog_object_id: "V1" }],
    );
  });

  it("no-ops a Square delivery for a merchant with no connected shop", async () => {
    db.squareConnection.findMany.mockResolvedValueOnce([]);
    await processWebhookInboxRecord(
      candidate({
        provider: "SQUARE",
        topic: "inventory.count.updated",
        shopOrMerchantId: "GONE",
        payload: '{"type":"inventory.count.updated"}',
      }),
      baseDeps(),
    );
    expect(handleSquareCountEvent).not.toHaveBeenCalled();
  });

  it("never fans a Square delivery out to a shop that connected AFTER it was accepted", async () => {
    // The route defers all fan-out to this worker, so the merchant→shops
    // resolution happens when the row is CLAIMED. A retry backoff (or a
    // restart) can stretch that to minutes, and a shop can join the merchant in
    // between — by reconnecting, or by authorizing the same merchant on a
    // second store. That shop's connect-time full refresh just read Square's
    // CURRENT state; replaying this queued event onto it would write the older
    // truth back over the newer one, and nothing downstream would catch it
    // (applyInventoryCounts has no event-time guard, and the reconnect's own
    // seeded watermark makes the stale count look like a real change).
    const acceptedAt = new Date("2026-07-23T11:59:00.000Z");
    const connections = [
      {
        shop: "shop-a.myshopify.com",
        connectedAt: new Date("2026-07-01T00:00:00.000Z"),
      },
      {
        shop: "shop-b.myshopify.com",
        connectedAt: new Date(acceptedAt.getTime() + 30_000),
      },
    ];
    // Emulate the filter Prisma would apply, so this proves the RECIPIENTS, not
    // just the shape of the query.
    db.squareConnection.findMany.mockImplementationOnce(
      async (args: PrismaCallArgs) => {
        const lte = args?.where?.connectedAt?.lte as Date | undefined;
        return connections
          .filter((connection) => !lte || connection.connectedAt <= lte)
          .map((connection) => ({ shop: connection.shop }));
      },
    );

    await processWebhookInboxRecord(
      candidate({
        provider: "SQUARE",
        topic: "inventory.count.updated",
        deliveryId: "evt-late",
        shopOrMerchantId: "MERCHANT1",
        receivedAt: acceptedAt,
        payload: JSON.stringify({
          type: "inventory.count.updated",
          data: { object: { inventory_counts: [{ catalog_object_id: "V1" }] } },
        }),
      }),
      baseDeps(),
    );

    // The late joiner gets nothing — neither the cache merge nor the sync.
    expect(applyInventoryCounts).not.toHaveBeenCalledWith(
      "shop-b.myshopify.com",
      expect.anything(),
    );
    expect(handleSquareCountEvent).not.toHaveBeenCalledWith(
      "shop-b.myshopify.com",
      expect.anything(),
      expect.anything(),
    );
    // The long-connected shop still gets it.
    expect(handleSquareCountEvent).toHaveBeenCalledWith(
      "shop-a.myshopify.com",
      "evt-late",
      [{ catalog_object_id: "V1" }],
    );
    // Scoped in the QUERY, not in memory — and still scoped by merchant, so a
    // shop that never connected this merchant remains unreachable.
    expect(db.squareConnection.findMany).toHaveBeenCalledWith({
      where: { merchantId: "MERCHANT1", connectedAt: { lte: acceptedAt } },
      select: { shop: true },
    });
  });

  it("Shopify APP_UNINSTALLED → teardownShop with the delivery's OWN timestamps", async () => {
    // The lifecycle routes acknowledge and enqueue; the destruction happens
    // here. Both timestamps the install-generation guard reasons about must come
    // off the ROW — the trigger time (sourceOccurredAt) and the durable-accept
    // time (receivedAt) — never from the wall clock at processing time, or a
    // reinstall that landed between acceptance and processing gets post-dated
    // by its own uninstall evidence.
    await processWebhookInboxRecord(
      candidate({
        topic: "APP_UNINSTALLED",
        sourceOccurredAt: new Date("2026-06-01T00:00:00.000Z"),
        receivedAt: new Date("2026-06-01T00:00:02.000Z"),
      }),
      baseDeps(),
    );

    expect(teardownShop).toHaveBeenCalledWith("shop-a.myshopify.com", {
      reason: "uninstall",
      triggeredAt: new Date("2026-06-01T00:00:00.000Z"),
      receivedAt: new Date("2026-06-01T00:00:02.000Z"),
    });
  });

  it("Shopify SHOP_REDACT → teardownShop with reason 'redact'", async () => {
    await processWebhookInboxRecord(
      candidate({
        topic: "SHOP_REDACT",
        sourceOccurredAt: null,
        receivedAt: new Date("2026-06-03T00:00:00.000Z"),
      }),
      baseDeps(),
    );

    expect(teardownShop).toHaveBeenCalledWith("shop-a.myshopify.com", {
      reason: "redact",
      triggeredAt: null,
      receivedAt: new Date("2026-06-03T00:00:00.000Z"),
    });
  });

  it("tears down even when the stored lifecycle payload is unparseable", async () => {
    // Teardown reads nothing out of the body — shop, topic and trigger time all
    // arrive in signed headers — so a payload that would dead-letter any other
    // topic must not be allowed to strand a shop's uninstall and GDPR wipe.
    await expect(
      processWebhookInboxRecord(
        candidate({ topic: "APP_UNINSTALLED", payload: "not json" }),
        baseDeps(),
      ),
    ).resolves.toBeUndefined();
    expect(teardownShop).toHaveBeenCalledTimes(1);
  });

  it("throws a terminal error for an unroutable Shopify topic or unknown provider", async () => {
    // Shopify's subscriptions are declared in this repo, so a topic with no
    // handler is a real deployment mismatch and SHOULD dead-letter.
    await expect(
      processWebhookInboxRecord(
        candidate({ topic: "ORDERS_CREATE" }),
        baseDeps(),
      ),
    ).rejects.toBeInstanceOf(WebhookInboxTerminalError);
    await expect(
      processWebhookInboxRecord(
        candidate({ provider: "STRIPE", topic: "x" }),
        baseDeps(),
      ),
    ).rejects.toBeInstanceOf(WebhookInboxTerminalError);
  });

  it("IGNORES an unhandled Square topic as an explicit no-op instead of dead-lettering it", async () => {
    // Square's subscription list lives in the Square dashboard, not this repo,
    // so an unsubscribed/new topic can legitimately arrive. Dead-lettering it
    // would bury genuine dead-letters in the metric that means "investigate".
    db.squareConnection.findMany.mockResolvedValueOnce([
      { shop: "shop-a.myshopify.com" },
    ]);
    const log = vi.fn();

    await expect(
      processWebhookInboxRecord(
        candidate({
          provider: "SQUARE",
          topic: "payment.updated",
          deliveryId: "evt-ignored",
          shopOrMerchantId: "MERCHANT1",
          payload: '{"type":"payment.updated"}',
        }),
        baseDeps({ log }),
      ),
    ).resolves.toBeUndefined();

    // Recorded, not silent — and no side effect of any kind was taken.
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "square-topic-ignored",
        topic: "payment.updated",
        deliveryId: "evt-ignored",
      }),
    );
    expect(scheduleDeltaRefresh).not.toHaveBeenCalled();
    expect(applyInventoryCounts).not.toHaveBeenCalled();
    expect(handleSquareCountEvent).not.toHaveBeenCalled();
  });

  it("throws a terminal error for an unparseable stored payload", async () => {
    await expect(
      processWebhookInboxRecord(
        candidate({ topic: "PRODUCTS_UPDATE", payload: "not json" }),
        baseDeps(),
      ),
    ).rejects.toBeInstanceOf(WebhookInboxTerminalError);
  });

  it("reprocesses idempotently: the same delivery id is re-passed as the sync anchor every time", async () => {
    db.squareConnection.findMany.mockResolvedValue([
      { shop: "shop-a.myshopify.com" },
    ]);
    vi.mocked(filterAutoRefreshEnabledShops).mockResolvedValue([]);
    const record = candidate({
      provider: "SQUARE",
      topic: "inventory.count.updated",
      deliveryId: "evt-stable",
      shopOrMerchantId: "MERCHANT1",
      payload: JSON.stringify({
        type: "inventory.count.updated",
        data: { object: { inventory_counts: [{ catalog_object_id: "V1" }] } },
      }),
    });

    await processWebhookInboxRecord(record, baseDeps());
    await processWebhookInboxRecord(record, baseDeps());

    const anchors = vi
      .mocked(handleSquareCountEvent)
      .mock.calls.map((call) => call[1]);
    expect(anchors).toEqual(["evt-stable", "evt-stable"]);
  });
});

describe("runWebhookInboxWorkerOnce", () => {
  it("returns IDLE when nothing is claimable", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([]);
    const result = await runWebhookInboxWorkerOnce(baseDeps());
    expect(result.status).toBe("IDLE");
  });

  it("processes a claimed row and completes it", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // complete

    const result = await runWebhookInboxWorkerOnce(baseDeps());

    expect(result.status).toBe("COMPLETED");
    expect(applyProductUpdateWebhook).toHaveBeenCalledTimes(1);
    const completeData = db.webhookInbox.updateMany.mock.calls[1][0].data;
    expect(completeData.status).toBe("COMPLETED");
  });

  it("treats a row DELETED BY ITS OWN PROCESSING as completed, not as a lost lease", async () => {
    // teardownShop wipes the shop's WebhookInbox rows (they hold raw Shopify
    // payloads the privacy statement promises are gone), which includes the
    // app/uninstalled delivery being processed. The fenced completion then
    // matches zero rows — but the work succeeded and nothing can reprocess a row
    // that no longer exists, so this must not be reported as a stolen lease.
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({ topic: "APP_UNINSTALLED" }),
    ]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 0 }); // complete — row is gone
    db.webhookInbox.findUnique.mockResolvedValueOnce(null);
    const log = vi.fn();

    const result = await runWebhookInboxWorkerOnce(baseDeps({ log }));

    expect(result.status).toBe("COMPLETED");
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "row-consumed-by-processing" }),
    );
  });

  it("still reports a genuinely stolen lease when the row is still there", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 0 }); // complete — fenced out
    db.webhookInbox.findUnique.mockResolvedValueOnce({ id: "row-1" });
    const log = vi.fn();

    const result = await runWebhookInboxWorkerOnce(baseDeps({ log }));

    expect(result.status).toBe("LOST");
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "row-lease-lost" }),
    );
  });

  it("retries a row whose processing failed transiently", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // retry write
    vi.mocked(applyProductUpdateWebhook).mockRejectedValueOnce(
      new Error("transient"),
    );

    const result = await runWebhookInboxWorkerOnce(
      baseDeps({ random: () => 0 }),
    );

    expect(result.status).toBe("RETRYABLE");
    expect(db.webhookInbox.updateMany.mock.calls[1][0].data.status).toBe(
      "RETRYABLE",
    );
  });

  // THE OTHER HALF OF THE FAIL-FAST CONTRACT (to-do.md retired item:
  // advisory-lock budgets). A read-model write
  // on the worker path BLOCKS on sidekick:SHOPIFY:<shop>, and there are exactly
  // two ways that wait can end badly: Postgres cancels it at lock_timeout
  // (55P03), or the Prisma budget expires and surfaces at the moment the lock is
  // granted (P2028). Both are only acceptable because they land on the durable
  // retry path rather than the terminal one — either routed to DEAD_LETTER
  // would lose the delivery outright.
  // tests/sidekick-read-model.postgres.test.ts proves the writes really reject
  // that way against a live PostgreSQL; these prove what the worker then does
  // with them.
  const transactionExpired = () =>
    new Prisma.PrismaClientKnownRequestError(
      "Transaction already closed: A query cannot be executed on an expired transaction.",
      { code: "P2028", clientVersion: "test" },
    );

  /** The shape a real lock_timeout cancellation arrives in, captured from a run
   *  against PostgreSQL rather than guessed: Prisma reports the raw query
   *  failure as P2010 and carries the SQLSTATE in `meta`. Nothing in the worker
   *  inspects the code — which is the point. The classifier's default is
   *  RETRYABLE, and only a DurableQueueTerminalError opts out, so this must not
   *  be one. */
  const lockTimeoutCancellation = () =>
    new Prisma.PrismaClientKnownRequestError(
      "\nInvalid `prisma.$queryRaw()` invocation:\n\n\nRaw query failed. " +
        "Code: `55P03`. Message: `ERROR: canceling statement due to lock timeout`",
      {
        code: "P2010",
        clientVersion: "test",
        meta: {
          code: "55P03",
          message: "ERROR: canceling statement due to lock timeout",
        },
      },
    );

  it("RETRIES (never dead-letters) a read-model write PostgreSQL cancelled at lock_timeout", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // retry write
    vi.mocked(applyProductUpdateWebhook).mockRejectedValueOnce(
      lockTimeoutCancellation(),
    );

    const result = await runWebhookInboxWorkerOnce(
      baseDeps({ random: () => 0, backoffBaseMs: 1_000, backoffMaxMs: 60_000 }),
    );

    expect(result.status).toBe("RETRYABLE");
    const data = db.webhookInbox.updateMany.mock.calls[1][0].data;
    expect(data.status).toBe("RETRYABLE");
    expect(String(data.lastError)).toMatch(/55P03|lock timeout/);
    expect((data.nextAttemptAt as Date).getTime()).toBeGreaterThan(
      NOW.getTime(),
    );
  });

  it("RETRIES (never dead-letters) a read-model write that blew its transaction budget behind an index flip", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // retry write
    vi.mocked(applyProductUpdateWebhook).mockRejectedValueOnce(
      transactionExpired(),
    );

    const result = await runWebhookInboxWorkerOnce(
      baseDeps({ random: () => 0, backoffBaseMs: 1_000, backoffMaxMs: 60_000 }),
    );

    expect(result.status).toBe("RETRYABLE");
    const data = db.webhookInbox.updateMany.mock.calls[1][0].data;
    expect(data.status).toBe("RETRYABLE");
    expect(String(data.lastError)).toMatch(/P2028|Transaction already closed/);
    // The backoff is what actually outlives the flip: 1s, 2s, 4s, 8s of equal
    // jitter against a 25s ceiling, well inside the five attempts below.
    expect((data.nextAttemptAt as Date).getTime()).toBeGreaterThan(
      NOW.getTime(),
    );
  });

  it("dead-letters the same failure only once the attempt budget is exhausted", async () => {
    // The bounded end of the replay contract: a shop whose flips genuinely never
    // let a write through does not retry forever, it lands in DEAD_LETTER where
    // the metrics surface can see it.
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate({ attempts: 4 })]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim (attempts -> 5)
      .mockResolvedValueOnce({ count: 1 }); // dead-letter write
    vi.mocked(applyProductUpdateWebhook).mockRejectedValueOnce(
      transactionExpired(),
    );

    const result = await runWebhookInboxWorkerOnce(baseDeps({ maxAttempts: 5 }));

    expect(result.status).toBe("DEAD_LETTER");
    expect(db.webhookInbox.updateMany.mock.calls[1][0].data.status).toBe(
      "DEAD_LETTER",
    );
  });

  it("dead-letters a row whose topic can never be routed", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({ topic: "ORDERS_CREATE" }),
    ]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // dead-letter write

    const result = await runWebhookInboxWorkerOnce(baseDeps());

    expect(result.status).toBe("DEAD_LETTER");
    expect(db.webhookInbox.updateMany.mock.calls[1][0].data.status).toBe(
      "DEAD_LETTER",
    );
  });

  it("COMPLETES (never dead-letters) a row carrying an unhandled Square topic", async () => {
    db.squareConnection.findMany.mockResolvedValueOnce([
      { shop: "shop-a.myshopify.com" },
    ]);
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({
        provider: "SQUARE",
        topic: "order.created",
        shopOrMerchantId: "MERCHANT1",
        payload: '{"type":"order.created"}',
      }),
    ]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // terminal write

    const result = await runWebhookInboxWorkerOnce(baseDeps());

    expect(result.status).toBe("COMPLETED");
    // The dead-letter metric must keep meaning "investigate".
    expect(db.webhookInbox.updateMany.mock.calls[1][0].data.status).toBe(
      "COMPLETED",
    );
  });

  it("relinquishes a row claimed as leadership expires without processing it", async () => {
    db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 1 }); // relinquish
    const process = vi.fn();

    const result = await runWebhookInboxWorkerOnce(
      baseDeps({ process, shouldContinue: () => false }),
    );

    expect(result.status).toBe("IDLE");
    expect(process).not.toHaveBeenCalled();
    expect(db.webhookInbox.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "row-1",
        leaseOwner: OWNER,
        leaseToken: expect.any(String),
        status: "PROCESSING",
      },
      data: {
        status: "PENDING",
        attempts: { decrement: 1 },
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      },
    });
  });

  it("renews the lease while a row is still processing", async () => {
    vi.useFakeTimers();
    try {
      db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
      db.webhookInbox.updateMany
        .mockResolvedValueOnce({ count: 1 }) // claim
        .mockResolvedValueOnce({ count: 1 }) // lease renewal (still owned)
        .mockResolvedValueOnce({ count: 1 }); // complete

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const resultPromise = runWebhookInboxWorkerOnce(
        baseDeps({ leaseRenewIntervalMs: 1_000, process: () => gate }),
      );

      // Advance past one renewal interval while processing is still in flight.
      await vi.advanceTimersByTimeAsync(1_000);
      const renewCall = db.webhookInbox.updateMany.mock.calls[1][0];
      expect(renewCall.where.status).toBe("PROCESSING");
      expect(renewCall.data).toHaveProperty("leaseExpiresAt");
      expect(renewCall.data.status).toBeUndefined(); // renewal, not a transition

      release();
      const result = await resultPromise;

      expect(result.status).toBe("COMPLETED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts its terminal transition when a renewal is fenced out mid-processing", async () => {
    vi.useFakeTimers();
    try {
      db.webhookInbox.findMany.mockResolvedValueOnce([candidate()]);
      db.webhookInbox.updateMany
        .mockResolvedValueOnce({ count: 1 }) // claim
        .mockResolvedValueOnce({ count: 0 }); // lease renewal fenced out (stolen)

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const resultPromise = runWebhookInboxWorkerOnce(
        baseDeps({ leaseRenewIntervalMs: 1_000, process: () => gate }),
      );

      await vi.advanceTimersByTimeAsync(1_000); // renewal returns false -> lease lost
      release();
      const result = await resultPromise;

      expect(result.status).toBe("LOST");
      // Only claim + the fenced renewal ran; no COMPLETED/terminal write.
      expect(db.webhookInbox.updateMany).toHaveBeenCalledTimes(2);
      const statuses = db.webhookInbox.updateMany.mock.calls.map(
        (call: [{ data: { status?: string } }]) => call[0].data.status,
      );
      expect(statuses).not.toContain("COMPLETED");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("restart-resume", () => {
  it("re-claims a crashed worker's in-flight (expired-lease) row and drives it to completion", async () => {
    // Simulates a process restart: the row was left PROCESSING by a worker that
    // died, its lease has expired, and no in-memory state survives.
    db.webhookInbox.findMany.mockResolvedValueOnce([
      candidate({
        id: "orphan",
        status: "PROCESSING",
        attempts: 1,
        leaseOwner: "dead-worker",
        leaseToken: "dead-token",
        leaseExpiresAt: new Date(NOW.getTime() - 60_000),
      }),
    ]);
    db.webhookInbox.updateMany
      .mockResolvedValueOnce({ count: 1 }) // steal
      .mockResolvedValueOnce({ count: 1 }); // complete

    const result = await runWebhookInboxWorkerOnce(baseDeps());

    expect(result.status).toBe("COMPLETED");
    expect(result.record?.attempts).toBe(2);
    expect(applyProductUpdateWebhook).toHaveBeenCalledTimes(1);
  });
});

describe("startWebhookInboxWorker — the drains never block inbox claiming", () => {
  // A refresh trigger for a shop with no baseline escalates to a FULL catalog
  // refresh (minutes) and a reconciliation pass walks up to 20 shops
  // sequentially. When those ran inside the claim loop, NO inbox row could be
  // claimed for the whole duration — inventory deliveries sat PENDING and stock
  // stopped syncing. They now run on their own loops; this pins that down by
  // holding BOTH drains open indefinitely and requiring a row to still flow.
  it("claims and processes an inbox row while both drains are still in flight", async () => {
    let releaseRefresh!: () => void;
    let releaseReconciliation!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const reconciliationGate = new Promise<void>((resolve) => {
      releaseReconciliation = resolve;
    });

    // One claimable row, then an empty queue.
    db.webhookInbox.findMany
      .mockResolvedValueOnce([candidate()])
      .mockResolvedValue([]);
    db.webhookInbox.updateMany.mockResolvedValue({ count: 1 });

    let markProcessed!: () => void;
    const processedOnce = new Promise<void>((resolve) => {
      markProcessed = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      // Real wall clock: the loops' own throttles must do the work here.
      metricsIntervalMs: 10 * 60_000,
      // A macrotask sleep: keeps the three loops interleaving without a
      // microtask hot-spin starving the test's own continuation.
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      // Both drains hang until released — the old code awaited them BEFORE
      // every claim, so this would deadlock the inbox.
      drainRefreshTriggers: () => refreshGate,
      drainReconciliations: () => reconciliationGate,
      process: async () => {
        markProcessed();
      },
    });

    // Resolves only because claiming is independent of the stuck drains.
    await processedOnce;

    releaseRefresh();
    releaseReconciliation();
    await handle.stop();
  });

  it("keeps the claim loop running when a drain throws every pass", async () => {
    db.webhookInbox.findMany
      .mockResolvedValueOnce([candidate()])
      .mockResolvedValue([]);
    db.webhookInbox.updateMany.mockResolvedValue({ count: 1 });

    let markProcessed!: () => void;
    const processedOnce = new Promise<void>((resolve) => {
      markProcessed = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      metricsIntervalMs: 10 * 60_000,
      // A macrotask sleep: keeps the three loops interleaving without a
      // microtask hot-spin starving the test's own continuation.
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => {
        throw new Error("refresh drain DB failure");
      },
      drainReconciliations: async () => {
        throw new Error("reconciliation drain DB failure");
      },
      process: async () => {
        markProcessed();
      },
    });

    await processedOnce;
    await handle.stop();
  });

  it("claims an inbox row while a long durable JOB is still running", async () => {
    // The P2-8.1 job drain is the fourth independent loop. A reconcile or a
    // catalog rebuild runs for minutes, so if it shared the claim loop the
    // inbox would stall for exactly as long — the same failure the refresh and
    // reconciliation drains were split out to avoid.
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });

    db.webhookInbox.findMany
      .mockResolvedValueOnce([candidate()])
      .mockResolvedValue([]);
    db.webhookInbox.updateMany.mockResolvedValue({ count: 1 });

    let markProcessed!: () => void;
    const processedOnce = new Promise<void>((resolve) => {
      markProcessed = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      metricsIntervalMs: 10 * 60_000,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => {},
      drainReconciliations: async () => {},
      drainSyncJobs: () => jobGate,
      process: async () => {
        markProcessed();
      },
    });

    await processedOnce;

    releaseJob();
    await handle.stop();
  });

  it("runs the retention sweep on its own loop while a long one is in flight", async () => {
    // The P3-13.1 retention sweep is the fifth independent loop. A sweep rolls
    // up + prunes across every shop and can run long; if it shared the claim
    // loop the inbox would stall for its whole duration.
    let releaseSweep!: () => void;
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve;
    });
    let sweepStarted!: () => void;
    const sweepStartedOnce = new Promise<void>((resolve) => {
      sweepStarted = resolve;
    });

    db.webhookInbox.findMany
      .mockResolvedValueOnce([candidate()])
      .mockResolvedValue([]);
    db.webhookInbox.updateMany.mockResolvedValue({ count: 1 });

    let markProcessed!: () => void;
    const processedOnce = new Promise<void>((resolve) => {
      markProcessed = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      metricsIntervalMs: 10 * 60_000,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => {},
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: () => {
        sweepStarted();
        return sweepGate;
      },
      process: async () => {
        markProcessed();
      },
    });

    // The sweep started AND an inbox row still flowed through independently.
    await sweepStartedOnce;
    await processedOnce;

    releaseSweep();
    await handle.stop();
  });

  it("runs the P3-13.2 dedup sweep on its own loop, independent of the claim loop", async () => {
    // The dedup sweep is the sixth independent loop. It is cheap and in-memory,
    // but still isolated so it never delays an inbox claim.
    let sweepRan!: () => void;
    const sweptOnce = new Promise<void>((resolve) => {
      sweepRan = resolve;
    });

    db.webhookInbox.findMany
      .mockResolvedValueOnce([candidate()])
      .mockResolvedValue([]);
    db.webhookInbox.updateMany.mockResolvedValue({ count: 1 });

    let markProcessed!: () => void;
    const processedOnce = new Promise<void>((resolve) => {
      markProcessed = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      metricsIntervalMs: 10 * 60_000,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => {},
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: async () => {},
      drainDedupSweep: async () => {
        sweepRan();
      },
      process: async () => {
        markProcessed();
      },
    });

    await sweptOnce;
    await processedOnce;
    await handle.stop();
  });
});

describe("collectWebhookInboxMetrics", () => {
  it("reports queue depth, dead-letter count and oldest pending age", async () => {
    db.webhookInbox.count
      .mockResolvedValueOnce(3) // pending
      .mockResolvedValueOnce(2) // retryable due
      .mockResolvedValueOnce(1) // retryable scheduled
      .mockResolvedValueOnce(0) // processing
      .mockResolvedValueOnce(4); // dead-letter
    db.webhookInbox.findFirst.mockResolvedValueOnce({
      createdAt: new Date(NOW.getTime() - 5_000),
    });

    const metrics = await collectWebhookInboxMetrics(baseDeps());

    expect(metrics.queueDepth).toBe(5);
    expect(metrics.pending).toBe(3);
    expect(metrics.retryableDue).toBe(2);
    expect(metrics.retryableScheduled).toBe(1);
    expect(metrics.deadLetter).toBe(4);
    expect(metrics.oldestPendingAgeMs).toBe(5_000);
  });

  it("reports zero oldest-age for an empty queue", async () => {
    db.webhookInbox.count.mockResolvedValue(0);
    db.webhookInbox.findFirst.mockResolvedValueOnce(null);
    const metrics = await collectWebhookInboxMetrics(baseDeps());
    expect(metrics.oldestPendingAgeMs).toBe(0);
    expect(metrics.queueDepth).toBe(0);
  });

  // to-do.md, "Add external monitoring and alerts": the operational counters
  // ride the metrics loop as a
  // SECOND line, tagged so the log alerts can select it. Separate because
  // `pending`/`deadLetter`/`oldestPendingAgeMs` already mean "webhook inbox" on
  // the line above, and an alert matching the wrong one would be worse than no
  // alert at all.
  it("emits the operational counters as their own tagged line", async () => {
    db.webhookInbox.findMany.mockResolvedValue([]);
    db.webhookInbox.count.mockResolvedValue(0);
    db.webhookInbox.findFirst.mockResolvedValue(null);

    const lines: Record<string, unknown>[] = [];
    const handle = startWebhookInboxWorker({
      log: (record) => lines.push(record),
      // Emit on the first pass rather than waiting out the real 30s cadence.
      metricsIntervalMs: 0,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => ({
        drained: 0,
        completed: 0,
        retained: 0,
      }),
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: async () => {},
      drainDedupSweep: async () => {},
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2_000;
        const poll = () => {
          if (lines.some((line) => line.event === "operational-metrics")) {
            return resolve();
          }
          if (Date.now() > deadline) {
            return reject(new Error("no operational-metrics line"));
          }
          setTimeout(poll, 1);
        };
        poll();
      });
    } finally {
      await handle.stop();
    }

    const counterLine = lines.find(
      (line) => line.event === "operational-metrics",
    );
    expect(counterLine).toMatchObject({
      // Overrides the sink's own `webhook-worker` tag — that is what makes the
      // alert queries in docs/monitoring.md a one-field match.
      type: "quadru-metrics",
      level: "info",
      syncJobPending: 12,
      syncJobDeadLetter: 3,
    });

    const inboxLine = lines.find((line) => line.event === "metrics");
    // Still its own line, still under its own tag.
    expect(inboxLine?.type).toBeUndefined();
    expect(counterLine).not.toHaveProperty("queueDepth");
  });

  // collectOperationalCounters is documented never to throw, and the guard
  // around it exists for the day that stops being true. Proving the guard is
  // the point: the counters are a reporting side channel, and a side channel
  // that can stop the metrics loop takes the app out of rotation — the loop is
  // what the staleness heartbeat watches, and a stale loop is one of the three
  // things /readyz actually fails on. The counters may go dark; the loop may
  // not.
  it("keeps the metrics loop ticking when the counters read throws", async () => {
    db.webhookInbox.findMany.mockResolvedValue([]);
    db.webhookInbox.count.mockResolvedValue(0);
    db.webhookInbox.findFirst.mockResolvedValue(null);
    vi.mocked(collectOperationalCounters).mockRejectedValueOnce(
      new Error("counters exploded"),
    );

    const lines: Record<string, unknown>[] = [];
    const handle = startWebhookInboxWorker({
      log: (record) => lines.push(record),
      metricsIntervalMs: 0,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => ({
        drained: 0,
        completed: 0,
        retained: 0,
      }),
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: async () => {},
      drainDedupSweep: async () => {},
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 2_000;
        const poll = () => {
          // The next interval's line, emitted AFTER the throw — that is the
          // claim, not merely that the throw was caught.
          if (lines.some((line) => line.event === "operational-metrics")) {
            return resolve();
          }
          if (Date.now() > deadline) {
            return reject(new Error("loop stopped after the counters threw"));
          }
          setTimeout(poll, 1);
        };
        poll();
      });
    } finally {
      await handle.stop();
    }

    const errorLine = lines.find(
      (line) => line.event === "operational-metrics-error",
    );
    // Logged as an error so the catch-all rate alert (docs/monitoring.md, L12)
    // sees it: a failure that is silent here is invisible everywhere.
    expect(errorLine).toMatchObject({
      level: "error",
      message: expect.stringContaining("counters exploded"),
    });

    const errorAt = lines.indexOf(errorLine as Record<string, unknown>);
    const recoveredAt = lines.findIndex(
      (line) => line.event === "operational-metrics",
    );
    expect(errorAt).toBeGreaterThanOrEqual(0);
    expect(recoveredAt).toBeGreaterThan(errorAt);
  });
});

describe("worker heartbeat (to-do.md P2-11.4)", () => {
  // /readyz has to be able to tell "the loops are running in THIS process" from
  // "something is listening on the port", which was the entire failure of the
  // old `curl --head /` gate. These tests pin the two answers that matter and,
  // just as importantly, the false alarm that must NOT happen: a drain in the
  // middle of a minutes-long pass is working, not dead.
  function waitFor(predicate: () => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 2_000;
      const poll = () => {
        if (predicate()) return resolve();
        if (Date.now() > deadline) {
          return reject(new Error("condition not reached"));
        }
        setTimeout(poll, 1);
      };
      poll();
    });
  }

  it("reports 'never started' before any worker runs", () => {
    resetWorkerHealthForTests();

    expect(getWorkerHealth(NOW.getTime())).toEqual({
      started: false,
      uptimeMs: null,
      loops: [],
      staleLoops: [],
    });
  });

  it("marks a parked loop stale after 5 intervals, but never one mid-pass", async () => {
    resetWorkerHealthForTests();
    db.webhookInbox.findMany.mockResolvedValue([]);

    // Sleeps are captured rather than timed: every loop parks after its first
    // pass, so the heartbeat state under test is deterministic.
    let sleepers: Array<() => void> = [];
    const sleep = () =>
      new Promise<void>((resolve) => {
        sleepers.push(resolve);
      });

    // The sync-job drain never returns: this is the long reconcile that made a
    // naive "last tick older than 5x the interval" check declare a healthy
    // worker dead and pull the app out of rotation.
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });

    const handle = startWebhookInboxWorker({
      log: noLog,
      now: () => NOW,
      metricsIntervalMs: 10 * 60_000,
      pollIntervalMs: 1_000,
      sleep,
      refreshDrainIntervalMs: 1_000,
      drainRefreshTriggers: async () => {},
      drainReconciliations: async () => {},
      drainSyncJobs: () => jobGate,
      drainRetention: async () => {},
      drainDedupSweep: async () => {},
    });

    // Five of the six loops park in sleep; sync-job-drain is still in its pass.
    await waitFor(() => sleepers.length >= 5);

    const staleMs = WORKER_STALE_INTERVAL_MULTIPLIER * 1_000 + 1;
    const health = getWorkerHealth(NOW.getTime() + staleMs);

    expect(health.started).toBe(true);
    expect(health.uptimeMs).toBe(staleMs);
    expect(health.loops.map((loop) => loop.name).sort()).toEqual([
      "claim",
      "dedup-sweep",
      "reconciliation-drain",
      "refresh-drain",
      "retention-drain",
      "sync-job-drain",
    ]);

    const job = health.loops.find((loop) => loop.name === "sync-job-drain")!;
    expect(job.inFlight).toBe(true);
    expect(job.stale).toBe(false);
    expect(health.staleLoops).not.toContain("sync-job-drain");

    const refresh = health.loops.find((loop) => loop.name === "refresh-drain")!;
    expect(refresh.inFlight).toBe(false);
    expect(refresh.stale).toBe(true);
    expect(health.staleLoops).toContain("refresh-drain");
    expect(health.staleLoops).toContain("claim");

    // Within its budget the same parked loop is healthy: the threshold is a
    // multiple of the loop's OWN interval, not a global constant.
    expect(getWorkerHealth(NOW.getTime() + 1_500).staleLoops).toEqual([]);

    // ...but in flight is not a free pass forever. Past the ceiling, a pass that
    // has never returned is reported stale like anything else. Without this
    // bound, a loop that dies mid-pass keeps inFlight set for the life of the
    // process and reports a DEAD worker as healthy, which is exactly the lie
    // /readyz exists to catch.
    const wedged = getWorkerHealth(NOW.getTime() + WORKER_MAX_IN_FLIGHT_MS + 1);
    const wedgedJob = wedged.loops.find((loop) => loop.name === "sync-job-drain")!;
    expect(wedgedJob.inFlight).toBe(true);
    expect(wedgedJob.stale).toBe(true);
    expect(wedged.staleLoops).toContain("sync-job-drain");

    releaseJob();
    const stopping = handle.stop();
    for (let i = 0; i < 20 && sleepers.length > 0; i += 1) {
      const pending = sleepers;
      sleepers = [];
      for (const wake of pending) wake();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await stopping;
  });

  it("reports a loop that CRASHED mid-pass as stale, not as forever in flight", async () => {
    // The crash the code's own comment names: the drain throws, and the log sink
    // throws while reporting it, so the throw escapes the loop entirely.
    // supervise() catches it and the loop is gone. If the in-flight stamp were
    // cleared after the catch instead of in a `finally`, the dead loop would
    // still be marked in flight and would suppress its own staleness for the
    // whole in-flight ceiling, on a worker that is never coming back.
    resetWorkerHealthForTests();
    db.webhookInbox.findMany.mockResolvedValue([]);

    let sleepers: Array<() => void> = [];
    const sleep = () =>
      new Promise<void>((resolve) => {
        sleepers.push(resolve);
      });

    const handle = startWebhookInboxWorker({
      log: (line: Record<string, unknown>) => {
        if (line.event === "refresh-drain-error") {
          throw new Error("the log sink is down too");
        }
      },
      now: () => NOW,
      metricsIntervalMs: 10 * 60_000,
      pollIntervalMs: 1_000,
      sleep,
      refreshDrainIntervalMs: 1_000,
      drainRefreshTriggers: async () => {
        throw new Error("refresh drain exploded");
      },
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: async () => {},
      drainDedupSweep: async () => {},
    });

    // The five surviving loops park in sleep; refresh-drain is dead.
    await waitFor(() => sleepers.length >= 5);

    const staleMs = WORKER_STALE_INTERVAL_MULTIPLIER * 1_000 + 1;
    const health = getWorkerHealth(NOW.getTime() + staleMs);
    const refresh = health.loops.find((loop) => loop.name === "refresh-drain")!;

    expect(refresh.inFlight).toBe(false);
    expect(refresh.stale).toBe(true);
    expect(health.staleLoops).toContain("refresh-drain");

    const stopping = handle.stop();
    for (let i = 0; i < 20 && sleepers.length > 0; i += 1) {
      const pending = sleepers;
      sleepers = [];
      for (const wake of pending) wake();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await stopping;
  });
});

describe("startWebhookInboxWorker — durable leader coordination", () => {
  function waitUntil(predicate: () => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 2_000;
      const poll = () => {
        if (predicate()) return resolve();
        if (Date.now() > deadline) {
          return reject(new Error("condition not reached"));
        }
        setTimeout(poll, 1);
      };
      poll();
    });
  }

  function leaderLease(
    fencingToken: bigint,
    ownerId: string = OWNER,
  ): WorkerLeaderLease {
    return {
      id: "webhook-worker",
      ownerId,
      fencingToken,
      leaseExpiresAt: new Date(Date.now() + 45_000),
      heartbeatAt: new Date(),
      remainingLeaseMs: 45_000,
    };
  }

  function electedOptions(overrides: Record<string, unknown> = {}) {
    return {
      leaderElection: true,
      ownerId: OWNER,
      log: noLog,
      metricsIntervalMs: 10 * 60_000,
      // Inner loops yield through a macrotask so stop can settle all six.
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      drainRefreshTriggers: async () => {},
      drainReconciliations: async () => {},
      drainSyncJobs: async () => {},
      drainRetention: async () => {},
      drainDedupSweep: async () => {},
      ...overrides,
    };
  }

  it("keeps a contending process in readiness-visible standby without starting work", async () => {
    resetWorkerHealthForTests();
    const logs: Array<Record<string, unknown>> = [];
    const acquireLeaderLease = vi.fn(async () => null);

    const handle = startWebhookInboxWorker(
      electedOptions({
        log: (line: Record<string, unknown>) => logs.push(line),
        acquireLeaderLease,
        // Never resolves on its own; handle.stop must interrupt standby.
        leaderSleep: () => new Promise<void>(() => {}),
      }),
    );

    await waitUntil(() =>
      logs.some((line) => line.event === "leader-standby"),
    );

    expect(acquireLeaderLease).toHaveBeenCalledTimes(1);
    expect(db.webhookInbox.findMany).not.toHaveBeenCalled();
    expect(logs.some((line) => line.event === "started")).toBe(false);
    expect(getWorkerHealth().loops.map((loop) => loop.name)).toEqual([
      "leader-election",
    ]);

    await handle.stop();
  });

  it("starts the six work loops only after acquiring the fenced lease", async () => {
    resetWorkerHealthForTests();
    const lease = leaderLease(11n);
    const logs: Array<Record<string, unknown>> = [];
    const releaseLeaderLease = vi.fn(async () => true);

    const handle = startWebhookInboxWorker(
      electedOptions({
        log: (line: Record<string, unknown>) => logs.push(line),
        acquireLeaderLease: vi.fn(async () => lease),
        renewLeaderLease: vi.fn(async () => lease),
        releaseLeaderLease,
        leaderSleep: () => new Promise<void>(() => {}),
      }),
    );

    await waitUntil(() =>
      logs.some((line) => line.event === "started"),
    );

    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "leader-acquired",
        fencingToken: "11",
      }),
    );
    expect(getWorkerHealth().loops.map((loop) => loop.name).sort()).toEqual([
      "claim",
      "dedup-sweep",
      "leader-lease-renewal",
      "reconciliation-drain",
      "refresh-drain",
      "retention-drain",
      "sync-job-drain",
    ]);

    await handle.stop();
    expect(releaseLeaderLease).toHaveBeenCalledWith(
      expect.anything(),
      lease,
    );
  });

  it("stops a fenced-out leader and reacquires before starting loops again", async () => {
    resetWorkerHealthForTests();
    const first = leaderLease(21n);
    const second = leaderLease(22n);
    const logs: Array<Record<string, unknown>> = [];
    const leaderSleeps: Array<() => void> = [];
    const acquireLeaderLease = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockResolvedValue(null);
    const renewLeaderLease = vi.fn().mockResolvedValueOnce(null);
    const releaseLeaderLease = vi.fn(async () => false);

    const handle = startWebhookInboxWorker(
      electedOptions({
        log: (line: Record<string, unknown>) => logs.push(line),
        acquireLeaderLease,
        renewLeaderLease,
        releaseLeaderLease,
        leaderSleep: () =>
          new Promise<void>((resolve) => {
            leaderSleeps.push(resolve);
          }),
      }),
    );

    await waitUntil(
      () =>
        logs.filter((line) => line.event === "leader-acquired").length === 1 &&
        leaderSleeps.length >= 1,
    );
    leaderSleeps.shift()?.();

    await waitUntil(
      () =>
        logs.filter((line) => line.event === "leader-acquired").length === 2 &&
        leaderSleeps.length >= 1,
    );

    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "leader-lost",
        fencingToken: "21",
      }),
    );
    expect(renewLeaderLease).toHaveBeenCalledWith(
      expect.anything(),
      first,
      expect.any(Number),
    );
    expect(
      logs.filter((line) => line.event === "started"),
    ).toHaveLength(2);
    expect(acquireLeaderLease).toHaveBeenCalledTimes(2);

    await handle.stop();
    expect(releaseLeaderLease).toHaveBeenCalledTimes(2);
    expect(releaseLeaderLease).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      second,
    );
  });

  it("stops leader work when a renewal is still pending at lease expiry", async () => {
    resetWorkerHealthForTests();
    const lease = leaderLease(31n);
    const logs: Array<Record<string, unknown>> = [];
    const leaderSleeps: Array<{ ms: number; resolve: () => void }> = [];
    const acquireLeaderLease = vi
      .fn()
      .mockResolvedValueOnce(lease)
      .mockResolvedValue(null);
    const renewLeaderLease = vi.fn(
      () => new Promise<WorkerLeaderLease | null>(() => {}),
    );
    const releaseLeaderLease = vi.fn(async () => true);

    const handle = startWebhookInboxWorker(
      electedOptions({
        log: (line: Record<string, unknown>) => logs.push(line),
        acquireLeaderLease,
        renewLeaderLease,
        releaseLeaderLease,
        leaderSleep: (ms: number) =>
          new Promise<void>((resolve) => {
            leaderSleeps.push({ ms, resolve });
          }),
      }),
    );

    await waitUntil(
      () =>
        logs.some((line) => line.event === "started") &&
        leaderSleeps.some(({ ms }) => ms === 10_000),
    );
    leaderSleeps.find(({ ms }) => ms === 10_000)?.resolve();

    await waitUntil(
      () =>
        renewLeaderLease.mock.calls.length === 1 &&
        leaderSleeps.some(({ ms }) => ms > 10_000),
    );
    leaderSleeps.find(({ ms }) => ms > 10_000)?.resolve();

    await waitUntil(
      () =>
        logs.some((line) => line.event === "leader-renew-deadline") &&
        logs.some((line) => line.event === "leader-standby"),
    );

    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "leader-renew-deadline",
        fencingToken: "31",
      }),
    );
    expect(getWorkerHealth().loops.map((loop) => loop.name)).toEqual([
      "leader-election",
    ]);
    expect(releaseLeaderLease).toHaveBeenCalledWith(
      expect.anything(),
      lease,
    );

    await handle.stop();
  });

  it("arms the renewal deadline from PostgreSQL TTL, not the app host wall clock", async () => {
    resetWorkerHealthForTests();
    const lease = {
      ...leaderLease(41n),
      // A badly lagging app clock would interpret this as hours away. The DB
      // reports the only duration the coordinator is allowed to trust.
      leaseExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      remainingLeaseMs: 12_000,
    };
    let monotonicMs = 0;
    const sleeps: Array<{ ms: number; resolve: () => void }> = [];
    const logs: Array<Record<string, unknown>> = [];
    const renewLeaderLease = vi.fn(
      () => new Promise<WorkerLeaderLease | null>(() => {}),
    );
    const handle = startWebhookInboxWorker(
      electedOptions({
        log: (line: Record<string, unknown>) => logs.push(line),
        acquireLeaderLease: vi
          .fn()
          .mockResolvedValueOnce(lease)
          .mockResolvedValue(null),
        renewLeaderLease,
        releaseLeaderLease: vi.fn(async () => true),
        leaderMonotonicNow: () => monotonicMs,
        leaderSleep: (ms: number) =>
          new Promise<void>((resolve) => sleeps.push({ ms, resolve })),
      }),
    );

    await waitUntil(() => sleeps.some(({ ms }) => ms === 10_000));
    monotonicMs = 10_000;
    sleeps.find(({ ms }) => ms === 10_000)?.resolve();

    await waitUntil(
      () =>
        renewLeaderLease.mock.calls.length === 1 &&
        sleeps.some(({ ms }) => ms === 2_000),
    );
    monotonicMs = 12_000;
    sleeps.find(({ ms }) => ms === 2_000)?.resolve();

    await waitUntil(() =>
      logs.some((line) => line.event === "leader-renew-deadline"),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "leader-renew-deadline",
        fencingToken: "41",
      }),
    );

    await handle.stop();
  });
});
