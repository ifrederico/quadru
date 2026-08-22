import prisma from "../../db.server";
import { clearComparisonContextCache } from "../catalog-compare";
import {
  getShopifyProductForSquare,
  type ShopifyProductForSquare,
} from "../shopify/product-for-square";
import type { AdminGraphqlClient } from "../shopify-products";
import {
  buildPublishPreview,
  publishProductToSquare,
  type PublishPreview,
  type PublishResult,
} from "./publish";
import { refreshSingleItem } from "./refresh";

export type AdminExportPreview =
  | {
      linked: {
        source: string;
        squareItemId: string;
      };
      product: Pick<ShopifyProductForSquare, "id" | "title">;
      preview: null;
    }
  | {
      linked: null;
      product: Pick<ShopifyProductForSquare, "id" | "title">;
      preview: PublishPreview;
    };

export interface AdminExportInput {
  categoryId?: string;
  taxId?: string;
  uploadImage?: boolean;
}

function findShopifyProductLink(shop: string, shopifyProductId: string) {
  // "Already linked" is an identity decision: only an ACTIVE link blocks a
  // fresh export. A tombstoned link (P1-4 — e.g. the Square counterpart was
  // deleted) must not wedge the product as permanently exported; findFirst is
  // used because the shop_shopifyProductId unique index can't carry a status
  // predicate, and it still returns at most one row.
  return prisma.productLink.findFirst({
    where: { shop, shopifyProductId, status: "ACTIVE" },
  });
}

export async function buildAdminExportPreview(
  admin: AdminGraphqlClient,
  shop: string,
  productId: string,
): Promise<AdminExportPreview> {
  const product = await getShopifyProductForSquare(admin, productId);
  const link = await findShopifyProductLink(shop, product.id);
  const productSummary = { id: product.id, title: product.title };

  if (link) {
    return {
      linked: {
        source: link.source,
        squareItemId: link.squareItemId,
      },
      product: productSummary,
      preview: null,
    };
  }

  return {
    linked: null,
    product: productSummary,
    preview: await buildPublishPreview(shop, product),
  };
}

export async function exportAdminProductToSquare(
  admin: AdminGraphqlClient,
  shop: string,
  productId: string,
  input: AdminExportInput,
): Promise<PublishResult> {
  const product = await getShopifyProductForSquare(admin, productId);
  const link = await findShopifyProductLink(shop, product.id);
  if (link) {
    throw new Response("This Shopify product is already linked to Square.", {
      status: 409,
    });
  }

  const result = await publishProductToSquare(shop, product, {
    categoryIds: input.categoryId ? [input.categoryId] : [],
    taxIds: input.taxId ? [input.taxId] : [],
    uploadImage: input.uploadImage,
  });
  clearComparisonContextCache(shop);

  try {
    await refreshSingleItem(shop, result.itemId, { trustUncached: true });
  } catch (error) {
    console.error(
      `Failed to refresh newly exported Square item ${result.itemId}`,
      error,
    );
  }

  return result;
}
