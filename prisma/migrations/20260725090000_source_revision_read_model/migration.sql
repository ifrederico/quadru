-- Source revision / generation on the mutable Square read-model rows
-- (to-do.md P2-6.1). These rows are cached copies of objects Square owns, and
-- several writers race for them: the full refresh fetches a snapshot that takes
-- minutes before its write phase begins, refreshSingleItem takes no refresh
-- lock at all, catalog-mutations writes back what Square returned, and the
-- durable webhook inbox can replay a delivery long after it was accepted. The
-- order writes ARRIVE at the database therefore says nothing about which one
-- carries the newer truth, and until now the last arrival simply won.
--
-- Each row now stores the revision of the SOURCE record it was built from, and
-- every writer applies its write only when stored <= incoming, evaluated
-- atomically in the UPDATE's own WHERE clause:
--   * version         — Square's monotonic CatalogObject.version (authoritative)
--   * sourceUpdatedAt — Square's CatalogObject.updated_at (fallback when a
--                       payload carries no version)
-- Both are nullable, and a null on either side means "no ordering information",
-- which applies the write — the pre-migration behaviour, so existing rows keep
-- accepting updates until the next refresh stamps them.
--
-- SquareItem.version already existed (it was stored but never compared);
-- only its updated_at counterpart is added here.
--
-- SquareVariation additionally gets inventoryCalculatedAt, a
-- { locationId: ISO-8601 } map of Square's InventoryCount.calculated_at per
-- location. Inventory is not covered by the catalog version — a count change
-- never bumps CatalogObject.version — and the inventory map is merged per
-- location, so the watermark has to be per location too: a redelivered count
-- for one location must be dropped without discarding the sibling locations
-- that arrived in the same payload.
--
-- SquareLocation is deliberately untouched: Square's Location object exposes
-- neither a version nor an updated_at, so there is nothing to compare against.

-- AlterTable
ALTER TABLE "SquareItem" ADD COLUMN     "sourceUpdatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SquareVariation" ADD COLUMN     "version" BIGINT,
ADD COLUMN     "sourceUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "inventoryCalculatedAt" JSONB;

-- AlterTable
ALTER TABLE "SquareCategory" ADD COLUMN     "version" BIGINT,
ADD COLUMN     "sourceUpdatedAt" TIMESTAMP(3);
