-- Item Library query indexes (to-do.md P2-10.2). Justified by a synthetic
-- EXPLAIN (ANALYZE, BUFFERS) harness (small/medium/large item + variation
-- counts); every index below showed a measured plan improvement. Production-
-- cardinality validation (P2-10.1) is still owed by the repo owner.

-- pg_trgm backs the leading-wildcard SKU search below. Prisma does not manage
-- extensions without the postgresqlExtensions preview, so it is created here by
-- hand and MUST precede the GIN index that depends on gin_trgm_ops.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Sort tie-breaker composites: turn the per-tenant "ORDER BY <col>, name LIMIT"
-- list page from a full seqscan + top-N sort into an index range scan
-- (measured ~2.7k -> ~55 shared buffers at 50k items). These also serve any
-- filter combined with the price sort.
-- CreateIndex
CREATE INDEX "SquareItem_shop_priceMinCents_name_idx" ON "SquareItem"("shop", "priceMinCents", "name");

-- CreateIndex
CREATE INDEX "SquareItem_shop_categoryName_name_idx" ON "SquareItem"("shop", "categoryName", "name");

-- CreateIndex
CREATE INDEX "SquareItem_shop_locationsLabel_name_idx" ON "SquareItem"("shop", "locationsLabel", "name");

-- CreateIndex
CREATE INDEX "SquareItem_shop_createdAt_name_idx" ON "SquareItem"("shop", "createdAt", "name");

-- Trigram GIN over variation SKUs: the catalog `q` search matches
-- `variations.some(sku contains q)` with ILIKE '%q%', which the [shop, sku]
-- btree cannot serve. Replaces a full SquareVariation seqscan (measured ~4.8k
-- shared buffers, term-independent) with a ~13-710 buffer bitmap scan.
-- CreateIndex
CREATE INDEX "SquareVariation_sku_trgm_idx" ON "SquareVariation" USING GIN ("sku" gin_trgm_ops);
