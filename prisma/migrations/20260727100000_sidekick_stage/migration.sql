-- Sidekick read-model staging area (to-do.md P2-10.4). A full sweep / Square
-- rebuild stages its rows here in bounded batches, then flips them into
-- SidekickSkuEntry with a single server-side INSERT ... SELECT under the
-- per-shop writer lock. `generation` is a per-build id, so concurrent builds
-- never collide; each build deletes exactly its own rows when it finishes.
CREATE TABLE "SidekickStage" (
    "shop" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "generation" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "parentId" TEXT,
    "sku" TEXT NOT NULL,
    "normalizedSku" TEXT NOT NULL,
    "name" TEXT,
    "variant" TEXT,
    "category" TEXT,
    "status" TEXT,
    "inventory" DOUBLE PRECISION,
    "priceCents" INTEGER,
    "currency" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SidekickStage_pkey" PRIMARY KEY ("shop","source","generation","sourceId")
);

CREATE INDEX "SidekickStage_shop_source_generation_idx" ON "SidekickStage"("shop", "source", "generation");
