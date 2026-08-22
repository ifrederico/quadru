-- Durable periodic-reconciliation schedule (to-do.md P1-2.5): one row per
-- connected shop, holding the next-due time for the background catalog +
-- inventory drift check so missed or dead-lettered webhooks are repairable on a
-- timer that survives a restart. Database-backed on purpose — a process-local
-- setInterval is not load-bearing: on boot the drain (reused from the P1-2.3
-- worker loop) seeds a row per SquareConnection and runs every row whose
-- "runAfter" has elapsed, so a schedule is never lost to a crash and resumes
-- from the persisted state. Claiming advances "runAfter" under a guarded
-- compare-and-set BEFORE the run, so overlapping drains can never fire the same
-- due tick twice (idempotent). The last-run columns are the observable result
-- of each cycle. Drift DETECTION is read-only; any repair goes through the
-- existing gated write machinery (reconcileInventory), which stays gated on the
-- global kill switch and the per-shop toggle.
-- CreateTable
CREATE TABLE "ReconciliationSchedule" (
    "shop" TEXT NOT NULL,
    "runAfter" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastDriftCount" INTEGER,
    "lastRepairPushed" INTEGER,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReconciliationSchedule_pkey" PRIMARY KEY ("shop")
);

-- CreateIndex
CREATE INDEX "ReconciliationSchedule_runAfter_idx" ON "ReconciliationSchedule"("runAfter");
