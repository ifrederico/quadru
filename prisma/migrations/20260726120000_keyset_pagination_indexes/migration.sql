-- Keyset (cursor) pagination indexes (to-do.md P2-10.3). Replaces the P2-10.2
-- [shop, <col>, name] sort composites with [shop, <col>, id]: keyset pagination
-- orders by (sortValue, id) — id being the unique final tie-breaker a stable
-- cursor requires — so an index whose trailing column is `id` returns each page
-- already ordered, keeping the list an index range scan rather than a seqscan +
-- top-N sort. The default sort's [shop, name] index is likewise extended to
-- [shop, name, id]. Every index here targets small per-tenant row counts, so
-- the non-concurrent DROP/CREATE below is fine.

-- DropIndex
DROP INDEX "SquareItem_shop_name_idx";

-- DropIndex
DROP INDEX "SquareItem_shop_priceMinCents_name_idx";

-- DropIndex
DROP INDEX "SquareItem_shop_categoryName_name_idx";

-- DropIndex
DROP INDEX "SquareItem_shop_locationsLabel_name_idx";

-- DropIndex
DROP INDEX "SquareItem_shop_createdAt_name_idx";

-- CreateIndex
CREATE INDEX "SquareItem_shop_name_id_idx" ON "SquareItem"("shop", "name", "id");

-- CreateIndex
CREATE INDEX "SquareItem_shop_priceMinCents_id_idx" ON "SquareItem"("shop", "priceMinCents", "id");

-- CreateIndex
CREATE INDEX "SquareItem_shop_categoryName_id_idx" ON "SquareItem"("shop", "categoryName", "id");

-- CreateIndex
CREATE INDEX "SquareItem_shop_locationsLabel_id_idx" ON "SquareItem"("shop", "locationsLabel", "id");

-- CreateIndex
CREATE INDEX "SquareItem_shop_createdAt_id_idx" ON "SquareItem"("shop", "createdAt", "id");
