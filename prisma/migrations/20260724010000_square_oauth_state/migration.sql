-- Single-use, server-side nonce for the Square OAuth authorize -> callback
-- round trip (to-do.md V9.2). The signed `state` parameter is HMAC-signed and
-- expiring (defense in depth), but a signature alone is replayable until it
-- expires and lets the public callback read the target shop out of the URL.
-- This row is the authoritative binding: it records which shop (and which
-- initiating Shopify session/user) started the flow, and the callback consumes
-- it exactly once via a guarded UPDATE (consumedAt IS NULL) so a replayed or
-- attacker-substituted state cannot relink a victim's Square account onto
-- another shop. nonceHash is unique so a redelivery of the same state resolves
-- to the same row; the expiresAt index supports garbage-collecting stale rows.

-- CreateTable
CREATE TABLE "SquareOAuthState" (
    "id" TEXT NOT NULL,
    "nonceHash" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT,
    "returnPath" TEXT,
    "consumedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SquareOAuthState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SquareOAuthState_nonceHash_key" ON "SquareOAuthState"("nonceHash");

-- CreateIndex
CREATE INDEX "SquareOAuthState_expiresAt_idx" ON "SquareOAuthState"("expiresAt");
