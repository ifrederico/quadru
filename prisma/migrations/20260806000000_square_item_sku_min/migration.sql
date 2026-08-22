-- Denormalized minimum normalized SKU across an item's variations, for the
-- Item Library's SKU sort (to-do.md P2-10). Nullable, same treatment as
-- locationsLabel: the refresh engine (buildItemRow in
-- app/.server/square/refresh.ts) recomputes it on every write.

-- AlterTable
ALTER TABLE "SquareItem" ADD COLUMN     "skuMin" TEXT;

-- Backfill from each item's current variations, approximating normalizeSku
-- (app/.server/catalog-compare.ts): trim, uppercase, blank becomes NULL.
-- BTRIM with the ASCII whitespace set matches JS .trim() for every SKU seen
-- in practice (JS also strips the exotic Unicode spaces; UPPER follows the
-- database locale where JS toUpperCase does not). MIN() runs under the
-- database collation, the same ordering the skuMin ORDER BY uses and the
-- ordering buildItemRow selects with (localeCompare). Any residue from the
-- locale edge cases is rewritten by the item's next refresh write, which
-- recomputes skuMin from normalizeSku exactly.
UPDATE "SquareItem" i SET "skuMin" = sub.min_sku
FROM (
  SELECT v."itemId" AS item_id,
         MIN(NULLIF(UPPER(BTRIM(v."sku", E' \t\n\r\f\v')), '')) AS min_sku
  FROM "SquareVariation" v
  GROUP BY v."itemId"
) sub
WHERE sub.item_id = i.id;

-- migration-safety: index-lock-reviewed SquareItem holds small per-tenant catalogs; the ACCESS EXCLUSIVE lock for this build is a non-event, same standing as the other Item Library keyset composites (20260726120000_keyset_pagination_indexes, 20260802002810_square_item_source_updated_index).
-- CreateIndex
CREATE INDEX "SquareItem_shop_skuMin_id_idx" ON "SquareItem"("shop", "skuMin", "id");
