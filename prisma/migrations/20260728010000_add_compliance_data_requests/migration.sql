-- CreateEnum
CREATE TYPE "ComplianceDataRequestStatus" AS ENUM ('OPEN', 'FULFILLED');

-- CreateTable
CREATE TABLE "ComplianceDataRequest" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "shopifyRequestId" TEXT NOT NULL,
    "requestedOrderIds" JSONB NOT NULL,
    "disclosureSummary" JSONB NOT NULL DEFAULT '[]',
    "summaryGeneratedAt" TIMESTAMP(3),
    "status" "ComplianceDataRequestStatus" NOT NULL DEFAULT 'OPEN',
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComplianceDataRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComplianceDataRequest_shop_shopifyRequestId_key"
ON "ComplianceDataRequest"("shop", "shopifyRequestId");

-- CreateIndex
CREATE INDEX "ComplianceDataRequest_status_dueAt_idx"
ON "ComplianceDataRequest"("status", "dueAt");

-- CreateIndex
CREATE INDEX "ComplianceDataRequest_shop_receivedAt_idx"
ON "ComplianceDataRequest"("shop", "receivedAt" DESC);
