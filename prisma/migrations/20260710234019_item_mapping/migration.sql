-- CreateTable
CREATE TABLE "ItemMapping" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "squareItemId" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemMapping_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ItemMapping_shop_idx" ON "ItemMapping"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "ItemMapping_shop_squareItemId_key" ON "ItemMapping"("shop", "squareItemId");
