import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import prisma, { DATABASE_LOCK_TIMEOUT_MS } from "../app/db.server";
import {
  SIDEKICK_FLIP_TIMEOUT_MS,
  SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
  getSidekickSkuRecommendation,
  patchSidekickShopifyProduct,
  rebuildSidekickSquareIndex,
  replaceSidekickShopifyIndex,
} from "../app/.server/sidekick-read-model";
import type { SweepVariantRow } from "../app/.server/shopify-products";

const RUN_POSTGRES_TESTS = process.env.SIDEKICK_POSTGRES_TESTS === "1";
const TEST_SHOP_PREFIX = "sidekick-postgres-test-";
const control = new PrismaClient();

function shopifyRow(sku: string, product = 1): SweepVariantRow {
  return {
    variantId: `gid://shopify/ProductVariant/${product}`,
    variantTitle: "100g",
    sku,
    priceCents: 1200,
    inventoryQuantity: 5,
    productId: `gid://shopify/Product/${product}`,
    productTitle: "Taiwanese Black Tea",
    productStatus: "ACTIVE",
    productType: "Loose Leaf Tea",
    productTotalInventory: 5,
    productCreatedAtMs: Date.now(),
    productUpdatedAtMs: Date.now(),
    variantImageUrl: null,
    productImageUrl: null,
  };
}

async function deleteTestRows(): Promise<void> {
  await prisma.sidekickSkuEntry.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.sidekickStage.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.sidekickProductRevision.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.sidekickReadState.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.squareVariation.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.squareItem.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.squareConnection.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
  await prisma.session.deleteMany({
    where: { shop: { startsWith: TEST_SHOP_PREFIX } },
  });
}

async function waitForAdvisoryWaiters(expected: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await control.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*)::bigint AS count
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND granted = false
        AND database = (
          SELECT oid FROM pg_database WHERE datname = current_database()
        )
    `;
    if (Number(row?.count ?? 0n) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expected} advisory-lock waiters`);
}

async function holdSidekickSourceLock(
  tx: Prisma.TransactionClient,
  shop: string,
  source: "SHOPIFY" | "SQUARE",
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1
    FROM pg_advisory_xact_lock(
      hashtextextended(${`sidekick:${source}:${shop}`}, 0)
    )
  `;
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "Sidekick read-model PostgreSQL generation fencing",
  () => {
    beforeEach(deleteTestRows);

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("keeps a newer Shopify webhook when an older sweep finishes afterward", async () => {
      const shop = `${TEST_SHOP_PREFIX}shopify.myshopify.com`;
      const olderAt = new Date("2026-07-23T11:00:00.000Z");
      const newerAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });
      await prisma.sidekickReadState.create({
        data: {
          shop,
          shopifyDataAt: new Date("2026-07-23T10:00:00.000Z"),
          shopifyComplete: true,
        },
      });
      await prisma.sidekickSkuEntry.create({
        data: {
          shop,
          source: "SHOPIFY",
          sourceId: "gid://shopify/ProductVariant/1",
          parentId: "gid://shopify/Product/1",
          sku: "INITIAL-001",
          normalizedSku: "INITIAL-001",
        },
      });

      let webhookWrite: Promise<boolean> | undefined;
      let oldSweepWrite: Promise<unknown> | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SHOPIFY");

        webhookWrite = patchSidekickShopifyProduct(
          shop,
          [shopifyRow("NEW-001")],
          newerAt,
        );
        await waitForAdvisoryWaiters(1);

        oldSweepWrite = replaceSidekickShopifyIndex(
          shop,
          {
            variants: [shopifyRow("OLD-001")],
            shopCurrency: "USD",
            partial: false,
          },
          olderAt,
        );
        await waitForAdvisoryWaiters(2);
      });
      await Promise.all([webhookWrite, oldSweepWrite]);

      const [entries, state] = await Promise.all([
        prisma.sidekickSkuEntry.findMany({
          where: { shop, source: "SHOPIFY" },
          orderBy: { normalizedSku: "asc" },
        }),
        prisma.sidekickReadState.findUniqueOrThrow({ where: { shop } }),
      ]);

      expect(entries.map((entry) => entry.normalizedSku)).toEqual(["NEW-001"]);
      expect(state.shopifyDataAt).toEqual(newerAt);
      expect(state.shopifyComplete).toBe(true);
    }, 15_000);

    // to-do.md P2-6.2. Same interleaving as above, but the sweep also covers a
    // product the webhook never touched. Before the split fence, the newer
    // webhook made the whole sweep lose, so that second product never reached
    // the index at all — and on a shop with steady webhook traffic every sweep
    // lost the same way, leaving the index permanently incomplete.
    it("publishes the rest of an older sweep while the patched product keeps webhook truth", async () => {
      const shop = `${TEST_SHOP_PREFIX}merge.myshopify.com`;
      const sweepAt = new Date("2026-07-23T11:00:00.000Z");
      const webhookAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });

      let webhookWrite: Promise<boolean> | undefined;
      let sweepWrite: Promise<unknown> | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SHOPIFY");

        webhookWrite = patchSidekickShopifyProduct(
          shop,
          [shopifyRow("WEBHOOK-001", 1)],
          webhookAt,
        );
        await waitForAdvisoryWaiters(1);

        sweepWrite = replaceSidekickShopifyIndex(
          shop,
          {
            variants: [shopifyRow("STALE-001", 1), shopifyRow("SWEEP-002", 2)],
            shopCurrency: "USD",
            partial: false,
          },
          sweepAt,
        );
        await waitForAdvisoryWaiters(2);
      });
      await Promise.all([webhookWrite, sweepWrite]);

      const [entries, state, revisions] = await Promise.all([
        prisma.sidekickSkuEntry.findMany({
          where: { shop, source: "SHOPIFY" },
          orderBy: { normalizedSku: "asc" },
        }),
        prisma.sidekickReadState.findUniqueOrThrow({ where: { shop } }),
        prisma.sidekickProductRevision.findMany({ where: { shop } }),
      ]);

      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "SWEEP-002",
        "WEBHOOK-001",
      ]);
      expect(state.shopifySweptAt).toEqual(sweepAt);
      expect(state.shopifyDataAt).toEqual(webhookAt);
      expect(state.shopifyComplete).toBe(true);
      // The still-ahead revision survives the sweep and keeps fencing.
      expect(revisions.map((revision) => revision.dataAt)).toEqual([webhookAt]);
    }, 15_000);

    it("keeps the newer Square generation when an older rebuild finishes afterward", async () => {
      const shop = `${TEST_SHOP_PREFIX}square.myshopify.com`;
      const olderAt = new Date("2026-07-23T11:00:00.000Z");
      const newerAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.squareConnection.create({
        data: {
          id: `${shop}-connection`,
          shop,
          merchantId: `${shop}-merchant`,
          accessToken: "test",
          refreshToken: "test",
          expiresAt: new Date("2027-07-23T00:00:00.000Z"),
          scopes: "ITEMS_READ",
          catalogSyncedAt: newerAt,
        },
      });
      const item = await prisma.squareItem.create({
        data: {
          shop,
          squareItemId: "square-item-1",
          name: "Taiwanese Black Tea",
          status: "ACTIVE",
          locationIds: [],
          rawJson: {},
          lastRefreshedAt: newerAt,
        },
      });
      await prisma.squareVariation.create({
        data: {
          shop,
          squareVariationId: "square-variation-1",
          itemId: item.id,
          squareItemId: item.squareItemId,
          name: "100g",
          sku: "SQUARE-NEW",
          rawJson: {},
        },
      });
      await prisma.sidekickReadState.create({
        data: {
          shop,
          squareConnected: true,
          squareComplete: true,
          squareDataAt: new Date("2026-07-23T10:00:00.000Z"),
        },
      });

      let newerRebuild: Promise<void> | undefined;
      let olderRebuild: Promise<void> | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SQUARE");

        newerRebuild = rebuildSidekickSquareIndex(shop, newerAt, true);
        await waitForAdvisoryWaiters(1);

        // Give the older generation a distinct stale payload. It must not
        // replace the rows already captured by the newer generation.
        await prisma.squareVariation.update({
          where: {
            shop_squareVariationId: {
              shop,
              squareVariationId: "square-variation-1",
            },
          },
          data: { sku: "SQUARE-OLD" },
        });
        olderRebuild = rebuildSidekickSquareIndex(shop, olderAt, true);
        await waitForAdvisoryWaiters(2);
      });
      await Promise.all([newerRebuild, olderRebuild]);

      const [entries, state] = await Promise.all([
        prisma.sidekickSkuEntry.findMany({
          where: { shop, source: "SQUARE" },
          orderBy: { normalizedSku: "asc" },
        }),
        prisma.sidekickReadState.findUniqueOrThrow({ where: { shop } }),
      ]);

      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "SQUARE-NEW",
      ]);
      expect(state.squareDataAt).toEqual(newerAt);
      expect(state.squareComplete).toBe(true);
    }, 15_000);

    // to-do.md P2-10.4. The Square rebuild streams the cache into a staging
    // generation in bounded batches, then flips it in atomically. Seed more
    // variations than one stage batch (STAGE_BATCH_SIZE = 500) so the stream
    // crosses a page boundary, and assert the whole generation is published and
    // the stage table is emptied afterward (the per-build GC ran).
    it("streams a multi-batch Square rebuild into the index and clears the stage", async () => {
      const shop = `${TEST_SHOP_PREFIX}stream.myshopify.com`;
      const syncedAt = new Date("2026-07-23T12:00:00.000Z");
      const VARIATION_COUNT = 601;

      await prisma.squareConnection.create({
        data: {
          id: `${shop}-connection`,
          shop,
          merchantId: `${shop}-merchant`,
          accessToken: "test",
          refreshToken: "test",
          expiresAt: new Date("2027-07-23T00:00:00.000Z"),
          scopes: "ITEMS_READ",
          catalogSyncedAt: syncedAt,
        },
      });
      const item = await prisma.squareItem.create({
        data: {
          shop,
          squareItemId: "square-item-stream",
          name: "Streamed Tea",
          status: "ACTIVE",
          locationIds: [],
          rawJson: {},
          lastRefreshedAt: syncedAt,
        },
      });
      await prisma.squareVariation.createMany({
        data: Array.from({ length: VARIATION_COUNT }, (_, index) => ({
          shop,
          squareVariationId: `square-variation-${String(index).padStart(4, "0")}`,
          itemId: item.id,
          squareItemId: item.squareItemId,
          name: "100g",
          sku: `STREAM-${String(index).padStart(4, "0")}`,
          rawJson: {},
        })),
      });

      await rebuildSidekickSquareIndex(shop, syncedAt, true);

      const [entryCount, stageCount, state] = await Promise.all([
        prisma.sidekickSkuEntry.count({ where: { shop, source: "SQUARE" } }),
        prisma.sidekickStage.count({ where: { shop } }),
        prisma.sidekickReadState.findUniqueOrThrow({ where: { shop } }),
      ]);

      expect(entryCount).toBe(VARIATION_COUNT);
      expect(stageCount).toBe(0);
      expect(state.squareDataAt).toEqual(syncedAt);
      expect(state.squareComplete).toBe(true);
    }, 30_000);

    // to-do.md P2-10.4. A webhook patch that commits WHILE a full sweep is in
    // flight (staged, not yet flipped) must survive the flip: the sweep stages
    // its rows outside the writer lock, so the split fence has to be recomputed
    // at flip time, not at stage time. The patch is enqueued on the lock ahead
    // of the sweep's flip, so it commits first — exactly the mid-stage window —
    // and the flip must carry the patched product forward while still
    // publishing the untouched product, then leave no staged rows behind.
    it("keeps a patch that lands mid-stage and clears the stage on flip", async () => {
      const shop = `${TEST_SHOP_PREFIX}midstage.myshopify.com`;
      const sweepAt = new Date("2026-07-23T11:00:00.000Z");
      const patchAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });

      let patchWrite: Promise<boolean> | undefined;
      let sweepWrite: Promise<unknown> | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SHOPIFY");

        // Patch queues on the lock FIRST, so on release it commits before the
        // sweep's flip — the mid-stage window.
        patchWrite = patchSidekickShopifyProduct(
          shop,
          [shopifyRow("PATCH-001", 1)],
          patchAt,
        );
        await waitForAdvisoryWaiters(1);

        // Sweep stages its rows lock-free, then queues behind the patch.
        sweepWrite = replaceSidekickShopifyIndex(
          shop,
          {
            variants: [shopifyRow("STALE-001", 1), shopifyRow("SWEEP-002", 2)],
            shopCurrency: "USD",
            partial: false,
          },
          sweepAt,
        );
        await waitForAdvisoryWaiters(2);
      });
      await Promise.all([patchWrite, sweepWrite]);

      const [entries, stageCount, state] = await Promise.all([
        prisma.sidekickSkuEntry.findMany({
          where: { shop, source: "SHOPIFY" },
          orderBy: { normalizedSku: "asc" },
        }),
        prisma.sidekickStage.count({ where: { shop } }),
        prisma.sidekickReadState.findUniqueOrThrow({ where: { shop } }),
      ]);

      // Patched product keeps webhook truth; the untouched product publishes
      // from the staged sweep. The stale staged row for product 1 never wins.
      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "PATCH-001",
        "SWEEP-002",
      ]);
      expect(stageCount).toBe(0);
      expect(state.shopifySweptAt).toEqual(sweepAt);
      expect(state.shopifyDataAt).toEqual(patchAt);
      expect(state.shopifyComplete).toBe(true);
    }, 15_000);

    // Regression for the review finding at sidekick-read-model.ts:596. An
    // inventory webhook updates SquareVariation.inventoryTotal WITHOUT advancing
    // catalogSyncedAt, so if it commits during the (unlocked) stream window the
    // rebuild's watermark fence stays satisfied. The flip must NOT republish the
    // stale staged inventory over that fresher value; it re-reads inventory live
    // from SquareVariation. Pre-fix (verbatim staged copy) this ends at 5.
    it("republishes live SquareVariation inventory when an inventory update lands mid-stream", async () => {
      const shop = `${TEST_SHOP_PREFIX}inventory.myshopify.com`;
      const syncedAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.squareConnection.create({
        data: {
          id: `${shop}-connection`,
          shop,
          merchantId: `${shop}-merchant`,
          accessToken: "test",
          refreshToken: "test",
          expiresAt: new Date("2027-07-23T00:00:00.000Z"),
          scopes: "ITEMS_READ",
          catalogSyncedAt: syncedAt,
        },
      });
      const item = await prisma.squareItem.create({
        data: {
          shop,
          squareItemId: "square-item-inv",
          name: "Inventory Tea",
          status: "ACTIVE",
          locationIds: [],
          rawJson: {},
          lastRefreshedAt: syncedAt,
        },
      });
      await prisma.squareVariation.create({
        data: {
          shop,
          squareVariationId: "square-variation-inv",
          itemId: item.id,
          squareItemId: item.squareItemId,
          name: "100g",
          sku: "SQUARE-INV",
          inventoryTotal: 5,
          rawJson: {},
        },
      });
      // A prior generation is already published; the flip will delete+republish
      // it, which is exactly what could revert the webhook's fresher inventory.
      await prisma.sidekickSkuEntry.create({
        data: {
          shop,
          source: "SQUARE",
          sourceId: "square-variation-inv",
          parentId: item.squareItemId,
          sku: "SQUARE-INV",
          normalizedSku: "SQUARE-INV",
          inventory: 5,
        },
      });

      let rebuild: Promise<void> | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SQUARE");
        // Streams inventoryTotal=5 into the stage, then blocks on the flip lock.
        rebuild = rebuildSidekickSquareIndex(shop, syncedAt, true);
        await waitForAdvisoryWaiters(1);
        // Inventory webhook lands mid-stream: advances inventoryTotal, leaves
        // catalogSyncedAt untouched, so the watermark fence still passes.
        await prisma.squareVariation.update({
          where: {
            shop_squareVariationId: {
              shop,
              squareVariationId: "square-variation-inv",
            },
          },
          data: { inventoryTotal: 42 },
        });
      });
      await rebuild;

      const entry = await prisma.sidekickSkuEntry.findFirstOrThrow({
        where: { shop, source: "SQUARE" },
      });
      expect(entry.inventory).toBe(42);
    }, 15_000);

    // Regression for the review finding at sidekick-read-model.ts:176. Stage
    // rows orphaned by a crash between staging and discardStage have no owner
    // left to delete them. The next build for the shop must reclaim any stage
    // rows older than STAGE_TTL_MS. Pre-fix (no sweep) the orphan survives.
    it("sweeps stage rows an earlier crashed build orphaned", async () => {
      const shop = `${TEST_SHOP_PREFIX}orphan.myshopify.com`;
      const syncedAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.squareConnection.create({
        data: {
          id: `${shop}-connection`,
          shop,
          merchantId: `${shop}-merchant`,
          accessToken: "test",
          refreshToken: "test",
          expiresAt: new Date("2027-07-23T00:00:00.000Z"),
          scopes: "ITEMS_READ",
          catalogSyncedAt: syncedAt,
        },
      });
      const item = await prisma.squareItem.create({
        data: {
          shop,
          squareItemId: "square-item-orphan",
          name: "Orphan Tea",
          status: "ACTIVE",
          locationIds: [],
          rawJson: {},
          lastRefreshedAt: syncedAt,
        },
      });
      await prisma.squareVariation.create({
        data: {
          shop,
          squareVariationId: "square-variation-orphan",
          itemId: item.id,
          squareItemId: item.squareItemId,
          name: "100g",
          sku: "SQUARE-LIVE",
          rawJson: {},
        },
      });
      // A generation a crashed build left behind: staged long ago, never GC'd.
      await prisma.sidekickStage.create({
        data: {
          shop,
          source: "SQUARE",
          generation: "orphaned-generation",
          sourceId: "ghost-variation",
          sku: "GHOST",
          normalizedSku: "GHOST",
          createdAt: new Date(Date.now() - 2 * 60 * 60 * 1_000),
        },
      });

      await rebuildSidekickSquareIndex(shop, syncedAt, true);

      const orphaned = await prisma.sidekickStage.findMany({
        where: { shop, generation: "orphaned-generation" },
      });
      expect(orphaned).toHaveLength(0);
    }, 15_000);

    // to-do.md P2-10.5, and the retired advisory-lock-budgets item.
    // THE FLIP'S LOCK WAITERS WERE ON PRISMA'S 5s
    // DEFAULT, AND THEN BRIEFLY ON A 15s BUDGET THAT WAS NO BETTER.
    //
    // WHAT THIS TEST CANNOT COVER, stated first so nobody reads it as covering
    // the whole bound. The throwaway DATABASE_URL this suite runs against
    // carries NONE of the V9.5 connection-string options, and in particular no
    // lock_timeout, so nothing here cancels a waiter — the next test installs a
    // real lock_timeout itself to cover that half. What this one covers is the
    // waiter's OWN budget: that a write behind a full-length flip WAITS and
    // then COMMITS, rather than being torn down by Prisma.
    //
    // replaceSidekickShopifyIndex may hold sidekick:SHOPIFY:<shop> for up to
    // SIDEKICK_FLIP_TIMEOUT_MS. patchSidekickShopifyProduct takes the same lock
    // through a BLOCKING pg_advisory_xact_lock and originally passed no
    // transaction options, so on the client default it had five seconds TOTAL:
    // lock wait plus its own statements. A flip that ran six seconds therefore
    // did not make the patch wait, it killed the patch with P2028. A 15s
    // waiter budget moved that boundary without removing it: a 20s flip still
    // killed the patch, and killed it AFTER the full wait, because Postgres
    // cannot interrupt a waiter already queued in its lock manager.
    //
    // The budget that saves it is SIDEKICK_WORKER_WRITE_TIMEOUT_MS, sized for a
    // full lock_timeout wait plus the write's own statements and asked for BY
    // the worker write path rather than inherited from the client. THE HOLD
    // HERE IS THE FLIP'S OWN CEILING, which is what makes this the real
    // regression test: at any waiter budget below SIDEKICK_FLIP_TIMEOUT_MS this
    // test fails with the P2028 it was written for.
    //
    // That is not a slow webhook, it is a lost one. applyProductUpdateWebhook
    // runs INLINE in webhooks.products.update.ts, and graftProductIntoSweep has
    // already amended the in-memory sweep by the time the write is attempted, so
    // the failure leaves memory and database disagreeing; the durable retry
    // queues behind the same lock, burns inbox attempts, and can dead-letter a
    // products/update or a products/delete, leaving the index stale or
    // resurrecting a deleted product.
    it("applies a patch issued while the writer lock is held for a full flip's ceiling", async () => {
      const shop = `${TEST_SHOP_PREFIX}lockwait.myshopify.com`;
      const patchAt = new Date("2026-07-23T12:00:00.000Z");
      // Derived, not hard-coded: the longest hold the flip's own budget permits
      // is exactly the hold a waiter has to survive on its first pass.
      const holdMs = SIDEKICK_FLIP_TIMEOUT_MS;

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });

      let patchWrite: Promise<boolean> | undefined;
      const heldFrom = Date.now();
      await control.$transaction(
        async (tx) => {
          await holdSidekickSourceLock(tx, shop, "SHOPIFY");
          patchWrite = patchSidekickShopifyProduct(
            shop,
            [shopifyRow("LOCKWAIT-001")],
            patchAt,
          );
          // Only proceed once the patch is genuinely BLOCKED on the lock. Without
          // this the sleep below could elapse before the patch ever asks for it,
          // and the test would pass on a client that still had 5s.
          await waitForAdvisoryWaiters(1);
          await new Promise((resolve) => setTimeout(resolve, holdMs));
        },
        // The holder needs a budget of its own, and states it: `control` is a
        // BARE PrismaClient, so it is on Prisma's 5s default and could not hold
        // the lock for a flip's length without this.
        { timeout: holdMs + 15_000, maxWait: 10_000 },
      );

      // Must RESOLVE, not reject. A P2028 here is the pre-fix behaviour, and it
      // is what a waiter budget shorter than the flip produces.
      await patchWrite;
      expect(Date.now() - heldFrom).toBeGreaterThanOrEqual(holdMs);

      const entries = await prisma.sidekickSkuEntry.findMany({
        where: { shop, source: "SHOPIFY" },
      });
      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "LOCKWAIT-001",
      ]);
    }, SIDEKICK_FLIP_TIMEOUT_MS + 60_000);

    // THE OTHER END OF THE WAIT, AND THE ONLY TEST IN THIS REPOSITORY THAT RUNS
    // AGAINST A REAL lock_timeout (to-do.md retired item: advisory-lock
    // budgets).
    //
    // SIDEKICK_WORKER_WRITE_TIMEOUT_MS is derived as DATABASE_LOCK_TIMEOUT_MS +
    // SIDEKICK_INLINE_WRITE_TIMEOUT_MS, which is a claim about what bounds the
    // wait: not the flip's declared budget (that bounds the flip's WORK, not how
    // long it may HOLD the lock) but lock_timeout, which bounds one statement's
    // wait. So the failure mode this budget accepts is Postgres cancelling the
    // waiter at lock_timeout, and the shape of that cancellation is what the
    // inbox has to classify.
    //
    // The throwaway DATABASE_URL carries no lock_timeout, so this test INSTALLS
    // one on the database for its own duration and resets it after. That is why
    // the app client is disconnected first and last: a pooled connection opened
    // before the ALTER DATABASE would still be running without the setting.
    //
    // The shape asserted below was captured from a real run rather than guessed:
    // Prisma surfaces it as a PrismaClientKnownRequestError with code P2010
    // (raw query failed) whose meta carries { code: "55P03", message:
    // "ERROR: canceling statement due to lock timeout" }. It is NOT a P2028, and
    // it is NOT a DurableQueueTerminalError, which is exactly why failQueueRow
    // routes it RETRYABLE — proven in tests/webhook-inbox-worker.test.ts against
    // this same shape.
    it("is cancelled by lock_timeout (55P03) when the writer lock is held past it, and applies on replay", async () => {
      const shop = `${TEST_SHOP_PREFIX}locktimeout.myshopify.com`;
      const patchAt = new Date("2026-07-23T12:00:00.000Z");
      // Past lock_timeout, but still under the waiter's own Prisma budget, so
      // the error under test is unambiguously Postgres' cancellation and not a
      // P2028 racing it.
      const holdMs = DATABASE_LOCK_TIMEOUT_MS + 3_000;
      expect(holdMs).toBeLessThan(SIDEKICK_WORKER_WRITE_TIMEOUT_MS);

      const [{ current_database: database }] = await control.$queryRaw<
        Array<{ current_database: string }>
      >`SELECT current_database()`;

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });

      let rejection: unknown;
      let rejectedAfterMs: number | undefined;
      let blocked: Promise<void> | undefined;
      try {
        await control.$executeRawUnsafe(
          `ALTER DATABASE "${database}" SET lock_timeout = ${DATABASE_LOCK_TIMEOUT_MS}`,
        );
        // Force the app client to open fresh connections, which is what picks
        // the new setting up.
        await prisma.$disconnect();
        const [{ lock_timeout: applied }] = await prisma.$queryRaw<
          Array<{ lock_timeout: string }>
        >`SHOW lock_timeout`;
        expect(
          applied,
          "the waiter's connection did not pick up the installed lock_timeout, " +
            "so anything this test then proves is about the wrong database",
        ).toBe("30s");

        const askedAt = Date.now();
        await control.$transaction(
          async (tx) => {
            await holdSidekickSourceLock(tx, shop, "SHOPIFY");
            // Attached immediately and awaited OUTSIDE this transaction, for
            // the same reason as ever: this write is expected to reject, and an
            // unattached rejection would take the process down, but awaiting it
            // in here would deadlock against the lock this transaction holds.
            blocked = patchSidekickShopifyProduct(
              shop,
              [shopifyRow("LOCKTIMEOUT-001")],
              patchAt,
            ).then(
              () => undefined,
              (error: unknown) => {
                rejection = error;
                rejectedAfterMs = Date.now() - askedAt;
              },
            );
            await waitForAdvisoryWaiters(1);
            await new Promise((resolve) => setTimeout(resolve, holdMs));
          },
          { timeout: holdMs + 15_000, maxWait: 10_000 },
        );
        await blocked;
      } finally {
        await control.$executeRawUnsafe(
          `ALTER DATABASE "${database}" RESET lock_timeout`,
        );
        await prisma.$disconnect();
      }

      expect(rejection).toBeDefined();
      const known = rejection as { code?: string; meta?: { code?: string } };
      expect(known.code).toBe("P2010");
      expect(known.meta?.code).toBe("55P03");
      expect(String((rejection as Error).message)).toMatch(
        /canceling statement due to lock timeout/i,
      );
      // Cancelled AT lock_timeout, not when the holder eventually let go: the
      // wait is bounded per statement by Postgres, which is the fact the whole
      // budget derivation rests on.
      expect(rejectedAfterMs).toBeGreaterThanOrEqual(
        DATABASE_LOCK_TIMEOUT_MS - 2_000,
      );
      expect(rejectedAfterMs).toBeLessThan(holdMs);
      // Nothing written: the failure is total rather than partial, which is what
      // makes replaying the whole delivery the correct recovery.
      const afterFailure = await prisma.sidekickSkuEntry.findMany({
        where: { shop, source: "SHOPIFY" },
      });
      expect(afterFailure).toHaveLength(0);

      // THE REPLAY. The inbox re-applies the same delivery on a later attempt;
      // by then the lock is free and the write lands unchanged.
      const replayed = await patchSidekickShopifyProduct(
        shop,
        [shopifyRow("LOCKTIMEOUT-001")],
        patchAt,
      );
      expect(replayed).toBe(true);
      const entries = await prisma.sidekickSkuEntry.findMany({
        where: { shop, source: "SHOPIFY" },
      });
      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "LOCKTIMEOUT-001",
      ]);
    }, DATABASE_LOCK_TIMEOUT_MS + 60_000);

    // The other half of the same contract. The INLINE webhook route answers
    // Shopify on a five-second delivery budget, and on production the lock
    // wait itself is bounded by lock_timeout (30s) — so the route path must
    // never queue behind a flip at all. "inline" tries the lock, declines
    // IMMEDIATELY when the flip holds it (no waiting out the hold, no pinned
    // pool connection), and reports false so the caller logs the deferral; the
    // durable inbox replay — the previous test — applies the same delivery
    // once the flip commits.
    it("an inline write declines immediately while the writer lock is held, then applies once free", async () => {
      const shop = `${TEST_SHOP_PREFIX}trylock.myshopify.com`;
      const patchAt = new Date("2026-07-23T12:00:00.000Z");

      await prisma.session.create({
        data: {
          id: `${shop}-session`,
          shop,
          state: "test",
          isOnline: false,
          accessToken: "test",
        },
      });

      let declined: boolean | undefined;
      let declinedAfterMs: number | undefined;
      await control.$transaction(async (tx) => {
        await holdSidekickSourceLock(tx, shop, "SHOPIFY");
        const askedAt = Date.now();
        declined = await patchSidekickShopifyProduct(
          shop,
          [shopifyRow("TRYLOCK-001")],
          patchAt,
          "inline",
        );
        declinedAfterMs = Date.now() - askedAt;
      });

      expect(declined).toBe(false);
      // "Immediately" is the point: well under both inline bounds (the 5s
      // transaction budget and Shopify's own delivery deadline), with margin
      // for CI noise.
      expect(declinedAfterMs).toBeLessThan(2_000);
      const whileHeld = await prisma.sidekickSkuEntry.findMany({
        where: { shop, source: "SHOPIFY" },
      });
      expect(whileHeld).toHaveLength(0);

      // Lock released: the same inline write now applies normally, so the
      // path only ever costs a delivery the replay was already going to make.
      const applied = await patchSidekickShopifyProduct(
        shop,
        [shopifyRow("TRYLOCK-001")],
        patchAt,
        "inline",
      );
      expect(applied).toBe(true);
      const entries = await prisma.sidekickSkuEntry.findMany({
        where: { shop, source: "SHOPIFY" },
      });
      expect(entries.map((entry) => entry.normalizedSku)).toEqual([
        "TRYLOCK-001",
      ]);
    }, 15_000);
  },
);

/**
 * The request-targeted retrieval (to-do.md retired item: Sidekick scale and
 * response limits) filters by category and groups
 * by normalizedSku. "No new index is needed" was a hypothesis, not a given, so
 * it is MEASURED here, on a table shaped like a real one.
 *
 * THE SEED IS THE POINT, and the first version of it was wrong. It held two
 * shops of 12,000 rows each, which made the shop under test HALF the table —
 * and at that selectivity the ordinary planner is right to seq-scan, because
 * an index that returns half the rows costs more than reading them in order.
 * The suite recorded that as a failure of the schema when it was an artefact of
 * the fixture: the label-space read failed on stock PostgreSQL 17.10 for
 * exactly that reason, and no reader could reproduce the plans the PR claimed.
 *
 * So: 35 shops, the one under test holding 12,000 of about 420,000 rows, or
 * under 3% — a shop that is a small fraction of a multi-tenant table, which is
 * what every shop on this app is. ANALYZE after, because the planner decides
 * from statistics and an unanalyzed table would measure the seed instead of the
 * schema.
 *
 * WHAT IS ASSERTED IS PLAN SHAPE, NOT AN INDEX NAME. Pinning
 * "SidekickSkuEntry_shop_category_idx" made the suite fail when the planner
 * chose SidekickSkuEntry_shop_normalizedSku_idx instead — which is a perfectly
 * good plan, index-driven and bounded, and better than the one the assertion
 * demanded for a scope that selects most of a shop. The thing that would
 * actually hurt production is a sequential scan of the whole multi-tenant
 * table, so that is the thing asserted. The enable_seqscan = off test below is
 * the separate, cardinality-independent guard that the (shop, category) index
 * still EXISTS and is still applicable to this predicate.
 */
describe.runIf(RUN_POSTGRES_TESTS)(
  "Sidekick request-targeted retrieval query plan",
  () => {
    const shop = `${TEST_SHOP_PREFIX}plan.myshopify.com`;
    const dominantShop = `${TEST_SHOP_PREFIX}plan-dominant.myshopify.com`;
    /** Enough neighbours that the shop under test is a small slice of the
     *  table, which is the only condition under which its plans mean anything
     *  about production. */
    const FILLER_SHOP_COUNT = 33;
    const ROW_COUNT = 12_000;
    const CATEGORY_COUNT = 24;

    /**
     * Seeded in SQL, not through createMany. 420,000 rows is where the
     * measurement becomes honest, and 210 round trips of 2,000-row inserts is
     * not a per-suite cost worth paying to get there.
     */
    async function seed(
      target: string,
      offset: number,
      categoryExpression: string,
    ): Promise<void> {
      await control.$executeRawUnsafe(
        `
        INSERT INTO "SidekickSkuEntry" (
          shop, source, "sourceId", "parentId", sku, "normalizedSku",
          name, variant, category, status, inventory, "priceCents",
          "createdAt", "updatedAt"
        )
        SELECT
          $1,
          -- Mixed sources, because the dedup this plan backs only matters when
          -- the same SKU can arrive from two of them.
          CASE WHEN g % 3 = 0 THEN 'SQUARE' ELSE 'SHOPIFY' END,
          'src-' || g,
          'parent-' || (g / 4),
          (100000 + g)::text,
          (100000 + g)::text,
          'Product ' || g,
          'Variant ' || (g % 5),
          ${categoryExpression},
          'ACTIVE', 5, 1000, now(), now()
        FROM generate_series($2::bigint, $3::bigint) AS g
        `,
        target,
        offset,
        offset + ROW_COUNT - 1,
      );
    }

    // Each label is one distinct token, so a product type naming a label
    // identifies it. "Category 6" would not: every label would carry CATEGORY,
    // and a token every label carries decides nothing.
    const SPREAD_CATEGORIES = `'Family' || (g % ${CATEGORY_COUNT})`;
    // Two thirds of one shop under a single label: the skewed case, where a
    // scope selects most of the shop and an index over (shop, category) stops
    // being the obvious choice.
    const DOMINANT_CATEGORIES = `CASE WHEN g % 3 = 0 THEN 'Family0' ELSE 'Dominant' END`;

    async function explain(
      sql: string,
      values: unknown[],
      penalizeSeqScan = false,
    ): Promise<string> {
      return control.$transaction(async (tx) => {
        if (penalizeSeqScan) {
          await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
        }
        const rows = await tx.$queryRawUnsafe<Array<Record<string, string>>>(
          `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF) ${sql}`,
          ...values,
        );
        return rows.map((row) => Object.values(row)[0]).join("\n");
      });
    }

    const SCOPED_SAMPLE_SQL = `
      SELECT "normalizedSku", min(sku), min(name), max(name),
             min(variant), max(variant), min(category), max(category)
      FROM "SidekickSkuEntry"
      WHERE shop = $1 AND category = ANY($2)
      GROUP BY "normalizedSku"
      ORDER BY "normalizedSku" DESC
      LIMIT 2501`;

    const LABEL_SPACE_SQL = `
      SELECT category, count(category) FROM "SidekickSkuEntry"
        WHERE shop = $1 AND category IS NOT NULL
        GROUP BY category
        ORDER BY count(category) DESC
        LIMIT 501`;

    /** The assertion, in one place, because it is the whole design of this
     *  suite: any index-driven path passes, a sequential scan of the
     *  multi-tenant table does not. "Index Scan" matches "Bitmap Index Scan"
     *  too, which is what the planner actually chooses for two of these three
     *  shapes — deliberately, because which of the two it picks is a costing
     *  decision that depends on the data, and neither of them reads the table. */
    function expectNoTableScan(plan: string): void {
      expect(plan).not.toContain('Seq Scan on "SidekickSkuEntry"');
      // "Index Scan" or "Index Only Scan" — the planner picks between them on
      // visibility-map coverage, which varies with vacuum timing in CI, and
      // the Only variant is strictly better (no heap reads at all). Pinning
      // the exact substring made this assertion fail on the GOOD plan.
      expect(plan).toMatch(/Index (Only )?Scan/);
    }

    // beforeAll, not beforeEach: 420,000 rows is not a per-test cost, and every
    // test here is a read. The one skewed case gets its own shop rather than
    // mutating the shared one.
    beforeAll(async () => {
      await deleteTestRows();
      await seed(shop, 0, SPREAD_CATEGORIES);
      await seed(dominantShop, 1_000_000, DOMINANT_CATEGORIES);
      for (let index = 0; index < FILLER_SHOP_COUNT; index += 1) {
        await seed(
          `${TEST_SHOP_PREFIX}plan-filler-${index}.myshopify.com`,
          10_000_000 + index * ROW_COUNT,
          SPREAD_CATEGORIES,
        );
      }
      // The planner decides from statistics, so an unanalyzed table would make
      // this suite measure the seed, not the schema.
      await control.$executeRawUnsafe('ANALYZE "SidekickSkuEntry"');
    }, 300_000);

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("holds the shop under test to a small fraction of the table", async () => {
      // The premise of every plan below, asserted rather than assumed. If a
      // future edit shrinks the seed back to two shops, this fails first and
      // says why the others stopped meaning anything.
      const [row] = await control.$queryRaw<
        Array<{ mine: bigint; total: bigint }>
      >`
        SELECT count(*) FILTER (WHERE shop = ${shop})::bigint AS mine,
               count(*)::bigint AS total
        FROM "SidekickSkuEntry"
      `;
      expect(Number(row.mine)).toBe(ROW_COUNT);
      expect(Number(row.mine) / Number(row.total)).toBeLessThan(0.05);
    }, 60_000);

    it("plans the scoped sample without scanning the table", async () => {
      const plan = await explain(SCOPED_SAMPLE_SQL, [
        shop,
        ["Family3", "Family7"],
      ]);

      expectNoTableScan(plan);
    }, 60_000);

    it("keeps the plan bounded when one category dominates the shop", async () => {
      // A scope that selects two thirds of one shop is where a planner would
      // give up on the category index. It picks a different index rather than
      // the table, which is the property that matters.
      const plan = await explain(SCOPED_SAMPLE_SQL, [
        dominantShop,
        ["Dominant"],
      ]);

      expectNoTableScan(plan);
    }, 60_000);

    it("plans the label-space read without scanning the table", async () => {
      const plan = await explain(LABEL_SPACE_SQL, [shop]);

      expectNoTableScan(plan);
    }, 60_000);

    it("still reaches for the category index when seqscans are penalized", async () => {
      // Cardinality-independent, and the one place an index NAME belongs: with
      // seqscans off the planner can only satisfy this predicate from an index
      // that covers (shop, category), so the assertion fails loudly if a
      // migration ever drops it — on a table of any size.
      const plan = await explain(
        SCOPED_SAMPLE_SQL,
        [shop, ["Family3", "Family7"]],
        true,
      );

      expect(plan).toContain("SidekickSkuEntry_shop_category_idx");
    }, 60_000);

    it("runs the read model's own two grouped reads against real PostgreSQL", async () => {
      // A mock cannot reject an invalid aggregate/orderBy combination, so the
      // real client has to execute the exact calls the read model makes.
      await prisma.sidekickReadState.upsert({
        where: { shop },
        update: {
          shopifyDataAt: new Date(),
          shopifySweptAt: new Date(),
          shopifyComplete: true,
        },
        create: {
          shop,
          shopifyDataAt: new Date(),
          shopifySweptAt: new Date(),
          shopifyComplete: true,
          squareConnected: false,
          squareComplete: false,
        },
      });

      const result = await getSidekickSkuRecommendation(shop, {
        productName: "Product 42",
        productType: "Family6",
        variantName: "Variant 2",
      });

      expect(result.status).toBe("ok");
      expect(result.sample_scope).toBe("category");
      // 12,000 rows over 24 categories: the scope selected one of them, and
      // the sample is the distinct SKUs inside it, not the whole shop.
      expect(result.catalog_rows_considered).toBe(ROW_COUNT / CATEGORY_COUNT);
      expect(result.sample_truncated).toBe(false);
    }, 60_000);
  },
);
