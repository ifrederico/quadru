-- Durable last-known Shopify variant sweep per shop (to-do.md P2-8.3).
--
-- The Catalog/Home comparison needs a whole-store variant sweep. It used to be
-- crawled from Shopify INSIDE a cold page request (up to SWEEP_MAX_PAGES paged
-- Admin API calls) whenever the in-memory sweep cache was empty — e.g. right
-- after a deploy — blocking the request and spending the interactive process's
-- Admin API budget that webhook ingestion and inventory sync depend on.
--
-- This table persists the last successful sweep so a cold request serves it
-- immediately (with explicit stale/syncing metadata) while a durable
-- CATALOG_REBUILD "SyncJob" refreshes it on the worker. It is LOSSLESS (every
-- variant, SKU-less ones included) — unlike the Sidekick SKU index — because the
-- comparison's product counts depend on SKU-less variants being present.

-- CreateTable
CREATE TABLE "ShopifyCatalogSnapshot" (
    "shop" TEXT NOT NULL,
    "variants" JSONB NOT NULL,
    "shopCurrency" TEXT,
    "partial" BOOLEAN NOT NULL DEFAULT false,
    "snapshotAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopifyCatalogSnapshot_pkey" PRIMARY KEY ("shop")
);
