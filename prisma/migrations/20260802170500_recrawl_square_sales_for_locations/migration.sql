-- Existing Square sales lines predate the squareLocationId column and would
-- sit under "Square (other)" forever: the incremental ingest only re-reads
-- orders updated since the watermark. Clearing the Square watermark turns the
-- next pass into a full backfill re-crawl, and the per-order replace rewrites
-- every historical line with its location. Clearing lastSyncedAt makes that
-- pass due on the next page view instead of after the staleness window.
-- Idempotent, and the state table holds one row per (shop, source), so this
-- touches a handful of rows.
UPDATE "AnalyticsSourceState"
SET "watermark" = NULL, "lastSyncedAt" = NULL
WHERE "source" = 'SQUARE';
