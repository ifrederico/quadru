-- Replace the one-direction ItemMapping with bidirectional identity links:
-- ProductLink (Shopify product <-> Square item) plus VariantLink rows at the
-- variant/variation grain. Existing import mappings are carried over as
-- product-level links; their variant links cannot be reconstructed
-- retroactively and will be re-established by future imports/exports.

-- CreateTable
CREATE TABLE "ProductLink" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "squareItemId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VariantLink" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productLinkId" TEXT NOT NULL,
    "shopifyVariantId" TEXT NOT NULL,
    "squareVariationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VariantLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductLink_shop_idx" ON "ProductLink"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "ProductLink_shop_squareItemId_key" ON "ProductLink"("shop", "squareItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductLink_shop_shopifyProductId_key" ON "ProductLink"("shop", "shopifyProductId");

-- CreateIndex
CREATE INDEX "VariantLink_productLinkId_idx" ON "VariantLink"("productLinkId");

-- CreateIndex
CREATE INDEX "VariantLink_shop_idx" ON "VariantLink"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "VariantLink_shop_squareVariationId_key" ON "VariantLink"("shop", "squareVariationId");

-- CreateIndex
CREATE UNIQUE INDEX "VariantLink_shop_shopifyVariantId_key" ON "VariantLink"("shop", "shopifyVariantId");

-- AddForeignKey
ALTER TABLE "VariantLink" ADD CONSTRAINT "VariantLink_productLinkId_fkey" FOREIGN KEY ("productLinkId") REFERENCES "ProductLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry existing import mappings over as product-level links. Duplicate
-- shopifyProductId rows (possible under the old schema, which was unique on
-- the Square side only) keep the newest row so the new unique constraint
-- holds.
INSERT INTO "ProductLink" ("id", "shop", "shopifyProductId", "squareItemId", "source", "createdAt", "updatedAt")
SELECT DISTINCT ON ("shop", "shopifyProductId")
    "id", "shop", "shopifyProductId", "squareItemId", 'IMPORT', "createdAt", "createdAt"
FROM "ItemMapping"
ORDER BY "shop", "shopifyProductId", "createdAt" DESC;

-- DropTable
DROP TABLE "ItemMapping";
