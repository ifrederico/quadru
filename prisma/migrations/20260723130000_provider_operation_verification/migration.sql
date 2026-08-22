-- P1-1.3: immutable verification context + fresh-key successor linkage.
-- Additive only. `verification` stores the original intended result so a
-- PREVIOUS_ATTEMPT_FAILED verification / terminal-redelivery watermark commit
-- never recomputes a target from a moved watermark. `predecessorKey` links a
-- fresh-key successor to its predecessor; the compound unique enforces at most
-- one successor per predecessor (NULLs are distinct in PostgreSQL, so ordinary
-- rows are unaffected). The new status strings (WAITING_RETRY, VERIFIED,
-- INCONSISTENT, SUPERSEDED) need no migration — status is a TEXT column.
ALTER TABLE "ProviderOperation" ADD COLUMN "predecessorKey" TEXT,
ADD COLUMN "verification" JSONB;

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOperation_provider_predecessorKey_key" ON "ProviderOperation"("provider", "predecessorKey");
