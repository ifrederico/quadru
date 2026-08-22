-- The "Last updated" sort's keyset composite: [shop, sourceUpdatedAt, id],
-- same shape as the other Item Library sort composites (see
-- 20260726120000_keyset_pagination_indexes). Serves the ASC direction as an
-- index range scan; the DESC-nulls-last default still top-N sorts like the
-- other nullable DESC sorts — see library-query.ts.
--
-- Also trues up the WorkerLeaderLease id default: schema.prisma has declared
-- @default("webhook-worker") since the table shipped, but the hand-written
-- 20260730100000_worker_leader_lease migration omitted the DEFAULT clause.
-- Every writer supplies the id explicitly, so this is metadata-only.

-- AlterTable
ALTER TABLE "WorkerLeaderLease" ALTER COLUMN "id" SET DEFAULT 'webhook-worker';

-- migration-safety: index-lock-reviewed SquareItem holds small per-tenant catalogs; the ACCESS EXCLUSIVE lock for this build is a non-event, same standing as the keyset_pagination_indexes migration.
-- CreateIndex
CREATE INDEX "SquareItem_shop_sourceUpdatedAt_id_idx" ON "SquareItem"("shop", "sourceUpdatedAt", "id");
