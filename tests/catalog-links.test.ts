import { describe, expect, it, vi } from "vitest";

import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  buildComparisonContext,
  storeFreshSweep,
} from "../app/.server/catalog-compare";
import {
  createAutomaticProductLinks,
  findAutomaticProductLinkCandidates,
  getComparisonContextWithAutomaticLinks,
  type AutomaticProductLinkCandidate,
} from "../app/.server/catalog-links";
import type { SquareItemSummary } from "../app/.server/catalog-compare";
import {
  sweepShopifyVariants,
  type AdminGraphqlClient,
  type SweepVariantRow,
  type VariantSweep,
} from "../app/.server/shopify-products";

// Since P2-8.3 getVariantSweep serves the warm/durable snapshot rather than
// crawling in-request, so getComparisonContextWithAutomaticLinks reads a sweep
// the loader (or a rebuild job) already warmed — modeled by seeding it here.
async function primeSweep(
  shop: string,
  admin: AdminGraphqlClient,
): Promise<void> {
  storeFreshSweep(shop, await sweepShopifyVariants(admin), new Date());
}

const db = prisma as unknown as PrismaMock;

function sweepRow(overrides: Partial<SweepVariantRow> = {}): SweepVariantRow {
  return {
    variantId: "variant-1",
    variantTitle: null,
    productType: null,
    sku: "SKU-1",
    priceCents: 1000,
    inventoryQuantity: 5,
    productId: "product-1",
    productTitle: "Shopify name",
    productStatus: "ACTIVE",
    productTotalInventory: 5,
    productCreatedAtMs: null,
    productUpdatedAtMs: null,
    variantImageUrl: null,
    productImageUrl: null,
    ...overrides,
  };
}

function sweep(variants: SweepVariantRow[], partial = false): VariantSweep {
  return { shopCurrency: "USD", partial, variants };
}

function squareItem(
  overrides: Partial<SquareItemSummary> = {},
): SquareItemSummary {
  return {
    id: "square-row-1",
    squareItemId: "square-item-1",
    name: "A completely different Square name",
    status: "ACTIVE",
    imageUrl: null,
    priceMinCents: 2500,
    priceMaxCents: 2500,
    hasVariablePrice: false,
    currency: "USD",
    inventoryTotal: 9,
    skus: ["SKU-1"],
    variations: [
      {
        squareVariationId: "square-variation-1",
        name: null,
        sku: "SKU-1",
        pricingType: "FIXED_PRICING",
        priceCents: 2500,
        currency: "USD",
        inventoryTotal: 9,
      },
    ],
    createdAtMs: 0,
    sourceUpdatedAtMs: null,
    ...overrides,
  };
}

function exactSkuAdmin(): AdminGraphqlClient {
  return {
    graphql: vi.fn(async () =>
      Response.json({
        data: {
          shop: { currencyCode: "USD" },
          productVariants: {
            nodes: [
              {
                id: "variant-1",
                title: "Default Title",
                sku: "SKU-1",
                price: "10.00",
                inventoryQuantity: 5,
                image: null,
                product: {
                  id: "product-1",
                  title: "Shopify name",
                  status: "ACTIVE",
                  totalInventory: 5,
                  createdAt: "2026-07-15T00:00:00Z",
                  featuredMedia: null,
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    ),
  };
}

function mockExactSquareItem(): void {
  db.squareItem.findMany.mockResolvedValue([
    {
      id: "square-row-1",
      squareItemId: "square-item-1",
      name: "Square name",
      status: "ACTIVE",
      imageUrl: null,
      priceMinCents: 1000,
      priceMaxCents: 1000,
      hasVariablePrice: false,
      currency: "USD",
      createdAt: new Date("2026-07-15T00:00:00Z"),
      variations: [
        {
          squareVariationId: "square-variation-1",
          name: null,
          sku: "SKU-1",
          pricingType: "FIXED_PRICING",
          priceCents: 1000,
          currency: "USD",
          inventoryTotal: 5,
        },
      ],
    },
  ]);
}

describe("findAutomaticProductLinkCandidates", () => {
  it("accepts a complete globally unique SKU set without requiring names, prices, or stock to match", () => {
    const context = buildComparisonContext(
      sweep([
        sweepRow(),
        sweepRow({
          variantId: "variant-2",
          sku: "SKU-2",
          priceCents: 1200,
        }),
      ]),
      [
        squareItem({
          skus: ["SKU-1", "SKU-2"],
          variations: [
            {
              squareVariationId: "square-variation-1",
              name: null,
              sku: "SKU-1",
              pricingType: "FIXED_PRICING",
              priceCents: 2500,
              currency: "USD",
              inventoryTotal: 9,
            },
            {
              squareVariationId: "square-variation-2",
              name: null,
              sku: "SKU-2",
              pricingType: "FIXED_PRICING",
              priceCents: 2700,
              currency: "USD",
              inventoryTotal: 11,
            },
          ],
        }),
      ],
    );

    expect(findAutomaticProductLinkCandidates(context)).toEqual([
      {
        shopifyProductId: "product-1",
        squareItemId: "square-item-1",
        variants: [
          {
            shopifyVariantId: "variant-1",
            squareVariationId: "square-variation-1",
          },
          {
            shopifyVariantId: "variant-2",
            squareVariationId: "square-variation-2",
          },
        ],
      },
    ]);
  });

  it("does not auto-link from a partial Shopify sweep", () => {
    const context = buildComparisonContext(sweep([sweepRow()], true), [
      squareItem(),
    ]);

    expect(findAutomaticProductLinkCandidates(context)).toEqual([]);
  });

  it("leaves incomplete variant sets for merchant review", () => {
    const context = buildComparisonContext(
      sweep([sweepRow(), sweepRow({ variantId: "variant-2", sku: null })]),
      [
        squareItem({
          variations: [
            {
              squareVariationId: "square-variation-1",
              name: null,
              sku: "SKU-1",
              pricingType: "FIXED_PRICING",
              priceCents: 2500,
              currency: "USD",
              inventoryTotal: 9,
            },
            {
              squareVariationId: "square-variation-2",
              name: null,
              sku: null,
              pricingType: "FIXED_PRICING",
              priceCents: 2700,
              currency: "USD",
              inventoryTotal: 11,
            },
          ],
        }),
      ],
    );

    expect(findAutomaticProductLinkCandidates(context)).toEqual([]);
  });

  it("rejects a SKU duplicated anywhere in the Shopify catalog", () => {
    const context = buildComparisonContext(
      sweep([
        sweepRow(),
        sweepRow({
          variantId: "variant-2",
          productId: "product-2",
          productTitle: "Second product",
        }),
      ]),
      [squareItem()],
    );

    expect(findAutomaticProductLinkCandidates(context)).toEqual([]);
  });

  it("rejects a Square SKU duplicated on an item hidden by an existing link", () => {
    const secondItem = squareItem({
      id: "square-row-2",
      squareItemId: "square-item-2",
      variations: [
        {
          squareVariationId: "square-variation-2",
          name: null,
          sku: "SKU-1",
          pricingType: "FIXED_PRICING",
          priceCents: 2500,
          currency: "USD",
          inventoryTotal: 9,
        },
      ],
    });
    const context = buildComparisonContext(
      sweep([
        sweepRow(),
        sweepRow({
          variantId: "variant-2",
          sku: "SKU-2",
          productId: "product-2",
          productTitle: "Already linked product",
        }),
      ]),
      [squareItem(), secondItem],
      [],
      [
        {
          shopifyProductId: "product-2",
          squareItemId: "square-item-2",
          variants: [
            {
              shopifyVariantId: "variant-2",
              squareVariationId: "square-variation-2",
            },
          ],
        },
      ],
    );

    expect(context.comparisons.get("product-1")?.matchCount).toBe(1);
    expect(findAutomaticProductLinkCandidates(context)).toEqual([]);
  });

  it("does not auto-link a SKU suggestion that violates a platform rule", () => {
    const context = buildComparisonContext(
      sweep([sweepRow()]),
      [squareItem()],
      [
        {
          platform: "SHOPIFY",
          conditions: [{ field: "sku", operator: "is", value: "SKU-1" }],
        },
      ],
    );

    expect(context.comparisons.get("product-1")?.kind).toBe("differences");
    expect(findAutomaticProductLinkCandidates(context)).toEqual([]);
  });
});

describe("createAutomaticProductLinks", () => {
  const candidate: AutomaticProductLinkCandidate = {
    shopifyProductId: "product-1",
    squareItemId: "square-item-1",
    variants: [
      {
        shopifyVariantId: "variant-1",
        squareVariationId: "square-variation-1",
      },
    ],
  };

  it("creates AUTO parents and variant links without replacing existing rows", async () => {
    await expect(
      createAutomaticProductLinks("shop.example", [candidate]),
    ).resolves.toBe(1);

    expect(db.productLink.createManyAndReturn).toHaveBeenCalledWith({
      data: [
        {
          shop: "shop.example",
          shopifyProductId: "product-1",
          squareItemId: "square-item-1",
          source: "AUTO",
          // A freshly created AUTO link is verified by construction (P1-4.1);
          // status defaults to ACTIVE at the DB and is not sent.
          lastVerifiedAt: expect.any(Date),
        },
      ],
      skipDuplicates: true,
      select: { id: true, shopifyProductId: true },
    });
    expect(db.productLink.deleteMany).not.toHaveBeenCalled();
    expect(db.variantLink.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: "shop.example",
        status: { notIn: ["ACTIVE", "DISCONNECTED"] },
        OR: [
          {
            shopifyVariantId: {
              in: ["variant-1"],
            },
          },
          {
            squareVariationId: {
              in: ["square-variation-1"],
            },
          },
        ],
      },
    });
    expect(db.variantLink.createMany).toHaveBeenCalledWith({
      data: [
        {
          shop: "shop.example",
          productLinkId: expect.stringMatching(/^mock-product-link-/),
          shopifyVariantId: "variant-1",
          squareVariationId: "square-variation-1",
          inventoryItemId: null,
          lastVerifiedAt: expect.any(Date),
        },
      ],
    });
  });

  it("does not create variant rows when another link already owns a slot", async () => {
    db.productLink.createManyAndReturn.mockResolvedValueOnce([]);

    await expect(
      createAutomaticProductLinks("shop.example", [candidate]),
    ).resolves.toBe(0);
    expect(db.variantLink.createMany).not.toHaveBeenCalled();
  });

  it("reclaims a tombstoned link occupying the unique slot", async () => {
    // Regression: shop_squareItemId / shop_shopifyProductId are FULL-TABLE
    // uniques that cannot carry a status predicate, so a tombstoned row keeps
    // owning its slot — while getComparisonContext (ACTIVE only) happily
    // re-suggests the pair. Relying on skipDuplicates swallowed the collision,
    // so a Shopify product deleted and recreated with the same SKUs could NEVER
    // be auto-linked again. The tombstone must be released deliberately.
    //
    // The occupied slot is modelled here because the shared Prisma mock ignores
    // skipDuplicates: createManyAndReturn yields a row only once the tombstone
    // has actually been deleted.
    let slotOccupied = true;
    db.productLink.findMany.mockResolvedValueOnce([
      {
        id: "TOMBSTONE_1",
        shopifyProductId: "product-1",
        squareItemId: "square-item-1",
        status: "SOURCE_DELETED",
      },
    ]);
    db.productLink.deleteMany.mockImplementation(async () => {
      slotOccupied = false;
      return { count: 1 };
    });
    db.productLink.createManyAndReturn.mockImplementation(
      async (args: PrismaCallArgs) =>
        slotOccupied
          ? []
          : args.data.map((row: PrismaCallArgs) => ({
              id: "NEW_LINK_1",
              shopifyProductId: row.shopifyProductId,
            })),
    );

    await expect(
      createAutomaticProductLinks("shop.example", [candidate]),
    ).resolves.toBe(1);

    // Only the tombstone is released, and the ACTIVE guard is repeated so a
    // link that turned ACTIVE between the read and the delete survives.
    expect(db.productLink.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: "shop.example",
        id: { in: ["TOMBSTONE_1"] },
        status: { not: "ACTIVE" },
      },
    });
    expect(db.variantLink.createMany).toHaveBeenCalledOnce();
  });

  it("refuses to reclaim a DISCONNECTED slot and drops that candidate", async () => {
    // DISCONNECTED is the merchant's explicit "stop pairing these". Silently
    // re-linking would overrule them, so the candidate is dropped instead —
    // which also stops it reappearing forever and forcing two full comparison
    // context builds on every Home/Catalog load.
    db.productLink.findMany.mockResolvedValueOnce([
      {
        id: "SEVERED_1",
        shopifyProductId: "product-1",
        squareItemId: "square-item-1",
        status: "DISCONNECTED",
      },
    ]);

    await expect(
      createAutomaticProductLinks("shop.example", [candidate]),
    ).resolves.toBe(0);

    expect(db.productLink.deleteMany).not.toHaveBeenCalled();
    expect(db.productLink.createManyAndReturn).not.toHaveBeenCalled();
    expect(db.variantLink.createMany).not.toHaveBeenCalled();
  });
});

describe("getComparisonContextWithAutomaticLinks", () => {
  it("does not create an automatic link when the merchant preference is off", async () => {
    mockExactSquareItem();
    const shop = "auto-link-disabled.example";
    await primeSweep(shop, exactSkuAdmin());

    const result = await getComparisonContextWithAutomaticLinks(
      exactSkuAdmin(),
      shop,
      false,
    );

    expect(result.linkedCount).toBe(0);
    expect(result.context.stats.suggested).toBe(1);
    expect(db.productLink.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("creates the same safe candidate when the merchant preference is on", async () => {
    mockExactSquareItem();
    const shop = "auto-link-enabled.example";
    await primeSweep(shop, exactSkuAdmin());

    const result = await getComparisonContextWithAutomaticLinks(
      exactSkuAdmin(),
      shop,
      true,
    );

    expect(result.linkedCount).toBe(1);
    expect(db.productLink.createManyAndReturn).toHaveBeenCalledOnce();
  });
});
