import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  clearVariantSweepCache,
  storeFreshSweep,
} from "../app/.server/catalog-compare";
import { SkuSuggestionScopeError } from "../app/.server/sku-input-scope";
import type { SweepVariantRow } from "../app/.server/shopify-products";
import {
  SkuSuggestionUnavailableError,
  suggestSkuForShop,
} from "../app/.server/sku-suggestion";

const SHOP = "shop-a.myshopify.com";

// A persisted sweep row. Since P2-8.3, getVariantSweep serves the durable/warm
// snapshot rather than crawling Shopify in-request, so the SKU flow reads its
// Shopify context from the sweep the Catalog loader (or a rebuild job) already
// warmed — modeled here by seeding the in-memory sweep directly.
function sweepRow(overrides: {
  variantId: string;
  productId: string;
  sku: string;
  productTitle: string;
  productType?: string | null;
  variantTitle?: string;
}): SweepVariantRow {
  return {
    variantId: overrides.variantId,
    variantTitle: overrides.variantTitle ?? "Default Title",
    sku: overrides.sku,
    priceCents: 1000,
    inventoryQuantity: 3,
    productId: overrides.productId,
    productTitle: overrides.productTitle,
    productStatus: "ACTIVE",
    productType: overrides.productType ?? null,
    productTotalInventory: 3,
    productCreatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
    productUpdatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
    variantImageUrl: null,
    productImageUrl: null,
  };
}

// Identity pass-through: the call sites still read as "here is a variant on the
// Shopify side", but the data now flows through the persisted sweep, not a
// GraphQL crawl.
function gqlVariantNode(
  overrides: Parameters<typeof sweepRow>[0],
): Parameters<typeof sweepRow>[0] {
  return overrides;
}

// Seeds the warm sweep from the given rows. getVariantSweep takes no Admin
// client, so there is nothing left for a stub to guard: the suggestion path
// reads the persisted sweep or nothing at all.
function seedSweep(rows: Array<Parameters<typeof sweepRow>[0]>): void {
  storeFreshSweep(
    SHOP,
    { variants: rows.map(sweepRow), shopCurrency: "USD", partial: false },
    new Date(),
  );
}

// Raw prisma shape loadSquareVariationRows selects.
function prismaVariation(overrides: {
  id: string;
  sku: string;
  itemName: string;
  categoryName?: string | null;
}) {
  return {
    id: overrides.id,
    name: "Regular",
    sku: overrides.sku,
    pricingType: "FIXED_PRICING",
    priceCents: 1000,
    currency: "USD",
    inventoryTotal: 3,
    createdAt: new Date("2026-07-01T00:00:00Z"),
    item: {
      id: `item-${overrides.id}`,
      squareItemId: `sq-${overrides.id}`,
      name: overrides.itemName,
      status: "ACTIVE",
      categoryName: overrides.categoryName ?? null,
      imageUrl: null,
    },
  };
}

beforeEach(() => {
  clearVariantSweepCache();
  vi.stubEnv("ALIBABA_CLOUD_API_KEY", "test-api-key");
  vi.stubEnv("ALIBABA_CLOUD_WORKSPACE_ID", "ws-test123");
  vi.stubEnv("QWEN_SKU_MODEL", "qwen3.7-plus");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mockQwen(sku: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                sku,
                convention: "Matches the catalog evidence.",
                alternates: [],
                confidence: "high",
              }),
            },
          },
        ],
      }),
    ),
  );
}

function mockMalformedQwen() {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: "bad-response",
        choices: [
          {
            finish_reason: "stop",
            message: { content: "not json" },
          },
        ],
      }),
    ),
  );
}

describe("suggestSkuForShop", () => {
  it("rejects off-topic input before loading either catalog", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(prisma.squareVariation.findMany).mockClear();

    await expect(
      suggestSkuForShop(SHOP, {
        name: "What is the weather tomorrow?",
        productType: null,
        variant: null,
        salesChannel: "shopify",
        notes: null,
      }),
    ).rejects.toBeInstanceOf(SkuSuggestionScopeError);

    expect(prisma.squareVariation.findMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("learns from both catalogs and proposes an unused SKU", async () => {
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "TEA-001",
        productTitle: "Ceylon black tea",
        productType: "Tea",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/2",
        sku: "TEA-002",
        productTitle: "Assam black tea",
        productType: "Tea",
      }),
    ]);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([
      prismaVariation({
        id: "v3",
        sku: "TEA-003",
        itemName: "Jasmine green tea",
        categoryName: "Tea",
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] as any);
    mockQwen("TEA-004");

    const result = await suggestSkuForShop(SHOP, {
      name: "Darjeeling black tea",
      productType: "Tea",
      variant: null,
      salesChannel: "shopify",
      notes: null,
    });

    // Unused across BOTH catalogs — including the Square-only TEA-003.
    expect(result.candidate.sku).not.toBe("");
    expect(result.engine).toBe("qwen");
    expect(result).not.toHaveProperty("model");
    expect(["TEA-001", "TEA-002", "TEA-003"]).not.toContain(
      result.candidate.sku,
    );
    // Evidence counts SKUs from both platforms.
    expect(result.evidence.total_skus).toBe(3);
    expect(
      result.evidence.category_examples.some((row) =>
        row.includes("Jasmine green tea"),
      ),
    ).toBe(true);
  });

  it("works from Shopify data alone when Square has no rows", async () => {
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "SNOW-01",
        productTitle: "Snowboard",
      }),
    ]);
    mockQwen("SNOW-02");

    const result = await suggestSkuForShop(SHOP, {
      name: "Ski poles",
      productType: null,
      variant: null,
      salesChannel: "shopify",
      notes: null,
    });

    expect(result.candidate.sku).not.toBe("");
    expect(result.candidate.sku).not.toBe("SNOW-01");
    expect(result.evidence.total_skus).toBe(1);
  });

  it("falls back to assignment-ready product-level catalog logic when Qwen returns malformed data", async () => {
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "TEA-001",
        productTitle: "Ceylon black tea",
        productType: "Tea",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/2",
        sku: "TEA-002",
        productTitle: "Assam black tea",
        productType: "Tea",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/3",
        productId: "gid://shopify/Product/3",
        sku: "TEA-003",
        productTitle: "Jasmine green tea",
        productType: "Tea",
      }),
    ]);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([]);
    mockMalformedQwen();

    const result = await suggestSkuForShop(SHOP, {
      name: "Darjeeling black tea",
      productType: "Tea",
      variant: null,
      salesChannel: "shopify",
      notes: null,
    });

    expect(result.engine).toBe("catalog_fallback");
    expect(result.candidate.sku).toBe("TEA-004");
    expect(result.evidence).toMatchObject({
      total_skus: 3,
      category_examples: [
        "TEA-001 — Ceylon black tea — Default Title — Tea",
        "TEA-002 — Assam black tea — Default Title — Tea",
        "TEA-003 — Jasmine green tea — Default Title — Tea",
      ],
    });
  });

  it("does not drop an unsupported requested variant to manufacture a fallback", async () => {
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "TEA-001",
        productTitle: "Ceylon black tea",
        productType: "Tea",
        variantTitle: "Small",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/2",
        sku: "TEA-002",
        productTitle: "Assam black tea",
        productType: "Tea",
        variantTitle: "Small",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/3",
        productId: "gid://shopify/Product/3",
        sku: "TEA-003",
        productTitle: "Jasmine green tea",
        productType: "Tea",
        variantTitle: "Small",
      }),
    ]);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([]);
    mockMalformedQwen();

    const rejection = suggestSkuForShop(SHOP, {
      name: "Darjeeling black tea",
      productType: "Tea",
      variant: "Large",
      salesChannel: "shopify",
      notes: null,
    });
    await expect(rejection).rejects.toBeInstanceOf(
      SkuSuggestionUnavailableError,
    );
    // The refusal travels with the error, because the Catalog modal has nothing
    // else to tell the merchant with.
    await expect(rejection).rejects.toMatchObject({
      refusal: { reason: "unsupported_variant" },
    });
  });

  it("does not surface a numeric fallback that requires variant confirmation", async () => {
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "120001",
        productTitle: "Shirt A",
        productType: "Apparel",
        variantTitle: "Small",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/1",
        sku: "120002",
        productTitle: "Shirt A",
        productType: "Apparel",
        variantTitle: "Large",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/3",
        productId: "gid://shopify/Product/2",
        sku: "120101",
        productTitle: "Shirt B",
        productType: "Apparel",
        variantTitle: "Small",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/4",
        productId: "gid://shopify/Product/2",
        sku: "120102",
        productTitle: "Shirt B",
        productType: "Apparel",
        variantTitle: "Large",
      }),
    ]);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([]);
    mockMalformedQwen();

    await expect(
      suggestSkuForShop(SHOP, {
        name: "Shirt C",
        productType: "Apparel",
        variant: "Red",
        salesChannel: "shopify",
        notes: null,
      }),
    ).rejects.toBeInstanceOf(SkuSuggestionUnavailableError);
  });

  it("names the unproven scope when the modal's default product type is used", async () => {
    // "No product type" is what the Catalog modal posts unless the merchant
    // picks one, and a two-category catalog cannot answer it. Without the
    // reason the merchant is told only to try again, which refuses identically.
    seedSweep([
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/1",
        productId: "gid://shopify/Product/1",
        sku: "108001",
        productTitle: "Jaipuri Assam Black",
        productType: "Tea",
        variantTitle: "1 oz",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/2",
        productId: "gid://shopify/Product/2",
        sku: "108101",
        productTitle: "SML Mtn Black",
        productType: "Tea",
        variantTitle: "1 oz",
      }),
      gqlVariantNode({
        variantId: "gid://shopify/ProductVariant/3",
        productId: "gid://shopify/Product/3",
        sku: "905801",
        productTitle: "Year of the Horse Greeting Card",
        productType: "Stationery",
        variantTitle: "1 pack",
      }),
    ]);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([]);
    mockMalformedQwen();

    await expect(
      suggestSkuForShop(SHOP, {
        name: "Taiwanese black tea",
        productType: null,
        variant: "1 oz",
        salesChannel: "shopify",
        notes: null,
      }),
    ).rejects.toMatchObject({ refusal: { reason: "ambiguous_scope" } });
  });
});
