-- CreateTable
CREATE TABLE "PlatformRule" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "conditions" JSONB NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlatformRule_shop_idx" ON "PlatformRule"("shop");
