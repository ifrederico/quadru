-- Durable ledger of every outbound inventory mutation to a provider, written
-- and committed BEFORE the mutation leaves the app (to-do.md P1-1.1). It
-- generalizes PendingSquareExport's persist-before-external-write pattern to
-- inventory writes: the immutable request is recorded so a crash between this
-- row and the provider write is recoverable, and (provider, idempotencyKey) is
-- unique so a replay lands on the same row instead of duplicating intent. The
-- retry/reconciliation state machine that consumes this ledger is P1-1.2+.
CREATE TABLE "ProviderOperation" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "sourceEventId" TEXT,
    "shop" TEXT NOT NULL,
    "variantLinkId" TEXT,
    "requestBody" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "providerRequestId" TEXT,
    "providerResponseId" TEXT,
    "error" TEXT,
    "reconciliationResult" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ProviderOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOperation_provider_idempotencyKey_key" ON "ProviderOperation"("provider", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ProviderOperation_shop_createdAt_idx" ON "ProviderOperation"("shop", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ProviderOperation_shop_status_idx" ON "ProviderOperation"("shop", "status");

-- CreateIndex
CREATE INDEX "ProviderOperation_variantLinkId_idx" ON "ProviderOperation"("variantLinkId");
