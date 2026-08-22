import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));
// pairUnambiguousSkus stays REAL — it is the logic under test here. Only the
// two heavy/impure entry points are replaced.
vi.mock("../app/.server/catalog-compare", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-compare")>();
  return {
    ...actual,
    getComparisonContext: vi.fn(),
    clearComparisonContextCache: vi.fn(),
  };
});

import prisma from "../app/db.server";
import {
  getComparisonContext,
  type ComparisonContext,
} from "../app/.server/catalog-compare";
import { repairProductLinkVariants } from "../app/.server/catalog-links";
import type { AdminGraphqlClient } from "../app/.server/shopify-products";
import type { PrismaCallArgs, PrismaMock } from "./helpers/prisma-mock";

const db = prisma as unknown as PrismaMock;
const admin = {} as AdminGraphqlClient;
const SHOP = "shop-a.myshopify.com";
const LINK_ID = "LINK_1";
const PRODUCT_ID = "gid://shopify/Product/9";
const ITEM_ID = "SQUARE_ITEM_1";

// Only `summaries` and `squareItems` are read by the repair, so the rest of the
// comparison context is deliberately absent.
function stubContext(
  variants: Array<{ variantId: string; sku: string | null }>,
  variations: Array<{ squareVariationId: string; sku: string | null }>,
): void {
  vi.mocked(getComparisonContext).mockResolvedValue({
    summaries: new Map([[PRODUCT_ID, { variants }]]),
    squareItems: [{ squareItemId: ITEM_ID, variations }],
  } as unknown as ComparisonContext);
}

function stubLink(status = "ACTIVE"): void {
  vi.mocked(db.productLink.findFirst).mockResolvedValue({
    id: LINK_ID,
    shopifyProductId: PRODUCT_ID,
    squareItemId: ITEM_ID,
    status,
  });
  vi.mocked(db.productLink.updateMany).mockResolvedValue({ count: 1 });
}

function variantCreateRows(): PrismaCallArgs[] {
  const call = db.variantLink.createMany.mock.calls[0];
  return call ? call[0].data : [];
}

describe("repairProductLinkVariants", () => {
  it("replaces a broken grain with the current SKU pairing", async () => {
    // The VariantLink went BROKEN (link-verification's VARIANT_BREAKS) while
    // its parent stayed ACTIVE, so this grain silently stopped syncing. Repair
    // re-derives it from the SKUs both sides now agree on.
    stubLink();
    stubContext(
      [{ variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" }],
      [{ squareVariationId: "SV_NEW", sku: "SKU-1" }],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_DEAD",
        shopifyVariantId: "gid://shopify/ProductVariant/old",
        squareVariationId: "SV_OLD",
        status: "BROKEN",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: true, repaired: 1, cleared: 1, unresolved: 0 });

    // The dead grain is released...
    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, id: { in: ["VL_DEAD"] } },
    });
    // ...and so is any non-ACTIVE grain elsewhere holding a slot the
    // replacement needs (both sides are shop-wide uniques).
    const [, slotRelease] = db.variantLink.deleteMany.mock.calls;
    expect(slotRelease[0].where.status).toEqual({
      notIn: ["ACTIVE", "DISCONNECTED"],
    });
    expect(variantCreateRows()).toEqual([
      {
        shop: SHOP,
        productLinkId: LINK_ID,
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SV_NEW",
        inventoryItemId: null,
        lastVerifiedAt: expect.any(Date),
      },
    ]);
    // The parent verified healthy by construction.
    expect(db.productLink.updateMany).toHaveBeenCalledWith({
      where: { id: LINK_ID, shop: SHOP, status: "ACTIVE" },
      data: { lastVerifiedAt: expect.any(Date) },
    });
  });

  it("never touches a healthy ACTIVE grain's live sync state", async () => {
    stubLink();
    stubContext(
      [
        { variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" },
        { variantId: "gid://shopify/ProductVariant/2", sku: "SKU-2" },
      ],
      [
        { squareVariationId: "SV_1", sku: "SKU-1" },
        { squareVariationId: "SV_2", sku: "SKU-2" },
      ],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_LIVE",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SV_1",
        status: "ACTIVE",
      },
      {
        id: "VL_DEAD",
        shopifyVariantId: "gid://shopify/ProductVariant/2",
        squareVariationId: "SV_OLD",
        status: "TARGET_DELETED",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: true, repaired: 1, cleared: 1, unresolved: 0 });

    // VL_LIVE keeps its lastSyncedQty / event watermarks: it is neither deleted
    // nor recreated.
    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, id: { in: ["VL_DEAD"] } },
    });
    expect(variantCreateRows()).toHaveLength(1);
    expect(variantCreateRows()[0].squareVariationId).toBe("SV_2");
  });

  it("never reclaims or recreates a merchant-DISCONNECTED grain", async () => {
    stubLink();
    stubContext(
      [
        { variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" },
        { variantId: "gid://shopify/ProductVariant/2", sku: "SKU-2" },
      ],
      [
        { squareVariationId: "SV_1", sku: "SKU-1" },
        { squareVariationId: "SV_2", sku: "SKU-2" },
      ],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_BROKEN",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SV_OLD",
        status: "BROKEN",
      },
      {
        id: "VL_DISCONNECTED",
        shopifyVariantId: "gid://shopify/ProductVariant/2",
        squareVariationId: "SV_2",
        status: "DISCONNECTED",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: true, repaired: 1, cleared: 1, unresolved: 0 });

    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, id: { in: ["VL_BROKEN"] } },
    });
    expect(variantCreateRows()).toHaveLength(1);
    expect(variantCreateRows()[0].shopifyVariantId).toBe(
      "gid://shopify/ProductVariant/1",
    );
  });

  it("does not create grains when the parent stops being ACTIVE mid-repair", async () => {
    stubLink();
    stubContext(
      [{ variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" }],
      [{ squareVariationId: "SV_NEW", sku: "SKU-1" }],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_DEAD",
        shopifyVariantId: "gid://shopify/ProductVariant/old",
        squareVariationId: "SV_OLD",
        status: "BROKEN",
      },
    ]);
    vi.mocked(db.productLink.updateMany).mockResolvedValue({ count: 0 });

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: false, reason: "not_active" });
    expect(db.variantLink.deleteMany).not.toHaveBeenCalled();
    expect(db.variantLink.createMany).not.toHaveBeenCalled();
  });

  it("refuses a link whose PRODUCT grain is broken", async () => {
    stubLink("TARGET_DELETED");

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: false, reason: "not_active" });
    expect(getComparisonContext).not.toHaveBeenCalled();
    expect(db.variantLink.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses when a catalog object behind the pair is gone", async () => {
    stubLink();
    vi.mocked(getComparisonContext).mockResolvedValue({
      summaries: new Map(),
      squareItems: [],
    } as unknown as ComparisonContext);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: false, reason: "objects_missing" });
    expect(db.variantLink.deleteMany).not.toHaveBeenCalled();
  });

  it("leaves the broken grains in place when no replacement can be derived", async () => {
    // The SKUs no longer pair 1:1, so clearing the dead grains would only hide
    // an unresolved divergence. Nothing is written.
    stubLink();
    stubContext(
      [{ variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" }],
      [{ squareVariationId: "SV_1", sku: "SKU-DIFFERENT" }],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_DEAD",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SV_OLD",
        status: "BROKEN",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: false, reason: "no_pairs" });
    expect(db.variantLink.deleteMany).not.toHaveBeenCalled();
    expect(db.variantLink.createMany).not.toHaveBeenCalled();
  });

  it("preserves a broken grain the SKUs cannot replace instead of hiding it", async () => {
    // Two grains broke; only SKU-1 still pairs 1:1. Clearing BOTH dead rows
    // (what the pre-fix code did) would leave the parent ACTIVE with zero
    // variantIssues — it drops out of listBrokenProductLinks and out of the
    // broken-links modal — while PV/2 and SV_2 stay permanently out of
    // inventory sync with no signal to the merchant. The unrepairable grain
    // must survive the repair.
    stubLink();
    stubContext(
      [
        { variantId: "gid://shopify/ProductVariant/1", sku: "SKU-1" },
        { variantId: "gid://shopify/ProductVariant/2", sku: "SKU-2" },
      ],
      [
        { squareVariationId: "SV_1", sku: "SKU-1" },
        // SKU-2's counterpart was renamed, so this variation no longer pairs.
        { squareVariationId: "SV_2", sku: "SKU-9" },
      ],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_REPAIRABLE",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "SV_1",
        status: "BROKEN",
      },
      {
        id: "VL_STRANDED",
        shopifyVariantId: "gid://shopify/ProductVariant/2",
        squareVariationId: "SV_2",
        status: "BROKEN",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: true, repaired: 1, cleared: 1, unresolved: 1 });

    // Only the grain a replacement actually takes over is released.
    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, id: { in: ["VL_REPAIRABLE"] } },
    });
    // The shop-wide slot sweep must not reach the preserved row either: it is
    // keyed to the replacement identities only.
    const [, slotRelease] = db.variantLink.deleteMany.mock.calls;
    expect(slotRelease[0].where.OR).toEqual([
      { shopifyVariantId: { in: ["gid://shopify/ProductVariant/1"] } },
      { squareVariationId: { in: ["SV_1"] } },
    ]);
    expect(variantCreateRows()).toHaveLength(1);
    expect(variantCreateRows()[0].squareVariationId).toBe("SV_1");
  });

  it("refuses the repair when preserving the stranded grain would collide", async () => {
    // The dead grain pairs a still-live Shopify variant (PV/A, whose SKU has no
    // Square counterpart) to SV_B — the exact Square slot the only derivable
    // replacement needs. Preserving and repairing are mutually exclusive there,
    // so nothing may be written: a partial repair would delete the merchant's
    // only signal that PV/A stopped syncing.
    stubLink();
    stubContext(
      [
        { variantId: "gid://shopify/ProductVariant/A", sku: "SKU-A" },
        { variantId: "gid://shopify/ProductVariant/B", sku: "SKU-B" },
      ],
      [{ squareVariationId: "SV_B", sku: "SKU-B" }],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_STALE",
        shopifyVariantId: "gid://shopify/ProductVariant/A",
        squareVariationId: "SV_B",
        status: "BROKEN",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: false, reason: "would_hide" });
    expect(db.productLink.updateMany).not.toHaveBeenCalled();
    expect(db.variantLink.deleteMany).not.toHaveBeenCalled();
    expect(db.variantLink.createMany).not.toHaveBeenCalled();
  });

  it("clears a dead grain whose objects are both gone — it hides nothing", async () => {
    // Both sides were deleted and recreated under new ids, so the stale row
    // strands no live object. Preserving it would leave the link listed as
    // broken forever with nothing the merchant could do about it.
    stubLink();
    stubContext(
      [{ variantId: "gid://shopify/ProductVariant/new", sku: "SKU-1" }],
      [{ squareVariationId: "SV_NEW", sku: "SKU-1" }],
    );
    vi.mocked(db.variantLink.findMany).mockResolvedValue([
      {
        id: "VL_STALE",
        shopifyVariantId: "gid://shopify/ProductVariant/gone",
        squareVariationId: "SV_GONE",
        status: "SOURCE_DELETED",
      },
    ]);

    await expect(
      repairProductLinkVariants(admin, SHOP, LINK_ID),
    ).resolves.toEqual({ ok: true, repaired: 1, cleared: 1, unresolved: 0 });
    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, id: { in: ["VL_STALE"] } },
    });
  });

  it("reports a missing link without reading the comparison", async () => {
    vi.mocked(db.productLink.findFirst).mockResolvedValue(null);

    await expect(
      repairProductLinkVariants(admin, SHOP, "NOPE"),
    ).resolves.toEqual({ ok: false, reason: "not_found" });
    expect(getComparisonContext).not.toHaveBeenCalled();
  });

  it("scopes the link lookup to the authenticated shop", async () => {
    vi.mocked(db.productLink.findFirst).mockResolvedValue(null);

    await repairProductLinkVariants(admin, SHOP, LINK_ID);
    // The predicate is the contract this test is named for; the projection is
    // not, so it is deliberately unasserted — widening the select cannot
    // unscope the read, and pinning it would fail this test for a refactor it
    // says nothing about.
    expect(db.productLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: LINK_ID, shop: SHOP } }),
    );
  });
});
