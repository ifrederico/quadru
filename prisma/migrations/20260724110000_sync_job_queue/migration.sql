-- Durable job queue (to-do.md P2-8.1): the general model behind moving long
-- work (the confirmed reconcile, a cold catalog rebuild) out of HTTP requests.
-- A job records WHAT was reviewed and confirmed (authority + mapped location
-- pair), WHICH provider snapshot/generation the reviewed diff was computed
-- against, and its own status/attempts/lease/progress — so a restart mid-run
-- resumes instead of losing the run, and the UI can read progress.
--
-- The lease/fencing columns are deliberately identical to "WebhookInbox"'s
-- (P1-2.1/2.3): both queues are claimed, renewed, completed and retried by the
-- SAME primitives (app/.server/durable-queue.ts), so this table adds a queue,
-- not a second implementation of one.
--
-- "SyncJobLinkResult" is a child table rather than a JSON column: a reconcile
-- spans every linked variant, and (jobId, variantLinkId) being UNIQUE is what
-- lets a resumed attempt skip the links an earlier attempt already applied.

-- CreateEnum
CREATE TYPE "SyncJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'RETRYABLE', 'COMPLETED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "SyncJobType" AS ENUM ('RECONCILE_INVENTORY', 'CATALOG_REBUILD');

-- CreateTable
CREATE TABLE "SyncJob" (
    "id" TEXT NOT NULL,
    "type" "SyncJobType" NOT NULL,
    "shop" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "reviewedAuthority" TEXT,
    "reviewedSquareLocationId" TEXT,
    "reviewedShopifyLocationGid" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "squareConnectionGeneration" TIMESTAMP(3),
    "catalogSnapshotAt" TIMESTAMP(3),
    "sourceSnapshotId" TEXT,
    "status" "SyncJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "nextAttemptAt" TIMESTAMP(3),
    "progressTotal" INTEGER NOT NULL DEFAULT 0,
    "progressDone" INTEGER NOT NULL DEFAULT 0,
    "progressCursor" TEXT,
    "progressMessage" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SyncJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncJobLinkResult" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "variantLinkId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "fromQty" INTEGER,
    "toQty" INTEGER,
    "error" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncJobLinkResult_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SyncJob_shop_idempotencyKey_key" ON "SyncJob"("shop", "idempotencyKey");

-- CreateIndex
CREATE INDEX "SyncJob_status_nextAttemptAt_idx" ON "SyncJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "SyncJob_shop_createdAt_idx" ON "SyncJob"("shop", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SyncJob_shop_type_status_idx" ON "SyncJob"("shop", "type", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SyncJobLinkResult_jobId_variantLinkId_key" ON "SyncJobLinkResult"("jobId", "variantLinkId");

-- CreateIndex
CREATE INDEX "SyncJobLinkResult_jobId_outcome_idx" ON "SyncJobLinkResult"("jobId", "outcome");

-- CreateIndex
CREATE INDEX "SyncJobLinkResult_shop_variantLinkId_idx" ON "SyncJobLinkResult"("shop", "variantLinkId");

-- AddForeignKey
ALTER TABLE "SyncJobLinkResult" ADD CONSTRAINT "SyncJobLinkResult_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "SyncJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
