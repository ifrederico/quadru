-- Durable webhook inbox (to-do.md P1-2.1): every provider webhook delivery is
-- recorded and committed here BEFORE the receiving route returns 2xx, so an
-- acknowledged delivery can never be lost to a crash between "durably
-- accepted" and "processed". (provider, deliveryId) is unique so a redelivery
-- of the same event dedupes onto this same row instead of reprocessing. This
-- table only stores the durable intent; the routes that insert into it
-- (P1-2.2) and the leased worker that drains it (P1-2.3) are separate work.
-- CreateEnum
CREATE TYPE "WebhookInboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'RETRYABLE', 'COMPLETED', 'DEAD_LETTER');

-- CreateTable
CREATE TABLE "WebhookInbox" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "shopOrMerchantId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "sourceOccurredAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "WebhookInboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebhookInbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WebhookInbox_provider_deliveryId_key" ON "WebhookInbox"("provider", "deliveryId");

-- CreateIndex
CREATE INDEX "WebhookInbox_status_nextAttemptAt_idx" ON "WebhookInbox"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "WebhookInbox_shopOrMerchantId_createdAt_idx" ON "WebhookInbox"("shopOrMerchantId", "createdAt" DESC);
