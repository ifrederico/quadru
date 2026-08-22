-- Preserve the send-attempt instant independently of ProviderOperation.updatedAt.
-- Inventory webhook workers use it with the inbox row's durable receivedAt to
-- recognize an outbound Shopify write's echo after queue delay or process restart.
ALTER TABLE "ProviderOperation"
ADD COLUMN "lastAttemptAt" TIMESTAMP(3);
