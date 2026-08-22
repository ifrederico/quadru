-- Serialize Sidekick full replacements against incremental webhook patches
-- (to-do.md P2-6.2).
--
-- Every writer of the Shopify half already shares one per-shop/per-source
-- transactional advisory lock, so the state comparison, the delete/replace and
-- the state update are atomic against each other. What the lock could NOT fix
-- is the rule applied once it is held: both writers were fenced on the single
-- shop-wide "SidekickReadState.shopifyDataAt", which made them destroy one
-- another. A webhook that bumped shopifyDataAt caused the full sweep that was
-- already running to be dropped WHOLESALE when it committed (on a busy shop,
-- indefinitely — the index then never became complete again), and, in the
-- other order, a sweep suppressed a per-product webhook for a DIFFERENT
-- product it never covered.
--
-- The fence is now split by what each writer actually owns:
--   * SidekickProductRevision — one row per product, holding the source
--     revision (Shopify updated_at; processing time for products/delete, which
--     carries no timestamp) the read model reflects for that product. An
--     incremental patch applies only when it is at or after the stored
--     revision, and a full sweep carries forward — instead of overwriting —
--     every product whose revision is newer than the sweep's snapshot.
--   * SidekickReadState.shopifySweptAt — the snapshot time of the newest full
--     replacement published. Only a newer sweep fences a sweep, and the next
--     background sweep is scheduled from it, so patch traffic can no longer
--     keep the shop looking "fresh" while never re-sweeping.
--   * SidekickReadState.shopifyIncompleteAt — the newest event known to have
--     changed the catalog that could not be applied (an unmappable webhook
--     payload). A sweep whose snapshot predates it publishes its rows but must
--     not declare the index complete; that is what the old whole-sweep drop
--     was really protecting, and it is preserved here without discarding rows.
--
-- Backfill: shopifySweptAt is seeded from shopifyDataAt for existing rows.
-- Before this migration only full sweeps and unmappable-payload marks wrote
-- that column, so it is the best available lower bound for "last swept", and a
-- too-old value only costs one extra sweep.

-- CreateTable
CREATE TABLE "SidekickProductRevision" (
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    "dataAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SidekickProductRevision_pkey" PRIMARY KEY ("shop", "source", "parentId")
);

-- CreateIndex
CREATE INDEX "SidekickProductRevision_shop_source_dataAt_idx" ON "SidekickProductRevision"("shop", "source", "dataAt");

-- AlterTable
ALTER TABLE "SidekickReadState" ADD COLUMN     "shopifySweptAt" TIMESTAMP(3),
ADD COLUMN     "shopifyIncompleteAt" TIMESTAMP(3);

-- Backfill
UPDATE "SidekickReadState" SET "shopifySweptAt" = "shopifyDataAt" WHERE "shopifyDataAt" IS NOT NULL;
