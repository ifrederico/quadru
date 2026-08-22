-- Gift card transfers (web Shopify card -> physical Square card). One durable
-- audit row per transfer; every outbound write it causes is keyed in
-- ProviderOperation as gct:{id}:{step}, so recovery reads provider truth
-- instead of re-sending. Purely additive: one new table the previous release
-- neither reads nor writes.

CREATE TABLE "GiftCardTransfer" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'SHOPIFY_TO_SQUARE',
    "status" TEXT NOT NULL,
    "clientToken" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "shopifyGiftCardId" TEXT NOT NULL,
    "shopifyMaskedCode" TEXT NOT NULL,
    "shopifyLastCharacters" TEXT NOT NULL,
    "shopifyDebitTransactionId" TEXT,
    "shopifyCreditTransactionId" TEXT,
    "squareGanEncrypted" TEXT,
    "squareGanFingerprint" TEXT,
    "squareGanLast4" TEXT,
    "squareGiftCardId" TEXT,
    "squareActivityId" TEXT,
    "operationAction" TEXT,
    "operationClaimId" TEXT,
    "operationClaimedAt" TIMESTAMP(3),
    "initiatedBy" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "GiftCardTransfer_pkey" PRIMARY KEY ("id")
);

-- Double-submit guard: the confirm step mints the token, so a second submit
-- of the same confirm lands on this key and returns the existing transfer.
CREATE UNIQUE INDEX "GiftCardTransfer_shop_clientToken_key"
    ON "GiftCardTransfer"("shop", "clientToken");
CREATE INDEX "GiftCardTransfer_shop_createdAt_idx"
    ON "GiftCardTransfer"("shop", "createdAt" DESC);
CREATE INDEX "GiftCardTransfer_shop_status_idx"
    ON "GiftCardTransfer"("shop", "status");
CREATE INDEX "GiftCardTransfer_shop_squareGanFingerprint_idx"
    ON "GiftCardTransfer"("shop", "squareGanFingerprint");

-- Two simultaneous requests must not claim the same source or physical card.
-- Terminal rows no longer need exclusivity (and clear the encrypted GAN), so
-- the partial indexes preserve full audit history without blocking later use.
CREATE UNIQUE INDEX "GiftCardTransfer_active_shopify_card_key"
    ON "GiftCardTransfer"("shop", "shopifyGiftCardId")
    WHERE "status" IN ('PENDING', 'DEBITED', 'NEEDS_ATTENTION');
CREATE UNIQUE INDEX "GiftCardTransfer_active_square_gan_key"
    ON "GiftCardTransfer"("shop", "squareGanFingerprint")
    WHERE "status" IN ('PENDING', 'DEBITED', 'NEEDS_ATTENTION')
      AND "squareGanFingerprint" IS NOT NULL;
