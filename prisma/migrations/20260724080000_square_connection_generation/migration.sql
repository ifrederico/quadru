-- Connection generation for SquareConnection (to-do.md P1-2 review follow-up).
-- Square webhooks are merchant-scoped, so the durable inbox worker fans a
-- delivery out to whichever shops have that merchant connected — resolved when
-- the worker CLAIMS the row, which can be well after the delivery was accepted.
-- Between those two moments a shop can disconnect and reconnect, or a second
-- shop can authorize the same merchant; either way the new connection's
-- connect-time full refresh already holds newer truth than the queued event,
-- and replaying the event onto it would write stale counts back.
--
-- createdAt cannot answer "when did THIS merchant's connection begin": the row
-- is upserted, so re-authorizing as a different merchant keeps the original
-- createdAt. Hence a dedicated column, back-filled from createdAt so existing
-- connections keep their true generation instead of being stamped with the
-- deploy time (which would make the worker drop every in-flight delivery).
-- AlterTable
ALTER TABLE "SquareConnection" ADD COLUMN     "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "SquareConnection" SET "connectedAt" = "createdAt";
