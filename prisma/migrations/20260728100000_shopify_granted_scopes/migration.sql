-- Server-side Shopify scope verification (to-do.md P1-3.3).
--
-- The app's only scope awareness used to be a REACTIVE probe: query locations
-- and turn Shopify's ACCESS_DENIED into a banner. That probe cannot see
-- write_inventory at all, so a shop granted read_locations + read_inventory but
-- not write_inventory passed it, unlocked the inventory toggle, and then failed
-- on every push. These two columns hold the installation's actual grant
-- (`currentAppInstallation.accessScopes`, comma separated as Shopify reports
-- it) so the webhook hot path can gate a write on the real grant with a column
-- read rather than an Admin API round trip.
--
-- Nullable with no default on purpose: NULL means "never recorded", which every
-- consumer treats as NOT granted. Existing rows therefore fail closed until
-- afterAuth or the app/scopes_update webhook fills them in, which is the safe
-- direction for a column that authorizes inventory writes.
ALTER TABLE "ShopSettings" ADD COLUMN "shopifyGrantedScopes" TEXT;
ALTER TABLE "ShopSettings" ADD COLUMN "shopifyScopesCheckedAt" TIMESTAMP(3);
