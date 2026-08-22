-- AlterTable
ALTER TABLE "ShopSettings" ADD COLUMN     "inventoryAuthority" TEXT;

-- AlterTable
ALTER TABLE "VariantLink" ADD COLUMN     "lastCountEventAt" TIMESTAMP(3);
