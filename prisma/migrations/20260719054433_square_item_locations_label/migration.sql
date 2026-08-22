-- AlterTable
ALTER TABLE "SquareItem" ADD COLUMN     "locationsLabel" TEXT;

-- Backfill from current rows so location sorting works before the next
-- refresh recomputes labels.
UPDATE "SquareItem" i SET "locationsLabel" =
  CASE
    WHEN i."presentAtAllLocations" THEN 'All locations'
    WHEN cardinality(i."locationIds") = 0 THEN NULL
    ELSE (
      SELECT l.name FROM "SquareLocation" l
      WHERE l.shop = i.shop AND l."squareLocationId" = i."locationIds"[1]
    )
  END;
