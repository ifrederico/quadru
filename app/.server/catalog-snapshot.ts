// -----------------------------------------------------------------------
// Durable persistence of the whole-store Shopify variant sweep (to-do.md
// P2-8.3).
//
// The Catalog/Home comparison reads a VariantSweep. Before this, the only place
// a sweep survived was the in-memory sweepCache in catalog-compare.ts, which is
// empty after every deploy/restart — so a cold page request CRAWLED Shopify
// (up to SWEEP_MAX_PAGES paged Admin API calls) inside the request, blocking it
// and spending the interactive process's provider budget.
//
// This module persists the last successful sweep so a cold request can serve it
// immediately (with explicit stale metadata) while a durable CATALOG_REBUILD
// job refreshes it on the worker. The write is monotonic: a slower older rebuild
// can never overwrite a newer snapshot, mirroring the Sidekick index's
// timestamp guard.
// -----------------------------------------------------------------------

import prisma from "../db.server";
import type { SweepVariantRow, VariantSweep } from "./shopify-products";

export interface PersistedSweep extends VariantSweep {
  /** When the persisted sweep was taken (ShopifyCatalogSnapshot.snapshotAt). */
  snapshotAt: Date;
}

/**
 * Store a freshly crawled sweep as this shop's durable snapshot. Monotonic on
 * snapshotAt inside one transaction: if a newer snapshot already landed (a
 * concurrent rebuild, or a webhook-driven refresh), the older write is a no-op
 * rather than a regression. Returns true when this write won.
 */
export interface PersistShopifyCatalogSnapshotOptions {
  /** Called with the serialized jsonb payload size, before the write. This is
   *  the ONE place the number exists without paying to serialize the sweep a
   *  second time, and it is one of the four things that actually decide the
   *  crawl ceiling (to-do.md P2-10.5), so it is handed out rather than
   *  recomputed by the caller. */
  onPayloadBytes?: (bytes: number) => void;
}

export async function persistShopifyCatalogSnapshot(
  shop: string,
  sweep: VariantSweep,
  snapshotAt: Date,
  options: PersistShopifyCatalogSnapshotOptions = {},
): Promise<boolean> {
  const variantsJson = JSON.stringify(sweep.variants);
  options.onPayloadBytes?.(Buffer.byteLength(variantsJson, "utf8"));
  // The monotonic decision and replacement must be one database statement.
  // A read followed by an unconditional upsert is still racy under READ
  // COMMITTED: two rebuilds can both observe the old row, then the older one
  // can commit second and overwrite the newer snapshot.
  const rows = await prisma.$queryRaw<Array<{ shop: string }>>`
    INSERT INTO "ShopifyCatalogSnapshot"
      ("shop", "variants", "shopCurrency", "partial", "snapshotAt", "createdAt", "updatedAt")
    VALUES
      (${shop}, ${variantsJson}::jsonb, ${sweep.shopCurrency}, ${sweep.partial},
       (${snapshotAt}::timestamptz AT TIME ZONE 'UTC'), NOW(), NOW())
    ON CONFLICT ("shop") DO UPDATE SET
      "variants" = EXCLUDED."variants",
      "shopCurrency" = EXCLUDED."shopCurrency",
      "partial" = EXCLUDED."partial",
      "snapshotAt" = EXCLUDED."snapshotAt",
      "updatedAt" = NOW()
    WHERE "ShopifyCatalogSnapshot"."snapshotAt" < EXCLUDED."snapshotAt"
    RETURNING "shop"
  `;
  return rows.length > 0;
}

/** The shop's durable sweep snapshot, or null when none has been persisted. */
export async function loadShopifyCatalogSnapshot(
  shop: string,
): Promise<PersistedSweep | null> {
  const row = await prisma.shopifyCatalogSnapshot.findUnique({
    where: { shop },
    select: {
      variants: true,
      shopCurrency: true,
      partial: true,
      snapshotAt: true,
    },
  });
  if (!row) return null;
  return {
    variants: (row.variants as unknown as SweepVariantRow[]) ?? [],
    shopCurrency: row.shopCurrency,
    partial: row.partial,
    snapshotAt: row.snapshotAt,
  };
}
