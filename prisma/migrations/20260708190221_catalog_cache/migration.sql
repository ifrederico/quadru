-- CreateTable
CREATE TABLE "SquareItem" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "squareItemId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "itemType" TEXT,
    "status" TEXT NOT NULL,
    "categorySquareId" TEXT,
    "categoryName" TEXT,
    "imageUrl" TEXT,
    "presentAtAllLocations" BOOLEAN NOT NULL DEFAULT false,
    "locationIds" TEXT[],
    "soldByText" TEXT,
    "priceMinCents" INTEGER,
    "priceMaxCents" INTEGER,
    "hasVariablePrice" BOOLEAN NOT NULL DEFAULT false,
    "currency" TEXT,
    "variationCount" INTEGER NOT NULL DEFAULT 0,
    "version" BIGINT,
    "rawJson" JSONB NOT NULL,
    "refreshError" TEXT,
    "lastRefreshedAt" TIMESTAMP(3) NOT NULL,
    "syncStamp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SquareItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SquareVariation" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "squareVariationId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "squareItemId" TEXT NOT NULL,
    "name" TEXT,
    "sku" TEXT,
    "ordinal" INTEGER NOT NULL DEFAULT 0,
    "pricingType" TEXT,
    "priceCents" INTEGER,
    "currency" TEXT,
    "measurementUnitId" TEXT,
    "unitName" TEXT,
    "sellable" BOOLEAN NOT NULL DEFAULT true,
    "stockable" BOOLEAN NOT NULL DEFAULT true,
    "inventory" JSONB,
    "inventoryTotal" DOUBLE PRECISION,
    "rawJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SquareVariation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SquareCategory" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "squareCategoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "rawJson" JSONB NOT NULL,
    "syncStamp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SquareCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SquareLocation" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "squareLocationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "rawJson" JSONB NOT NULL,
    "syncStamp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SquareLocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefreshLog" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "targetSquareItemId" TEXT,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "itemsFetched" INTEGER,
    "variationsFetched" INTEGER,
    "categoriesFetched" INTEGER,
    "locationsFetched" INTEGER,
    "inventoryCounts" INTEGER,
    "itemsDeleted" INTEGER,
    "errorMessage" TEXT,

    CONSTRAINT "RefreshLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefreshLock" (
    "shop" TEXT NOT NULL,
    "refreshLogId" TEXT NOT NULL,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefreshLock_pkey" PRIMARY KEY ("shop")
);

-- CreateIndex
CREATE INDEX "SquareItem_shop_name_idx" ON "SquareItem"("shop", "name");

-- CreateIndex
CREATE INDEX "SquareItem_shop_status_idx" ON "SquareItem"("shop", "status");

-- CreateIndex
CREATE INDEX "SquareItem_shop_categorySquareId_idx" ON "SquareItem"("shop", "categorySquareId");

-- CreateIndex
CREATE INDEX "SquareItem_shop_syncStamp_idx" ON "SquareItem"("shop", "syncStamp");

-- CreateIndex
CREATE UNIQUE INDEX "SquareItem_shop_squareItemId_key" ON "SquareItem"("shop", "squareItemId");

-- CreateIndex
CREATE INDEX "SquareVariation_shop_sku_idx" ON "SquareVariation"("shop", "sku");

-- CreateIndex
CREATE INDEX "SquareVariation_itemId_idx" ON "SquareVariation"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "SquareVariation_shop_squareVariationId_key" ON "SquareVariation"("shop", "squareVariationId");

-- CreateIndex
CREATE INDEX "SquareCategory_shop_name_idx" ON "SquareCategory"("shop", "name");

-- CreateIndex
CREATE UNIQUE INDEX "SquareCategory_shop_squareCategoryId_key" ON "SquareCategory"("shop", "squareCategoryId");

-- CreateIndex
CREATE UNIQUE INDEX "SquareLocation_shop_squareLocationId_key" ON "SquareLocation"("shop", "squareLocationId");

-- CreateIndex
CREATE INDEX "RefreshLog_shop_startedAt_idx" ON "RefreshLog"("shop", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "RefreshLog_shop_status_idx" ON "RefreshLog"("shop", "status");

-- AddForeignKey
ALTER TABLE "SquareVariation" ADD CONSTRAINT "SquareVariation_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "SquareItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

