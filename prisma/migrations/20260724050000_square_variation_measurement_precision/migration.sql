-- Cache Square's measurement-unit precision (to-do.md P1-5.1) so the baseline
-- preview and reconcile can reject UNSUPPORTED_FRACTIONAL_INVENTORY variations
-- whose unit permits fractions even when the current count is integral —
-- Shopify's integer stock cannot represent them. null means no unit, or the
-- precision has not been recomputed yet; the next Square refresh backfills it.

-- AlterTable
ALTER TABLE "SquareVariation" ADD COLUMN     "measurementPrecision" INTEGER;
