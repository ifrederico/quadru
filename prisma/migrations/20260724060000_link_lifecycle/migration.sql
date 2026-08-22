-- Link lifecycle fields (to-do.md P1-4.1): give ProductLink and VariantLink an
-- explicit status plus deletion/verification timestamps and an audit reason, so
-- a link that stops being a usable 1:1 identity is recorded (SOURCE_DELETED,
-- TARGET_DELETED, BROKEN, DISCONNECTED) rather than silently hard-deleted. The
-- source/target convention per link `source` is documented on ProductLink in
-- prisma/schema.prisma (linkSidesForSource() in app/.server/catalog-links.ts is
-- the code-side source of truth). Every existing row is a live link, so they
-- all default to ACTIVE; lastVerifiedAt stays null for pre-migration rows.

-- CreateEnum
CREATE TYPE "LinkStatus" AS ENUM ('ACTIVE', 'SOURCE_DELETED', 'TARGET_DELETED', 'BROKEN', 'DISCONNECTED');

-- AlterTable
ALTER TABLE "ProductLink" ADD COLUMN     "status" "LinkStatus" NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "sourceDeletedAt" TIMESTAMP(3),
ADD COLUMN     "targetDeletedAt" TIMESTAMP(3),
ADD COLUMN     "lastVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "statusReason" TEXT;

-- AlterTable
ALTER TABLE "VariantLink" ADD COLUMN     "status" "LinkStatus" NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "sourceDeletedAt" TIMESTAMP(3),
ADD COLUMN     "targetDeletedAt" TIMESTAMP(3),
ADD COLUMN     "lastVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "statusReason" TEXT;

-- CreateIndex
CREATE INDEX "ProductLink_shop_status_idx" ON "ProductLink"("shop", "status");

-- CreateIndex
CREATE INDEX "VariantLink_shop_status_idx" ON "VariantLink"("shop", "status");
