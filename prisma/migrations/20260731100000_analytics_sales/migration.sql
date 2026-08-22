-- Analytics v1: local sales fact rows + the type↔category bridge that reads
-- them. The Analytics page charts sales over time (both providers) and later
-- breaks them down by reporting group; every read hits these tables, never a
-- provider API. Money is SIGNED integer cents so refunds are negative rows and
-- any window total is a plain SUM. `day` is the calendar date in the shop's
-- reporting timezone, precomputed at write time as YYYY-MM-DD — a string so
-- lexicographic order is chronological (the CatalogCountsDay convention) and
-- range reads are index-friendly with no session-timezone dependence.
--
-- Everything here is additive: three new tables and one enum value. The
-- previous release neither reads nor writes any of it.

-- One row per order line event (sale or return) from either provider.
CREATE TABLE "AnalyticsSalesLine" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "happenedAt" TIMESTAMP(3) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "grossCents" INTEGER NOT NULL,
    "discountCents" INTEGER NOT NULL,
    "netCents" INTEGER NOT NULL,
    "taxCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "productKey" TEXT,
    "name" TEXT,
    "shopifyProductType" TEXT,
    "squareCategoryId" TEXT,
    "categoryName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsSalesLine_pkey" PRIMARY KEY ("id")
);

-- (shop, source, orderId, lineId) is the provider-derived event identity:
-- re-ingesting a window upserts instead of double-counting.
CREATE UNIQUE INDEX "AnalyticsSalesLine_shop_source_orderId_lineId_key"
    ON "AnalyticsSalesLine"("shop", "source", "orderId", "lineId");
CREATE INDEX "AnalyticsSalesLine_shop_day_idx"
    ON "AnalyticsSalesLine"("shop", "day");
CREATE INDEX "AnalyticsSalesLine_shop_source_day_idx"
    ON "AnalyticsSalesLine"("shop", "source", "day");
CREATE INDEX "AnalyticsSalesLine_shop_squareCategoryId_day_idx"
    ON "AnalyticsSalesLine"("shop", "squareCategoryId", "day");
CREATE INDEX "AnalyticsSalesLine_shop_shopifyProductType_day_idx"
    ON "AnalyticsSalesLine"("shop", "shopifyProductType", "day");

-- The merchant-drawn bridge: a Shopify product Type points at ONE Square
-- category (PK-enforced); many Types may share a category, which is how types
-- merge into one reporting group. Links live outside the fact rows so
-- relinking never rewrites history.
CREATE TABLE "AnalyticsCategoryLink" (
    "shop" TEXT NOT NULL,
    "shopifyProductType" TEXT NOT NULL,
    "squareCategoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AnalyticsCategoryLink_pkey" PRIMARY KEY ("shop", "shopifyProductType")
);

CREATE INDEX "AnalyticsCategoryLink_shop_squareCategoryId_idx"
    ON "AnalyticsCategoryLink"("shop", "squareCategoryId");

-- Per-(shop, source) ingest bookkeeping: watermark of what is fully ingested,
-- plus where the capped initial backfill started, so the UI can say where
-- history begins instead of presenting a short window as all-time truth.
CREATE TABLE "AnalyticsSourceState" (
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "watermark" TIMESTAMP(3),
    "backfilledAt" TIMESTAMP(3),
    "historyStartDay" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AnalyticsSourceState_pkey" PRIMARY KEY ("shop", "source")
);

-- The durable job the worker dispatches on to fill these tables. Read-only
-- against both providers, local-write only, so not consent gated.
ALTER TYPE "SyncJobType" ADD VALUE 'ANALYTICS_INGEST';
