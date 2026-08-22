-- AlterTable
ALTER TABLE "ShopSettings" ADD COLUMN     "inventorySyncEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "shopifyLocationGid" TEXT,
ADD COLUMN     "squareSyncLocationId" TEXT;

-- AlterTable
ALTER TABLE "VariantLink" ADD COLUMN     "inventoryItemId" TEXT,
ADD COLUMN     "lastSyncedAt" TIMESTAMP(3),
ADD COLUMN     "lastSyncedQty" INTEGER;

-- CreateIndex
CREATE INDEX "VariantLink_shop_inventoryItemId_idx" ON "VariantLink"("shop", "inventoryItemId");
