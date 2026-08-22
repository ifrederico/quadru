-- Install-generation guard against delayed/retried teardown after a reinstall
-- (to-do.md V9.1). Shopify delivers shop/redact ~48h AFTER app/uninstalled, and
-- app/uninstalled may be retried; a merchant who uninstalls and quickly
-- reinstalls must not have the new installation wiped by the late delivery.
-- afterAuth stamps a live installation here; teardown consults it before
-- destroying anything. See app/.server/teardown.server.ts for the rule.
-- CreateTable
CREATE TABLE "ShopInstallation" (
    "shop" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uninstalledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopInstallation_pkey" PRIMARY KEY ("shop")
);
