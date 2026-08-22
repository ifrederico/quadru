-- Renewable refresh leases (to-do.md P2-7.2).
--
-- RefreshLock used to be a bare presence row: a refresh created it, deleted it
-- when it finished, and any other run judged it "stale" purely by age
-- (lockedAt older than 20 minutes) and then deleted + recreated it in two
-- separate statements. Two problems that fixed-age scheme cannot solve:
--   * a legitimately long refresh (a large catalog, a slow Square) is declared
--     dead while it is still working, and keeps writing after the successor
--     took over — nothing on the write path could tell it had lost the lock
--     between two ownership checkpoints;
--   * the steal itself raced. DELETE-then-CREATE let two stealers both delete
--     and both create, so two refreshes could believe they held the lock.
--
-- The row is now a renewable lease with a fencing token:
--   * `leaseUntil` replaces the age rule — the holder renews after every
--     provider page and write batch, so liveness is proven, not assumed;
--   * `fencingToken` is monotonic per shop and re-minted on every acquisition.
--     Every catalog write is guarded on it INSIDE the write's transaction, so a
--     stalled holder cannot land a row after a successor claimed the lease;
--   * acquisition is a single INSERT ... ON CONFLICT DO UPDATE ... WHERE
--     statement (see app/.server/square/refresh.ts), so the delete/recreate
--     race is gone;
--   * a release frees the row instead of deleting it, which is what lets the
--     token keep counting up.
--
-- refreshLogId/ownerId are nullable because "free" is now a state of the row.
-- Existing rows are adopted as free: the process that created them is gone
-- (this migration ships with a restart), and leaseUntil defaults to the
-- migration instant, which is already in the past by the time any refresh
-- looks at it.
-- AlterTable
ALTER TABLE "RefreshLock" ALTER COLUMN "refreshLogId" DROP NOT NULL;

ALTER TABLE "RefreshLock" ADD COLUMN     "ownerId" TEXT,
ADD COLUMN     "fencingToken" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "leaseUntil" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "RefreshLock" SET "refreshLogId" = NULL, "ownerId" = NULL;
