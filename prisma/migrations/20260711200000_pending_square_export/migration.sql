-- Durable replay record for Square exports: persisting the exact request
-- before the external write makes a retry after a crash replay the original
-- request (same idempotency key) instead of creating a duplicate item.
CREATE TABLE "PendingSquareExport" (
    "shop" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingSquareExport_pkey" PRIMARY KEY ("shop","shopifyProductId")
);
