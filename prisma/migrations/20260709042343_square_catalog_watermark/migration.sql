-- AlterTable
ALTER TABLE "SquareConnection" ADD COLUMN     "catalogSyncedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "SquareConnection_merchantId_idx" ON "SquareConnection"("merchantId");
