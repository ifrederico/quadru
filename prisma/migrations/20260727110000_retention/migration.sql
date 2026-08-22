-- Retention (to-do.md P3-13.1): documented retention window for detailed
-- operational rows (SyncEvent / RefreshLog / WebhookInbox / SyncJob /
-- ProviderOperation). Detail older than RETENTION_WINDOW_DAYS is rolled into a
-- daily success/error/latency aggregate (SyncRetentionDay) and then deleted, in
-- one transaction per batch so the sweep is idempotent — a re-run only ever
-- increments the aggregate by rows it also deletes. The sweep runs on the
-- worker's independent supervised loop, timed by a singleton RetentionSchedule
-- row (same durable-timer shape as ReconciliationSchedule), not a load-bearing
-- setInterval, so a restart resumes from the persisted next-due time.

-- CreateTable
CREATE TABLE "SyncRetentionDay" (
    "shop" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "totalCount" INTEGER NOT NULL DEFAULT 0,
    "successCount" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "otherCount" INTEGER NOT NULL DEFAULT 0,
    "latencySumMs" BIGINT NOT NULL DEFAULT 0,
    "latencyCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncRetentionDay_pkey" PRIMARY KEY ("shop", "day", "source")
);

-- CreateIndex
CREATE INDEX "SyncRetentionDay_shop_day_idx" ON "SyncRetentionDay"("shop", "day");

-- CreateTable
CREATE TABLE "RetentionSchedule" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastRolledUp" INTEGER,
    "lastDeleted" INTEGER,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RetentionSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RetentionSchedule_runAfter_idx" ON "RetentionSchedule"("runAfter");
