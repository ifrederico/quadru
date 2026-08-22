import prisma from "../db.server";
import { normalizeSku } from "./catalog-compare";
import type { SweepVariantRow } from "./shopify-products";

// Variant-level join of the two catalogs for the SKUs page. The Catalog
// compares at product/item grain; this module keeps every physical variant
// visible so duplicate and missing SKUs — the things that break matching —
// have somewhere to show up.

export interface SquareVariationRow {
  /** Prisma row id — links use squareItemId, but this stays unique. */
  variationId: string;
  /** The parent item's Prisma row id: the Catalog page's Square-only rows
   *  identify themselves by it, so selected-rows export matches on it. */
  itemRowId: string;
  squareItemId: string;
  itemName: string;
  itemStatus: string;
  /** The item's Square category, when it has one. */
  categoryName: string | null;
  /** The parent item's image; variations have no images of their own. */
  imageUrl: string | null;
  variationName: string | null;
  sku: string | null;
  pricingType: string | null;
  priceCents: number | null;
  currency: string | null;
  inventoryTotal: number | null;
  /** When Quadru first saw the variation (row createdAt), as epoch ms. */
  createdAtMs: number;
}

export async function loadSquareVariationRows(
  shop: string,
): Promise<SquareVariationRow[]> {
  const variations = await prisma.squareVariation.findMany({
    where: { shop },
    orderBy: [{ squareItemId: "asc" }, { ordinal: "asc" }],
    select: {
      id: true,
      name: true,
      sku: true,
      pricingType: true,
      priceCents: true,
      currency: true,
      inventoryTotal: true,
      createdAt: true,
      item: {
        select: {
          id: true,
          squareItemId: true,
          name: true,
          status: true,
          categoryName: true,
          imageUrl: true,
        },
      },
    },
  });
  return variations.map((variation) => ({
    variationId: variation.id,
    itemRowId: variation.item.id,
    squareItemId: variation.item.squareItemId,
    itemName: variation.item.name,
    itemStatus: variation.item.status,
    categoryName: variation.item.categoryName,
    imageUrl: variation.item.imageUrl,
    variationName: variation.name,
    sku: variation.sku,
    pricingType: variation.pricingType,
    priceCents: variation.priceCents,
    currency: variation.currency,
    inventoryTotal: variation.inventoryTotal,
    createdAtMs: variation.createdAt.getTime(),
  }));
}

export type SkuRowStatus =
  | "matched"
  | "price_differs"
  | "shopify_only"
  | "square_only"
  | "duplicate"
  | "missing_sku";

interface SkuRowShopifySide {
  variantId: string;
  /** Numeric id for admin.shopify.com product links. */
  legacyProductId: string;
  productTitle: string;
  productStatus: string;
  variantTitle: string | null;
  priceCents: number | null;
  inventoryQuantity: number | null;
  /** Product createdAt as epoch ms; null when Shopify omits it. */
  productCreatedAtMs: number | null;
  /** The variant's own image when assigned, else the product's featured
   *  image — the same fallback the native Inventory page uses. */
  imageUrl: string | null;
}

export interface SkuRow {
  /** Stable identity from the underlying variant(s), never the SKU string:
   *  duplicate SKUs must stay distinct, individually selectable rows. */
  key: string;
  /** The SKU as the merchant typed it (Shopify side wins on merged rows);
   *  null when the variant has none. Matching uses the normalized form. */
  sku: string | null;
  shopify: SkuRowShopifySide | null;
  square: SquareVariationRow | null;
  status: SkuRowStatus;
  /** Variants sharing this row's normalized SKU across both channels;
   *  1 for unique SKUs. */
  duplicateCount: number;
}

function legacyProductId(productId: string): string {
  return productId.split("/").pop() ?? productId;
}

function shopifySide(variant: SweepVariantRow): SkuRowShopifySide {
  return {
    variantId: variant.variantId,
    legacyProductId: legacyProductId(variant.productId),
    productTitle: variant.productTitle,
    productStatus: variant.productStatus,
    variantTitle: variant.variantTitle,
    priceCents: variant.priceCents,
    inventoryQuantity: variant.inventoryQuantity,
    productCreatedAtMs: variant.productCreatedAtMs,
    imageUrl: variant.variantImageUrl ?? variant.productImageUrl,
  };
}

/** Same guards as the Catalog's product-level drift check: variable pricing,
 *  a missing price on either side, or a currency mismatch make the prices
 *  incomparable, which is not the same as drifted. */
function priceDrifts(
  variant: SweepVariantRow,
  variation: SquareVariationRow,
  shopCurrency: string | null,
): boolean {
  if (variation.pricingType === "VARIABLE_PRICING") return false;
  if (variant.priceCents === null || variation.priceCents === null)
    return false;
  if (
    variation.currency &&
    shopCurrency &&
    variation.currency !== shopCurrency
  ) {
    return false;
  }
  return variant.priceCents !== variation.priceCents;
}

export function buildSkuRows(
  variants: SweepVariantRow[],
  variations: SquareVariationRow[],
  shopCurrency: string | null,
): SkuRow[] {
  const shopifyBySku = new Map<string, SweepVariantRow[]>();
  const shopifyBlank: SweepVariantRow[] = [];
  for (const variant of variants) {
    const sku = normalizeSku(variant.sku);
    if (!sku) {
      shopifyBlank.push(variant);
      continue;
    }
    const group = shopifyBySku.get(sku);
    if (group) group.push(variant);
    else shopifyBySku.set(sku, [variant]);
  }

  const squareBySku = new Map<string, SquareVariationRow[]>();
  const squareBlank: SquareVariationRow[] = [];
  for (const variation of variations) {
    const sku = normalizeSku(variation.sku);
    if (!sku) {
      squareBlank.push(variation);
      continue;
    }
    const group = squareBySku.get(sku);
    if (group) group.push(variation);
    else squareBySku.set(sku, [variation]);
  }

  const rows: SkuRow[] = [];
  // Sweep rows can theoretically arrive without a variant id (defensive ""
  // fallback in the sweep mapper); a counter keeps keys unique anyway.
  let fallbackKey = 0;
  const shopifyRow = (
    variant: SweepVariantRow,
    status: SkuRowStatus,
    duplicateCount = 1,
  ): SkuRow => ({
    key: `sh:${variant.variantId || `fallback-${(fallbackKey += 1)}`}`,
    sku: variant.sku,
    shopify: shopifySide(variant),
    square: null,
    status,
    duplicateCount,
  });
  const squareRow = (
    variation: SquareVariationRow,
    status: SkuRowStatus,
    duplicateCount = 1,
  ): SkuRow => ({
    key: `sq:${variation.variationId}`,
    sku: variation.sku,
    shopify: null,
    square: variation,
    status,
    duplicateCount,
  });

  const skus = new Set([...shopifyBySku.keys(), ...squareBySku.keys()]);
  for (const sku of skus) {
    const shopifyGroup = shopifyBySku.get(sku) ?? [];
    const squareGroup = squareBySku.get(sku) ?? [];

    // Merge only the unambiguous 1-to-1 pairing. Any other shape keeps one
    // row per physical variant so nothing hides behind an arbitrary merge.
    if (shopifyGroup.length === 1 && squareGroup.length === 1) {
      const variant = shopifyGroup[0];
      const variation = squareGroup[0];
      rows.push({
        key: `sh:${variant.variantId || `fallback-${(fallbackKey += 1)}`}`,
        sku: variant.sku,
        shopify: shopifySide(variant),
        square: variation,
        status: priceDrifts(variant, variation, shopCurrency)
          ? "price_differs"
          : "matched",
        duplicateCount: 1,
      });
      continue;
    }

    const total = shopifyGroup.length + squareGroup.length;
    if (total === 1) {
      rows.push(
        shopifyGroup.length === 1
          ? shopifyRow(shopifyGroup[0], "shopify_only")
          : squareRow(squareGroup[0], "square_only"),
      );
      continue;
    }

    for (const variant of shopifyGroup) {
      rows.push(shopifyRow(variant, "duplicate", total));
    }
    for (const variation of squareGroup) {
      rows.push(squareRow(variation, "duplicate", total));
    }
  }

  // Blank SKUs can never match, which is exactly why they get rows instead
  // of being filtered out.
  for (const variant of shopifyBlank) {
    rows.push(shopifyRow(variant, "missing_sku"));
  }
  for (const variation of squareBlank) {
    rows.push(squareRow(variation, "missing_sku"));
  }

  // Deterministic server-side order; the client re-sorts for display.
  return rows.sort((a, b) => {
    const nameA = a.shopify?.productTitle ?? a.square?.itemName ?? "";
    const nameB = b.shopify?.productTitle ?? b.square?.itemName ?? "";
    return nameA.localeCompare(nameB) || a.key.localeCompare(b.key);
  });
}
