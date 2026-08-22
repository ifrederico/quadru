CREATE TABLE "ShopBillingState" (
    "shop" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "planHandle" TEXT,
    "trialEndsAt" TIMESTAMP(3),
    "activationGeneration" INTEGER NOT NULL DEFAULT 0,
    "trialNotifiedGeneration" INTEGER NOT NULL DEFAULT 0,
    "monthlyNotifiedGeneration" INTEGER NOT NULL DEFAULT 0,
    "lastConfirmedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopBillingState_pkey" PRIMARY KEY ("shop")
);
