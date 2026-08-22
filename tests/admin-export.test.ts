import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
vi.mock("../app/.server/catalog-compare", () => ({
  clearComparisonContextCache: vi.fn(),
}));
vi.mock("../app/.server/shopify/product-for-square", () => ({
  getShopifyProductForSquare: vi.fn(),
}));
vi.mock("../app/.server/square/publish", () => ({
  buildPublishPreview: vi.fn(),
  publishProductToSquare: vi.fn(),
}));
vi.mock("../app/.server/square/refresh", () => ({
  refreshSingleItem: vi.fn(),
}));

import db from "../app/db.server";
import { clearComparisonContextCache } from "../app/.server/catalog-compare";
import {
  getShopifyProductForSquare,
  type ShopifyProductForSquare,
} from "../app/.server/shopify/product-for-square";
import type { AdminGraphqlClient } from "../app/.server/shopify-products";
import {
  buildAdminExportPreview,
  exportAdminProductToSquare,
} from "../app/.server/square/admin-export";
import {
  buildPublishPreview,
  publishProductToSquare,
  type PublishPreview,
  type PublishResult,
} from "../app/.server/square/publish";
import { refreshSingleItem } from "../app/.server/square/refresh";

const admin = {} as AdminGraphqlClient;
const product: ShopifyProductForSquare = {
  id: "gid://shopify/Product/10455608361235",
  title: "Bai Hao Oolong",
  description: null,
  productType: "Tea",
  status: "ACTIVE",
  currencyCode: "USD",
  featuredImageUrl: null,
  variants: [
    {
      id: "gid://shopify/ProductVariant/1",
      title: "Default Title",
      sku: "TEA-001",
      price: "18.00",
    },
  ],
};
const preview: PublishPreview = {
  product: {
    id: product.id,
    title: product.title,
    description: null,
    productType: product.productType,
    status: product.status,
    imageUrl: null,
    currencyCode: "USD",
    variantCount: 1,
  },
  categories: [],
  taxes: [],
  suggestedCategoryIds: [],
  suggestedCategoryName: null,
  suggestedTaxIds: [],
  suggestedProductType: "REGULAR",
  skuChecks: [],
  notices: [],
  blockers: [],
};
const publishResult: PublishResult = {
  itemId: "SQUARE_ITEM_1",
  itemName: product.title,
  categoryName: null,
  categoryNames: [],
  taxNames: [],
  productType: "REGULAR",
  variationCount: 1,
  image: { uploaded: false, imageId: null, warning: null },
};
const productLink = {
  id: "LINK_1",
  shop: "shop.myshopify.com",
  shopifyProductId: product.id,
  squareItemId: "SQUARE_ITEM_1",
  source: "EXPORT",
  status: "ACTIVE" as const,
  sourceDeletedAt: null,
  targetDeletedAt: null,
  lastVerifiedAt: new Date("2026-07-15T00:00:00.000Z"),
  statusReason: null,
  createdAt: new Date("2026-07-15T00:00:00.000Z"),
  updatedAt: new Date("2026-07-15T00:00:00.000Z"),
};

// Puts real rows in a fake ProductLink table and lets the CODE's own `where`
// decide which one comes back — so a test can't accidentally mock away the very
// filter it claims to verify. (The generated Prisma method returns a fluent
// client rather than a bare promise, hence the cast.)
function stubProductLinkTable(rows: Record<string, unknown>[]): void {
  vi.mocked(db.productLink.findFirst).mockImplementation((async (args: {
    where?: Record<string, unknown>;
  }) =>
    rows.find((row) =>
      Object.entries(args?.where ?? {}).every(
        ([field, expected]) => row[field] === expected,
      ),
    ) ?? null) as never);
}

describe("Admin product export", () => {
  it("builds the standard Square preview for an unlinked product", async () => {
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    vi.mocked(buildPublishPreview).mockResolvedValue(preview);

    await expect(
      buildAdminExportPreview(admin, "shop.myshopify.com", product.id),
    ).resolves.toEqual({
      linked: null,
      product: { id: product.id, title: product.title },
      preview,
    });
    expect(buildPublishPreview).toHaveBeenCalledWith(
      "shop.myshopify.com",
      product,
    );
  });

  it("reports an existing link without building another export preview", async () => {
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    vi.mocked(db.productLink.findFirst).mockResolvedValue(productLink);

    await expect(
      buildAdminExportPreview(admin, "shop.myshopify.com", product.id),
    ).resolves.toEqual({
      linked: { source: "EXPORT", squareItemId: "SQUARE_ITEM_1" },
      product: { id: product.id, title: product.title },
      preview: null,
    });
    expect(buildPublishPreview).not.toHaveBeenCalled();
    // The "already linked" check is identity-scoped: only ACTIVE links count.
    expect(db.productLink.findFirst).toHaveBeenCalledWith({
      where: {
        shop: "shop.myshopify.com",
        shopifyProductId: product.id,
        status: "ACTIVE",
      },
    });
  });

  it("ignores a tombstoned link so the product can be exported again", async () => {
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    vi.mocked(buildPublishPreview).mockResolvedValue(preview);
    // A REAL tombstone row is in the table, and findFirst actually applies the
    // caller's where clause to it. Stubbing findFirst to null would have mocked
    // away the very `status: "ACTIVE"` filter this test claims to verify —
    // the assertion would pass even if the filter were deleted.
    stubProductLinkTable([
      {
        ...productLink,
        status: "TARGET_DELETED",
        statusReason: "Square item deleted from Quadru",
        targetDeletedAt: new Date("2026-07-18T00:00:00.000Z"),
      },
    ]);

    await expect(
      buildAdminExportPreview(admin, "shop.myshopify.com", product.id),
    ).resolves.toEqual({
      linked: null,
      product: { id: product.id, title: product.title },
      preview,
    });
    expect(buildPublishPreview).toHaveBeenCalledWith(
      "shop.myshopify.com",
      product,
    );
  });

  it("still blocks a re-export while the link is ACTIVE", async () => {
    // Same fake table, same filter — only the row's status differs. Together
    // with the test above this proves the ACTIVE predicate is what decides.
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    stubProductLinkTable([productLink]);

    await expect(
      buildAdminExportPreview(admin, "shop.myshopify.com", product.id),
    ).resolves.toMatchObject({
      linked: { source: "EXPORT", squareItemId: "SQUARE_ITEM_1" },
      preview: null,
    });
    expect(buildPublishPreview).not.toHaveBeenCalled();
  });

  it("exports with the selected options and refreshes the local catalog", async () => {
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    vi.mocked(publishProductToSquare).mockResolvedValue(publishResult);

    await expect(
      exportAdminProductToSquare(
        admin,
        "shop.myshopify.com",
        product.id,
        {
          categoryId: "CATEGORY_1",
          taxId: "TAX_1",
          uploadImage: false,
        },
      ),
    ).resolves.toEqual(publishResult);
    expect(publishProductToSquare).toHaveBeenCalledWith(
      "shop.myshopify.com",
      product,
      {
        categoryIds: ["CATEGORY_1"],
        taxIds: ["TAX_1"],
        uploadImage: false,
      },
    );
    expect(clearComparisonContextCache).toHaveBeenCalledWith(
      "shop.myshopify.com",
    );
    expect(refreshSingleItem).toHaveBeenCalledWith(
      "shop.myshopify.com",
      "SQUARE_ITEM_1",
      { trustUncached: true },
    );
  });

  it("refuses to create a duplicate when the product is already linked", async () => {
    vi.mocked(getShopifyProductForSquare).mockResolvedValue(product);
    vi.mocked(db.productLink.findFirst).mockResolvedValue({
      ...productLink,
      source: "AUTO",
    });

    await expect(
      exportAdminProductToSquare(
        admin,
        "shop.myshopify.com",
        product.id,
        {},
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(publishProductToSquare).not.toHaveBeenCalled();
  });
});
