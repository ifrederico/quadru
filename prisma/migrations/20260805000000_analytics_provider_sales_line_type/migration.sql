-- Record each provider sales component. Existing rows contain product lines.
ALTER TABLE "AnalyticsSalesLine"
ADD COLUMN "lineType" TEXT NOT NULL DEFAULT 'PRODUCT',
ADD COLUMN "ledgerVersion" INTEGER NOT NULL DEFAULT 1;

-- The current collector uses version 2. Old collectors use the default value.
ALTER TABLE "AnalyticsSourceState"
ADD COLUMN "ledgerVersion" INTEGER NOT NULL DEFAULT 1;

-- Reset the source marker when an old release writes a version 1 fact row.
-- This also makes a later rollback safe. The next current release recrawls.
CREATE FUNCTION "markAnalyticsLedgerForRecrawl"()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."ledgerVersion" < 2 THEN
    UPDATE "AnalyticsSourceState"
    SET "ledgerVersion" = 1
    WHERE "shop" = NEW."shop"
      AND "source" = NEW."source"
      AND "ledgerVersion" <> 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AnalyticsSalesLine_mark_recrawl"
AFTER INSERT OR UPDATE OF "ledgerVersion" ON "AnalyticsSalesLine"
FOR EACH ROW
WHEN (NEW."ledgerVersion" < 2)
EXECUTE FUNCTION "markAnalyticsLedgerForRecrawl"();
