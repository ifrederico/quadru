import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  createAutomaticProductLinks,
  recordProductLink,
  tombstoneDeletedObjects,
  type AutomaticProductLinkCandidate,
} from "../app/.server/catalog-links";
import {
  claimSyncJob,
  enqueueSyncJob,
  recordSyncJobProgress,
  runSyncJobOnce,
  SyncJobTerminalError,
  type LeasedSyncJob,
} from "../app/.server/sync-jobs";
import {
  completeQueueRow,
  type DurableQueueDelegate,
} from "../app/.server/durable-queue";
import { __refreshLeaseTestOnly } from "../app/.server/square/refresh";
import type { ItemRow } from "../app/.server/square/refresh";
import type { CatalogObject } from "../app/.server/square/catalog";

// Real-PostgreSQL transactional / concurrency suite (to-do.md P2-12.2). It
// EXTENDS — does not duplicate — the two wave-2 Postgres suites:
//
//   * refresh-lease.postgres.test.ts already proves the fenced refresh lease
//     (steal, fencing rejection, mid-item rollback);
//   * sidekick-read-model.postgres.test.ts already proves full-index replace vs
//     webhook-patch generation fencing under the shared advisory lock.
//
// The seams those two leave uncovered against a real database — and that the
// prisma-mock unit suites CANNOT cover, because a single-threaded in-memory
// $transaction mock has no row locks, no READ COMMITTED re-evaluation, no unique
// constraints and no rollback — are:
//
//   1. Link lifecycle (P1-4): the auto-link tombstone reclaim and its
//      unique-constraint race, and a genuine rollback when a nested write
//      violates a constraint mid-transaction.
//   2. Source deletion + tombstoning (P1-4.2 / P2-6.4): two overlapping
//      observers racing the ACTIVE-only guarded transition — the repeated
//      `status: "ACTIVE"` predicate is only load-bearing under real READ
//      COMMITTED, where a second updateMany re-reads the row after a lock wait.
//   3. Durable job leases (P2-8.1): the atomic claim CAS, a stale-lease steal by
//      a successor, and the fence that stops the superseded owner writing.
//   4. Conditional event-time updates (P2-6.1 / P2-6.4): two concurrent Square
//      writes at different source revisions must converge on the newer one
//      regardless of arrival order — a real row-lock + guarded-UPDATE property.
//
// Env-gated exactly like the wave-2 suites: a no-op unless
// CONCURRENCY_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway Postgres
// with the migrations applied. Run locally with:
//   CONCURRENCY_POSTGRES_TESTS=1 DATABASE_URL=...?options=-c%20timezone%3DUTC \
//     vitest run tests/transactional-concurrency.postgres.test.ts
//
// The session MUST be UTC for the same reason refresh-lease.postgres does: the
// lease columns are `timestamp without time zone` and the durable-queue claim
// compares them against a bound Date, which is only correct in a UTC session
// (how production is deployed). beforeAll fails fast with the fix otherwise.
const RUN_POSTGRES_TESTS = process.env.CONCURRENCY_POSTGRES_TESTS === "1";
const PREFIX = "p2-12-2-concurrency-test-";

const { writeItemRow } = __refreshLeaseTestOnly;

// A dedicated client for out-of-band setup and assertions: it stands in for
// "another process" whenever a test plants state this process never wrote, or
// drives a worker as a distinct owner.
const control = new PrismaClient();

async function deleteTestRows(): Promise<void> {
  await control.syncJobLinkResult.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.syncJob.deleteMany({ where: { shop: { startsWith: PREFIX } } });
  await control.variantLink.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.productLink.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.squareVariation.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
  await control.squareItem.deleteMany({
    where: { shop: { startsWith: PREFIX } },
  });
}

function candidate(
  shopifyProductId: string,
  squareItemId: string,
  variant: { shopifyVariantId: string; squareVariationId: string },
): AutomaticProductLinkCandidate {
  return { shopifyProductId, squareItemId, variants: [variant] };
}

function variationRow(
  squareItemId: string,
  squareVariationId: string,
  version: bigint,
): ItemRow["variations"][number] {
  return {
    squareVariationId,
    squareItemId,
    name: squareVariationId,
    sku: null,
    ordinal: 0,
    pricingType: "FIXED_PRICING",
    priceCents: 500,
    currency: "USD",
    measurementUnitId: null,
    unitName: null,
    measurementPrecision: null,
    sellable: true,
    stockable: true,
    version,
    sourceUpdatedAt: null,
    inventoryCounts: null,
    inventoryFetchedAt: new Date(),
    rawJson: { type: "ITEM_VARIATION", id: squareVariationId } as CatalogObject,
  };
}

function itemRow(
  shop: string,
  squareItemId: string,
  name: string,
  version: bigint,
): ItemRow {
  return {
    shop,
    squareItemId,
    name,
    description: null,
    itemType: null,
    status: "ACTIVE",
    categorySquareId: null,
    categoryName: null,
    imageUrl: null,
    presentAtAllLocations: true,
    locationIds: [],
    soldByText: "Each",
    priceMinCents: 500,
    priceMaxCents: 500,
    hasVariablePrice: false,
    currency: "USD",
    skuMin: null,
    variationCount: 1,
    version,
    sourceUpdatedAt: null,
    rawJson: { type: "ITEM", id: squareItemId } as CatalogObject,
    variations: [variationRow(squareItemId, `${squareItemId}-V1`, version)],
  };
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "Transactional & concurrency invariants (PostgreSQL)",
  () => {
    beforeAll(async () => {
      const [{ TimeZone }] = await control.$queryRawUnsafe<
        Array<{ TimeZone: string }>
      >("SHOW timezone");
      if (TimeZone !== "UTC") {
        throw new Error(
          `This suite requires a UTC Postgres session (got ${TimeZone}). ` +
            "Append '?options=-c%20timezone%3DUTC' to DATABASE_URL.",
        );
      }
    });

    beforeEach(deleteTestRows);

    afterAll(async () => {
      await deleteTestRows();
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    // -------------------------------------------------------------------
    // 1. Link lifecycle — rollback + auto-link reclaim + unique-race
    // -------------------------------------------------------------------

    it("rolls the whole recordProductLink transaction back when a nested VariantLink violates its unique slot", async () => {
      const shop = `${PREFIX}rollback.myshopify.com`;
      // The link we are about to re-record. Its deleteMany runs FIRST in the
      // batch transaction; if the create fails, that delete must be undone.
      const survivor = await control.productLink.create({
        data: {
          shop,
          shopifyProductId: "gid://shopify/Product/1",
          squareItemId: "SQ-ITEM-1",
          source: "CONFIRMED",
        },
      });
      // An UNRELATED link already owns the Square variation slot the new
      // record's nested VariantLink will demand — a full-table unique the
      // create cannot skip.
      const blocker = await control.productLink.create({
        data: {
          shop,
          shopifyProductId: "gid://shopify/Product/2",
          squareItemId: "SQ-ITEM-2",
          source: "CONFIRMED",
          variantLinks: {
            create: {
              shop,
              shopifyVariantId: "gid://shopify/ProductVariant/2",
              squareVariationId: "SHARED-VARIATION",
            },
          },
        },
      });

      await expect(
        recordProductLink(shop, "CONFIRMED", "gid://shopify/Product/1", "SQ-ITEM-1", [
          {
            shopifyVariantId: "gid://shopify/ProductVariant/1",
            squareVariationId: "SHARED-VARIATION",
          },
        ]),
      ).rejects.toThrow();

      // The deleteMany that leads the batch was rolled back with the failed
      // create: the original link is untouched, not gone.
      const still = await control.productLink.findUnique({
        where: { id: survivor.id },
      });
      expect(still).not.toBeNull();
      expect(still!.squareItemId).toBe("SQ-ITEM-1");
      // The blocker's grain is the only holder of the shared slot.
      const grains = await control.variantLink.findMany({
        where: { shop, squareVariationId: "SHARED-VARIATION" },
      });
      expect(grains.map((g) => g.productLinkId)).toEqual([blocker.id]);
    });

    it("reclaims an involuntary tombstone occupying an admitted auto-link slot, but never a DISCONNECTED one", async () => {
      const shop = `${PREFIX}reclaim.myshopify.com`;
      // TARGET_DELETED tombstone squatting the squareItemId slot the candidate
      // needs — a full-table unique with no status predicate, so it really does
      // own the slot even though the comparison (ACTIVE-only) re-suggests it.
      const tombstone = await control.productLink.create({
        data: {
          shop,
          shopifyProductId: "gid://shopify/Product/OLD",
          squareItemId: "SQ-RECLAIM",
          source: "AUTO",
          status: "TARGET_DELETED",
          statusReason: "square item deleted",
          targetDeletedAt: new Date(),
        },
      });
      // A DISCONNECTED merchant decision on a different slot: must be respected,
      // its candidate dropped, its row left intact.
      const severed = await control.productLink.create({
        data: {
          shop,
          shopifyProductId: "gid://shopify/Product/SEVERED",
          squareItemId: "SQ-SEVERED",
          source: "CONFIRMED",
          status: "DISCONNECTED",
          statusReason: "Unlinked by merchant",
        },
      });

      const created = await createAutomaticProductLinks(shop, [
        candidate("gid://shopify/Product/NEW", "SQ-RECLAIM", {
          shopifyVariantId: "gid://shopify/ProductVariant/NEW",
          squareVariationId: "SQVAR-RECLAIM",
        }),
        candidate("gid://shopify/Product/SEVERED", "SQ-SEVERED", {
          shopifyVariantId: "gid://shopify/ProductVariant/SEVERED",
          squareVariationId: "SQVAR-SEVERED",
        }),
      ]);

      expect(created).toBe(1);
      // The tombstone was dropped and replaced with a fresh ACTIVE link.
      expect(
        await control.productLink.findUnique({ where: { id: tombstone.id } }),
      ).toBeNull();
      const active = await control.productLink.findFirst({
        where: { shop, squareItemId: "SQ-RECLAIM" },
      });
      expect(active?.status).toBe("ACTIVE");
      expect(active?.shopifyProductId).toBe("gid://shopify/Product/NEW");
      // The DISCONNECTED row survives untouched, and no link was made for it.
      const severedStill = await control.productLink.findUnique({
        where: { id: severed.id },
      });
      expect(severedStill?.status).toBe("DISCONNECTED");
    });

    it("two concurrent auto-link passes for the same candidate produce exactly one ACTIVE link, no P2002", async () => {
      const shop = `${PREFIX}auto-race.myshopify.com`;
      const cand = candidate("gid://shopify/Product/RACE", "SQ-RACE", {
        shopifyVariantId: "gid://shopify/ProductVariant/RACE",
        squareVariationId: "SQVAR-RACE",
      });

      const [a, b] = await Promise.all([
        createAutomaticProductLinks(shop, [cand]),
        createAutomaticProductLinks(shop, [cand]),
      ]);

      // skipDuplicates makes the loser a clean no-op rather than a crash.
      expect(a + b).toBe(1);
      const links = await control.productLink.findMany({
        where: { shop, squareItemId: "SQ-RACE" },
      });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe("ACTIVE");
      const grains = await control.variantLink.findMany({ where: { shop } });
      expect(grains).toHaveLength(1);
    });

    // -------------------------------------------------------------------
    // 2. Source deletion + tombstoning — the ACTIVE-only guard under a race
    // -------------------------------------------------------------------

    it("two overlapping deletion observers tombstone a link exactly once (the repeated ACTIVE guard holds under READ COMMITTED)", async () => {
      const shop = `${PREFIX}tombstone-race.myshopify.com`;
      // The clobber this guards against is a scheduling race: both observers
      // read the row while it is ACTIVE, THEN one commits its transition, THEN
      // the other writes. Whether that exact window opens depends on how the two
      // interactive transactions interleave, so a single Promise.all can miss
      // it. Iterate a batch of independent links so a build that DROPPED the
      // updateMany's `status: "ACTIVE"` predicate is reliably caught: across
      // this many concurrent races at least one hits the read-then-write window
      // and double-tombstones, tripping the invariant below. Each iteration is
      // its own link/ids, so they never contend with each other.
      const ITERATIONS = 40;
      for (let i = 0; i < ITERATIONS; i += 1) {
        const shopifyProductId = `gid://shopify/Product/RACE-${i}`;
        const squareItemId = `SQ-TOMB-${i}`;
        // CONFIRMED ⇒ Shopify is SOURCE, Square is TARGET. One observer sees the
        // Shopify side gone (SOURCE_DELETED), the other the Square side gone
        // (TARGET_DELETED). Distinct reasons make a clobber detectable.
        const link = await control.productLink.create({
          data: {
            shop,
            shopifyProductId,
            squareItemId,
            source: "CONFIRMED",
            variantLinks: {
              create: {
                shop,
                shopifyVariantId: `gid://shopify/ProductVariant/RACE-${i}`,
                squareVariationId: `SQVAR-TOMB-${i}`,
              },
            },
          },
        });

        const [shopifyObs, squareObs] = await Promise.all([
          tombstoneDeletedObjects({
            shop,
            platform: "SHOPIFY",
            objectIds: [shopifyProductId],
            reason: "shopify product-delete webhook",
          }),
          tombstoneDeletedObjects({
            shop,
            platform: "SQUARE",
            objectIds: [squareItemId],
            reason: "square full-sweep vanished",
          }),
        ]);

        // Exactly one observer moved the link out of ACTIVE; the other matched
        // zero rows. Without the repeated `status: "ACTIVE"` predicate the
        // second updateMany re-reads the (now non-ACTIVE) row after its lock
        // wait and clobbers the first observer's status/reason — total 2.
        expect(
          shopifyObs.productLinksTombstoned + squareObs.productLinksTombstoned,
        ).toBe(1);
        expect(
          shopifyObs.variantLinksTombstoned + squareObs.variantLinksTombstoned,
        ).toBe(1);

        const finalLink = await control.productLink.findUniqueOrThrow({
          where: { id: link.id },
        });
        expect(finalLink.status).not.toBe("ACTIVE");
        // The surviving status/reason is internally consistent — the winner's,
        // never a mix of one observer's status and the other's reason.
        if (finalLink.status === "SOURCE_DELETED") {
          expect(finalLink.statusReason).toBe("shopify product-delete webhook");
          expect(finalLink.sourceDeletedAt).not.toBeNull();
        } else {
          expect(finalLink.status).toBe("TARGET_DELETED");
          expect(finalLink.statusReason).toBe("square full-sweep vanished");
          expect(finalLink.targetDeletedAt).not.toBeNull();
        }

        const grain = await control.variantLink.findFirstOrThrow({
          where: { shop, productLinkId: link.id },
        });
        expect(grain.status).toBe(finalLink.status);

        // Idempotent replay: re-running either observer is a pure no-op.
        const replay = await tombstoneDeletedObjects({
          shop,
          platform: "SQUARE",
          objectIds: [squareItemId],
          reason: "later replay",
        });
        expect(replay.productLinksTombstoned).toBe(0);
        const unchanged = await control.productLink.findUniqueOrThrow({
          where: { id: link.id },
        });
        expect(unchanged.statusReason).toBe(finalLink.statusReason);
      }
    });

    // -------------------------------------------------------------------
    // 3. Durable job leases (P2-8.1) — claim CAS, stale steal, fencing
    // -------------------------------------------------------------------

    it("two workers race the atomic claim of one PENDING job: exactly one wins", async () => {
      const shop = `${PREFIX}claim.myshopify.com`;
      await enqueueSyncJob(
        {
          type: "RECONCILE_INVENTORY",
          shop,
          idempotencyKey: "claim-race",
        },
        control,
      );

      const [a, b] = await Promise.all([
        claimSyncJob({ db: control, ownerId: "worker-a" }),
        claimSyncJob({ db: control, ownerId: "worker-b" }),
      ]);

      const winners = [a, b].filter(
        (job): job is LeasedSyncJob => job !== null,
      );
      expect(winners).toHaveLength(1);
      const row = await control.syncJob.findFirstOrThrow({ where: { shop } });
      expect(row.status).toBe("PROCESSING");
      expect(row.leaseOwner).toBe(winners[0].leaseOwner);
      expect(row.leaseToken).toBe(winners[0].leaseToken);
      expect(row.attempts).toBe(1);
    });

    it("a successor steals an expired lease and fences the stalled original owner out of every write", async () => {
      const shop = `${PREFIX}steal.myshopify.com`;
      await enqueueSyncJob(
        { type: "RECONCILE_INVENTORY", shop, idempotencyKey: "steal" },
        control,
      );

      const t0 = new Date("2026-07-24T00:00:00.000Z");
      const original = await claimSyncJob({
        db: control,
        ownerId: "worker-original",
        now: () => t0,
        leaseMs: 30_000,
      });
      expect(original).not.toBeNull();

      // 40s later the lease has expired; a successor legitimately steals it.
      const t1 = new Date(t0.getTime() + 40_000);
      const successor = await claimSyncJob({
        db: control,
        ownerId: "worker-successor",
        now: () => t1,
        leaseMs: 30_000,
      });
      expect(successor).not.toBeNull();
      expect(successor!.leaseToken).not.toBe(original!.leaseToken);
      expect(successor!.attempts).toBe(2);

      // The stalled original — merely slow, not dead — must not be able to write
      // anything for the row it no longer owns. Every fenced write matches zero
      // rows and reports the loss.
      expect(
        await recordSyncJobProgress(
          original!,
          { done: 99, message: "stale progress" },
          { db: control },
        ),
      ).toBe(false);
      expect(await completeQueueRow(jobDelegate(), original!)).toBe(false);

      // The row still belongs to the successor, its progress untouched.
      const row = await control.syncJob.findFirstOrThrow({ where: { shop } });
      expect(row.leaseOwner).toBe("worker-successor");
      expect(row.leaseToken).toBe(successor!.leaseToken);
      expect(row.status).toBe("PROCESSING");
      expect(row.progressDone).toBe(0);
      expect(row.progressMessage).toBeNull();

      // And the successor CAN complete it.
      expect(await completeQueueRow(jobDelegate(), successor!)).toBe(true);
    });

    it("a retryable handler failure backs the job off; a terminal one dead-letters it", async () => {
      const retryShop = `${PREFIX}retry.myshopify.com`;
      const deadShop = `${PREFIX}dead.myshopify.com`;
      await enqueueSyncJob(
        { type: "RECONCILE_INVENTORY", shop: retryShop, idempotencyKey: "retry" },
        control,
      );
      await enqueueSyncJob(
        { type: "RECONCILE_INVENTORY", shop: deadShop, idempotencyKey: "dead" },
        control,
      );

      const base = {
        db: control,
        assertContext: async () => {},
        backoffBaseMs: 1_000,
        random: () => 0.5,
      };

      const retry = await runSyncJobOnce({
        ...base,
        resolveHandler: () => async () => {
          throw new Error("transient provider error");
        },
      });
      expect(retry.status).toBe("RETRYABLE");
      const retryRow = await control.syncJob.findFirstOrThrow({
        where: { shop: retryShop },
      });
      expect(retryRow.status).toBe("RETRYABLE");
      expect(retryRow.attempts).toBe(1);
      expect(retryRow.leaseToken).toBeNull();
      expect(retryRow.lastError).toContain("transient provider error");
      expect(retryRow.nextAttemptAt).not.toBeNull();
      expect(retryRow.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

      const dead = await runSyncJobOnce({
        ...base,
        resolveHandler: () => async () => {
          throw new SyncJobTerminalError("unregistered/consent drift");
        },
      });
      expect(dead.status).toBe("DEAD_LETTER");
      const deadRow = await control.syncJob.findFirstOrThrow({
        where: { shop: deadShop },
      });
      expect(deadRow.status).toBe("DEAD_LETTER");
      expect(deadRow.nextAttemptAt).toBeNull();
      expect(deadRow.finishedAt).not.toBeNull();
    });

    // -------------------------------------------------------------------
    // 4. Conditional event-time updates (P2-6.1 / P2-6.4) under a real race
    // -------------------------------------------------------------------

    it("two concurrent Square writes at different revisions converge on the newer one regardless of order", async () => {
      const shop = `${PREFIX}revision.myshopify.com`;
      const squareItemId = "SQ-REV";

      // A prior generation (version 2) is already cached — the honest shape of
      // the race, where an item exists and two later snapshots contend for it.
      await writeItemRow(shop, itemRow(shop, squareItemId, "GEN 2", 2n), "gen2");

      // A newer (version 5) and a still-newer-than-stored-but-older (version 3)
      // snapshot hit the write phase concurrently. Each write's source-revision
      // predicate lives in its own UPDATE WHERE, so whichever transaction the row
      // lock serializes first, only version 5's columns may stand: if v3 lands
      // first (2→3) v5 still supersedes it; if v5 lands first (2→5) v3 is refused
      // as stale. The newer generation wins regardless of arrival order.
      await Promise.all([
        writeItemRow(shop, itemRow(shop, squareItemId, "NEW NAME", 5n), "new"),
        writeItemRow(shop, itemRow(shop, squareItemId, "MID", 3n), "mid"),
      ]);

      const item = await control.squareItem.findUniqueOrThrow({
        where: { shop_squareItemId: { shop, squareItemId } },
      });
      expect(item.name).toBe("NEW NAME");
      expect(item.version).toBe(5n);
      expect(item.syncStamp).toBe("new");

      // A late older replay is still refused against the stored newer row.
      await writeItemRow(shop, itemRow(shop, squareItemId, "STALE", 1n), "stale");
      const after = await control.squareItem.findUniqueOrThrow({
        where: { shop_squareItemId: { shop, squareItemId } },
      });
      expect(after.name).toBe("NEW NAME");
      expect(after.version).toBe(5n);
    });
  },
);

// completeQueueRow needs the queue-shaped delegate; adapt the control client's
// syncJob delegate exactly as sync-jobs.ts does internally (one cast).
function jobDelegate(): DurableQueueDelegate<LeasedSyncJob> {
  return control.syncJob as unknown as DurableQueueDelegate<LeasedSyncJob>;
}
