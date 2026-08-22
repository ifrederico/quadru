-- AlterTable
ALTER TABLE "ShopSettings" ADD COLUMN     "baselineConfirmedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SquareConnection" ADD COLUMN     "authFailedAt" TIMESTAMP(3);
