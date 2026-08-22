-- CreateTable
CREATE TABLE "CatalogSnapshot" (
    "shop" TEXT NOT NULL,
    "current" JSONB NOT NULL,
    "previous" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogSnapshot_pkey" PRIMARY KEY ("shop")
);

