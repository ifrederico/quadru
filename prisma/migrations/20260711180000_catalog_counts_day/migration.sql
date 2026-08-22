-- Replace the two-state CatalogSnapshot with per-day count history so the
-- metrics bar can compare against Today / Last 7 days / Last 30 days
-- baselines. Pre-launch: no data worth carrying over.
DROP TABLE "CatalogSnapshot";

CREATE TABLE "CatalogCountsDay" (
    "shop" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "counts" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogCountsDay_pkey" PRIMARY KEY ("shop","day")
);
