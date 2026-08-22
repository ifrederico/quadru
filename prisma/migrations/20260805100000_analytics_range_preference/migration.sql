ALTER TABLE "ShopSettings"
  ADD COLUMN "analyticsRangePreset" TEXT NOT NULL DEFAULT 'last-30',
  ADD COLUMN "analyticsRangeStart" TEXT,
  ADD COLUMN "analyticsRangeEnd" TEXT,
  ADD COLUMN "analyticsRangeSelectedAt" TIMESTAMP(3);
