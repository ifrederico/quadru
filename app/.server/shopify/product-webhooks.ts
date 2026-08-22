import {
  clearComparisonContextCache,
  clearVariantSweepCache,
  evictProductsFromSweep,
  graftProductIntoSweep,
  peekSweepProductRows,
} from "../catalog-compare";
import { tombstoneDeletedObjects } from "../catalog-links";
import {
  moneyToCents,
  timestampMs,
  type SweepVariantRow,
} from "../shopify-products";
import {
  deleteSidekickShopifyProduct,
  markSidekickShopifyIndexIncomplete,
  patchSidekickShopifyProduct,
  type SidekickWritePath,
} from "../sidekick-read-model";

// Keeps the cached Shopify variant sweep in step with product webhooks, so a
// SKU/title/price/status edit in the Shopify admin shows up in the Catalog on
// the next load instead of after the cache TTL. Payloads are REST-shaped:
// numeric ids plus admin_graphql_api_id, lowercase status, price as a string.

interface ProductWebhookVariant {
  id?: number | string | null;
  admin_graphql_api_id?: string | null;
  title?: string | null;
  sku?: string | null;
  price?: string | number | null;
  inventory_quantity?: number | null;
  image_id?: number | string | null;
}

interface ProductWebhookImage {
  id?: number | string | null;
  src?: string | null;
}

export interface ProductUpdateWebhookPayload {
  id?: number | string | null;
  admin_graphql_api_id?: string | null;
  title?: string | null;
  status?: string | null;
  product_type?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  image?: ProductWebhookImage | null;
  images?: ProductWebhookImage[] | null;
  variants?: ProductWebhookVariant[] | null;
}

export interface ProductDeleteWebhookPayload {
  id?: number | string | null;
  admin_graphql_api_id?: string | null;
}

/** Product webhook payloads include at most this many variants. A payload
 *  that reaches the cap may be truncated, and grafting half a product would
 *  fabricate variant drift and corrupt the global SKU-uniqueness counts the
 *  automatic linker relies on — so such payloads are rejected wholesale. */
export const WEBHOOK_VARIANT_CAP = 100;

function gidFrom(
  resource: "Product" | "ProductVariant",
  graphqlId: string | null | undefined,
  numericId: number | string | null | undefined,
): string | null {
  if (typeof graphqlId === "string" && graphqlId.length > 0) return graphqlId;
  if (numericId !== null && numericId !== undefined && numericId !== "") {
    return `gid://shopify/${resource}/${numericId}`;
  }
  return null;
}

function priceCents(value: string | number | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.round(value * 100) : null;
  }
  return moneyToCents(value ?? null);
}

/** The payload's product as sweep rows, or null when it cannot be mapped
 *  completely (no id, no variants, a variant without an id, or possible
 *  variant truncation at the payload cap). Null means "don't graft" — the
 *  caller falls back to dropping the cached sweep instead. */
export function sweepRowsFromProductPayload(
  payload: ProductUpdateWebhookPayload,
): SweepVariantRow[] | null {
  const productId = gidFrom("Product", payload.admin_graphql_api_id, payload.id);
  const variants = payload.variants;
  if (!productId || !Array.isArray(variants) || variants.length === 0) {
    return null;
  }
  if (variants.length >= WEBHOOK_VARIANT_CAP) return null;

  const imageSrcById = new Map<string, string>();
  for (const image of payload.images ?? []) {
    if (image?.id !== null && image?.id !== undefined && image.src) {
      imageSrcById.set(String(image.id), image.src);
    }
  }

  const productTitle = payload.title ?? "";
  const productStatus = (payload.status ?? "active").toUpperCase();
  const productType = payload.product_type?.trim() || null;
  const productCreatedAtMs = timestampMs(payload.created_at);
  const productUpdatedAtMs = timestampMs(payload.updated_at);
  const productImageUrl = payload.image?.src ?? null;

  const rows: SweepVariantRow[] = [];
  let productTotalInventory = 0;
  for (const variant of variants) {
    const variantId = gidFrom(
      "ProductVariant",
      variant.admin_graphql_api_id,
      variant.id,
    );
    if (!variantId) return null;
    const inventoryQuantity =
      typeof variant.inventory_quantity === "number"
        ? variant.inventory_quantity
        : null;
    productTotalInventory += inventoryQuantity ?? 0;
    rows.push({
      variantId,
      variantTitle: variant.title ?? null,
      sku: variant.sku ?? null,
      priceCents: priceCents(variant.price),
      inventoryQuantity,
      productId,
      productTitle,
      productStatus,
      productType,
      productTotalInventory: 0,
      productCreatedAtMs,
      productUpdatedAtMs,
      variantImageUrl:
        variant.image_id !== null && variant.image_id !== undefined
          ? (imageSrcById.get(String(variant.image_id)) ?? null)
          : null,
      productImageUrl,
    });
  }
  for (const row of rows) row.productTotalInventory = productTotalInventory;
  return rows;
}

/** An "inline" write declined to queue behind the shop's index flip. Expected
 *  and self-healing — the durable inbox replays the same delivery through the
 *  blocking "worker" path once the flip commits — but logged, because until
 *  that replay lands the in-memory sweep (already grafted) and the persisted
 *  index disagree, and a silent divergence window is the kind of thing that
 *  gets misdiagnosed as a missed webhook. */
function logDeferredToInboxReplay(shop: string, write: string): void {
  console.log(
    JSON.stringify({
      type: "sidekick-write",
      event: "inline-write-deferred-to-inbox-replay",
      shop,
      write,
      detail:
        "index flip holds the writer lock; the durable inbox replay applies this delivery",
    }),
  );
}

/** products/update: graft the payload's rows into the cached sweep so the
 *  edit is visible on the next page load. An unmappable payload clears the
 *  shop's sweep cache instead — a blocking resweep beats serving rows known
 *  to be wrong.
 *
 *  `writePath` decides how the read-model write below behaves, and the two
 *  callers want opposite things (see SidekickWritePath in
 *  sidekick-read-model.ts). The webhook ROUTE awaits this before its 200 and
 *  swallows the failure, so it passes "inline": a short budget that releases
 *  its pooled connection quickly, and a non-blocking try of the writer lock
 *  that declines (logged below) instead of queueing behind an index flip. The
 *  durable inbox WORKER has nothing waiting on it, so it asks for the longest
 *  budget in the app and genuinely waits for the lock — but that budget is
 *  sized for its own work, not for a ceiling-length flip, so a wait it cannot
 *  finish inside surfaces as a catchable P2028 and the inbox replays the
 *  delivery on a later attempt. The client default is short (app/db.server.ts). */
export async function applyProductUpdateWebhook(
  shop: string,
  payload: ProductUpdateWebhookPayload,
  writePath: SidekickWritePath = "worker",
): Promise<void> {
  const rows = sweepRowsFromProductPayload(payload);
  if (!rows) {
    clearVariantSweepCache(shop);
    if (!(await markSidekickShopifyIndexIncomplete(shop, new Date(), writePath))) {
      logDeferredToInboxReplay(shop, "mark-incomplete");
    }
    return;
  }

  // Image fields *absent from the payload shape* (not empty — a merchant
  // removing images sends image: null / images: []) carry forward from the
  // cached rows, so a payload-format change degrades thumbnails gracefully
  // instead of blanking them on every edit.
  if (payload.image === undefined || payload.images === undefined) {
    const priorByVariantId = new Map(
      peekSweepProductRows(shop, rows[0].productId).map((row) => [
        row.variantId,
        row,
      ]),
    );
    for (const row of rows) {
      const prior = priorByVariantId.get(row.variantId);
      if (!prior) continue;
      if (payload.image === undefined) row.productImageUrl = prior.productImageUrl;
      if (payload.images === undefined) row.variantImageUrl = prior.variantImageUrl;
    }
  }

  graftProductIntoSweep(shop, rows);
  // Shopify doesn't guarantee webhook ordering, and the durable inbox can
  // replay a delivery long after it was accepted, so the persisted index is
  // patched under the shop's read-model lock and ordered by the payload's OWN
  // `updated_at` (to-do.md P2-6.2): the write applies only when no newer
  // revision of this product, and no newer full sweep, has been published.
  // That ordering is what lets the patch stand as authoritative for its
  // product instead of merely flagging the whole index incomplete.
  const updatedAtMs = timestampMs(payload.updated_at);
  if (updatedAtMs === null) {
    // No source revision: this delivery cannot be ordered against any other
    // writer, so fall back to "something changed that we did not apply" and
    // let the next sweep repair it authoritatively.
    if (!(await markSidekickShopifyIndexIncomplete(shop, new Date(), writePath))) {
      logDeferredToInboxReplay(shop, "mark-incomplete");
    }
    return;
  }
  const applied = await patchSidekickShopifyProduct(
    shop,
    rows,
    new Date(updatedAtMs),
    writePath,
  );
  if (!applied) logDeferredToInboxReplay(shop, "patch-product");
}

/** products/delete: drop the product's rows from the cached sweep, tombstone any
 *  identity link that pointed at it, and evict it from the Sidekick read model.
 *  The Shopify product is gone, so a link to it is no longer a live 1:1 identity
 *  — tombstoning records that (with a reason) instead of leaving a dangling
 *  ACTIVE link the comparison would still treat as matched. The Catalog's lazy
 *  display-time eviction stays as the fallback for missed deliveries. */
export async function applyProductDeleteWebhook(
  shop: string,
  payload: ProductDeleteWebhookPayload,
  writePath: SidekickWritePath = "worker",
): Promise<void> {
  const productId = gidFrom("Product", payload.admin_graphql_api_id, payload.id);
  if (!productId) return;
  evictProductsFromSweep(shop, [productId]);
  const { productLinksTombstoned } = await tombstoneDeletedObjects({
    shop,
    platform: "SHOPIFY",
    objectIds: [productId],
    reason: "Shopify webhook: product deleted",
  });
  // A tombstoned link changes what the comparison reports (the item's Square
  // counterpart is now unlinked); drop the memoized context so the next load
  // rebuilds it. Only when something actually changed, to avoid churn on the
  // common no-link delete.
  if (productLinksTombstoned > 0) clearComparisonContextCache(shop);
  const applied = await deleteSidekickShopifyProduct(
    shop,
    productId,
    new Date(),
    writePath,
  );
  if (!applied) logDeferredToInboxReplay(shop, "delete-product");
}
