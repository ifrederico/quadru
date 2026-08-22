-- Durable catalog-refresh trigger (to-do.md P1-2.4): the persistent replacement
-- for the old in-memory setTimeout debounce in app/.server/square/refresh.ts.
-- One row per shop coalesces a burst of Square catalog.version.updated events
-- into a single owed delta; "runAfter" is pushed forward on each new event (the
-- debounce window) and the background drain runs the delta once it is due. A
-- durable row survives a restart and is retained — never discarded — while a
-- refresh is already running, so a coalesced trigger is never lost.
-- CreateTable
CREATE TABLE "SquareRefreshTrigger" (
    "shop" TEXT NOT NULL,
    "runAfter" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SquareRefreshTrigger_pkey" PRIMARY KEY ("shop")
);

-- CreateIndex
CREATE INDEX "SquareRefreshTrigger_runAfter_idx" ON "SquareRefreshTrigger"("runAfter");
