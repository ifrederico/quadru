-- GDPR tombstones for customers/redact. Ingest re-reads a rolling window and
-- replaces pages wholesale, so a bare delete can be resurrected by a pass
-- already in flight; the sweep in ingest-job.ts consults this table after
-- every Shopify pass (see app/.server/analytics/customer-redaction.ts for the
-- ordering proof). New empty table: safe to create online.
CREATE TABLE "AnalyticsRedactedOrder" (
    "shop" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "redactedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsRedactedOrder_pkey" PRIMARY KEY ("shop", "orderId")
);
