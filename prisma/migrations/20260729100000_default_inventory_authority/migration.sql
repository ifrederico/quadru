-- Primary source becomes a real default: Shopify. EXPAND HALF.
--
-- The chooser used to have three states (not set / Shopify / Square), with
-- "not set" enforced server-side: enabling inventory sync was refused until the
-- merchant picked a side. That gate only ever blocked onboarding — the consent
-- that matters is the reviewed-and-confirmed baseline, which is unchanged — so
-- the column gets a SHOPIFY default and the chooser drops to the two real
-- options.
--
-- The backfill is deliberately in two steps, because the two kinds of NULL
-- meant different things:
--
--   1. A shop with sync ALREADY ENABLED and no authority is a pre-chooser
--      install. The engine resolved its NULL as SQUARE (getSyncConfig), so its
--      live sync has been running Square-authoritative all along. Writing
--      SHOPIFY here would silently reverse the direction of a running sync, so
--      those rows are pinned to SQUARE: same semantics, now explicit.
--   2. Every other NULL is a shop that simply never chose. Those get the new
--      default.
--
-- The column stays NULLABLE. `SET NOT NULL` is the contract half and belongs to
-- a later release (see README.md): while this migration is committing, the
-- PREVIOUS release is still serving, and its Prisma client still believes the
-- column is optional. Nothing needs the constraint anyway — the application
-- resolves a NULL authority to the same SHOPIFY default this column now carries
-- (resolveInventoryAuthority in app/.server/shop-settings.ts), so a row that
-- somehow arrives NULL reads exactly like one that arrives 'SHOPIFY'.
UPDATE "ShopSettings"
SET "inventoryAuthority" = 'SQUARE'
WHERE "inventoryAuthority" IS NULL
  AND "inventorySyncEnabled" = true;

UPDATE "ShopSettings"
SET "inventoryAuthority" = 'SHOPIFY'
WHERE "inventoryAuthority" IS NULL;

ALTER TABLE "ShopSettings"
  ALTER COLUMN "inventoryAuthority" SET DEFAULT 'SHOPIFY';
