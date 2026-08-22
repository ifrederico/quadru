-- Sidekick tools have a one-second response budget. Keep a durable,
-- tenant-scoped read model so their request path never sweeps Shopify or
-- Square synchronously.
CREATE TABLE "SidekickSkuEntry" (
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "parentId" TEXT,
    "sku" TEXT NOT NULL,
    "normalizedSku" TEXT NOT NULL,
    "name" TEXT,
    "variant" TEXT,
    "category" TEXT,
    "status" TEXT,
    "inventory" DOUBLE PRECISION,
    "priceCents" INTEGER,
    "currency" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SidekickSkuEntry_pkey" PRIMARY KEY ("shop", "source", "sourceId")
);

CREATE TABLE "SidekickReadState" (
    "shop" TEXT NOT NULL,
    "shopifyDataAt" TIMESTAMP(3),
    "shopifyComplete" BOOLEAN NOT NULL DEFAULT false,
    "squareDataAt" TIMESTAMP(3),
    "squareConnected" BOOLEAN NOT NULL DEFAULT false,
    "squareComplete" BOOLEAN NOT NULL DEFAULT false,
    "catalogCounts" JSONB,
    "catalogCountsDataAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SidekickReadState_pkey" PRIMARY KEY ("shop")
);

CREATE INDEX "SidekickSkuEntry_shop_normalizedSku_idx" ON "SidekickSkuEntry"("shop", "normalizedSku");
CREATE INDEX "SidekickSkuEntry_shop_source_idx" ON "SidekickSkuEntry"("shop", "source");
CREATE INDEX "SidekickSkuEntry_shop_source_parentId_idx" ON "SidekickSkuEntry"("shop", "source", "parentId");
CREATE INDEX "SidekickSkuEntry_shop_category_idx" ON "SidekickSkuEntry"("shop", "category");
