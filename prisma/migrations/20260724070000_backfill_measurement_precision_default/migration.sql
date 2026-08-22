-- Fail closed for measurement precision that was never actually read from
-- Square (to-do.md P1-5.1).
--
-- 20260724050000 added SquareVariation.measurementPrecision as a nullable
-- column with no backfill, so every row cached before that migration carries
-- NULL. The fractional guard reads NULL as "no measurement unit" — that is,
-- integer-safe — because a variation with no unit is the dominant case. For a
-- row that DOES name a measurement unit, though, NULL means "precision not yet
-- cached", and treating that as integer-safe lets a weighted variation be
-- baselined and written to Shopify's integer stock before the next Square
-- refresh ever recomputes it.
--
-- Square documents CatalogMeasurementUnit.precision as defaulting to 3 when
-- omitted, so an unread precision on a unit-bearing variation takes 3: the
-- variation classifies as UNSUPPORTED_FRACTIONAL_INVENTORY until a refresh
-- replaces it with the unit's real precision. A unit whose true precision is 0
-- is therefore conservatively excluded from sync for one refresh cycle, which
-- is the safe direction to be wrong in.
--
-- Rows with no measurementUnitId keep NULL: they have no unit, cannot hold a
-- fractional count, and must stay syncable.

UPDATE "SquareVariation"
SET "measurementPrecision" = 3
WHERE "measurementUnitId" IS NOT NULL
  AND "measurementPrecision" IS NULL;
