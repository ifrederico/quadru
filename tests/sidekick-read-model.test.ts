import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS,
  SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
  SIDEKICK_FLIP_MAX_WAIT_MS,
  SIDEKICK_FLIP_TIMEOUT_MS,
  SIDEKICK_INLINE_WRITE_MAX_WAIT_MS,
  SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
  SIDEKICK_RESPONSE_BYTE_LIMIT,
  SIDEKICK_RESPONSE_TOKEN_LIMIT,
  SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
  SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
  clearSidekickSquareIndex,
  deleteSidekickShopifyProducts,
  fitLookupResponse,
  fitRecommendationResponse,
  getSidekickCatalogOverview,
  getSidekickSkuLookup,
  getSidekickSkuRecommendation,
  patchSidekickShopifyProduct,
  persistSidekickCatalogCounts,
  queueSidekickShopifyIndexRebuild,
  rebuildSidekickSquareIndex,
  refreshSidekickSquareIndexInBackground,
  normalizeSidekickSku,
  replaceSidekickShopifyIndex,
  withinSidekickDeadline,
} from "../app/.server/sidekick-read-model";
import type { SweepVariantRow } from "../app/.server/shopify-products";
import { sidekickResultNeedsRepair } from "../app/lib/sidekick-repair";
import { estimateTokens } from "../app/lib/token-budget";
import {
  entryRow as row,
  largeAsciiCatalog,
  largeCjkCatalog,
  largeEmojiCatalog,
  largeHighEntropyCatalog,
  stubSidekickSkuEntries,
} from "./helpers/sidekick-fixtures";

const SHOP = "shop-a.myshopify.com";

function freshState(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    shop: SHOP,
    shopifyDataAt: now,
    shopifySweptAt: now,
    shopifyIncompleteAt: null,
    shopifyComplete: true,
    squareDataAt: now,
    // A LEGACY row by default: written before the data clock and the
    // verification clock were split, so it carries no squareVerifiedAt and the
    // read path falls back to squareDataAt. Every assertion in this file that
    // does not override it is therefore also a regression test for rows that
    // predate the split behaving exactly as they did before it.
    squareVerifiedAt: null,
    squareConnected: true,
    squareComplete: true,
    catalogCounts: null,
    catalogCountsDataAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function sweepRow(overrides: {
  sku: string;
  variantId?: string;
  productId?: string;
}): SweepVariantRow {
  return {
    variantId: overrides.variantId ?? "gid://shopify/ProductVariant/1",
    variantTitle: "100g",
    sku: overrides.sku,
    priceCents: 1200,
    inventoryQuantity: 5,
    productId: overrides.productId ?? "gid://shopify/Product/1",
    productTitle: "Tea",
    productStatus: "ACTIVE",
    productType: "Tea",
    productTotalInventory: 5,
    productCreatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
    productUpdatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
    variantImageUrl: null,
    productImageUrl: null,
  };
}

beforeEach(() => {
  vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
    freshState() as never,
  );
});

describe("getSidekickSkuRecommendation", () => {
  it("returns a deterministic candidate, evidence, and collision check without a model or network call", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "100g",
    });

    expect(result.status).toBe("ok");
    expect(result.recommendation).toMatchObject({
      sku: "TEA-004",
      confidence: "high",
      assignment_ready: true,
      rule: { format: "trailing_sequence", sequencePrefix: "TEA-" },
    });
    expect(result.availability).toMatchObject({
      result: "not_found_as_of",
      reservation: false,
    });
    // Highest normalized SKU first: that is the order the sample is fetched
    // in, so that a truncated sample keeps the codes a scheme continues from.
    expect(result.evidence.category_examples).toEqual([
      "TEA-003 — Tea — 100g — Tea",
      "TEA-002 — Tea — 100g — Tea",
      "TEA-001 — Tea — 100g — Tea",
    ]);
    expect(result.freshness.shopify.fresh).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    // Two grouped reads — the label space, then the deduplicated sample — and
    // one row read for the collision check.
    expect(prisma.sidekickSkuEntry.groupBy).toHaveBeenCalledTimes(2);
    expect(prisma.sidekickSkuEntry.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.sidekickSkuEntry.createMany).not.toHaveBeenCalled();
    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickSkuEntry.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to pick a SKU family when the request names no product type", async () => {
    stubSidekickSkuEntries([
      row("905801", {
        name: "Year of the Horse Greeting Card",
        variant: "1 pack",
        category: "Stationery",
      }),
      row("905800", {
        name: "Lunar New Year Horse Stickers",
        category: "Stationery",
      }),
      row("108101", { name: "SML Mtn Black", variant: "1 oz" }),
      row("108001", { name: "Jaipuri Assam Black", variant: "1 oz" }),
      row("107920", { name: "Jade Rouge TO GO", variant: null }),
      row("107910", { name: "Jade Rouge TO STAY", variant: null }),
      row("107908", { name: "Jade Rouge", variant: "8 oz" }),
      row("107904", { name: "Jade Rouge", variant: "4 oz" }),
      row("107902", { name: "Jade Rouge", variant: "2 oz" }),
      row("107901", { name: "Jade Rouge", variant: "1 oz" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: null,
      variantName: "100g",
    });

    // The sample holds Stationery and Tea rows, so nothing in the request
    // states which family a "Taiwanese black tea" belongs to. The evidence is
    // still returned: the merchant can read it and answer with a product type.
    expect(result.status).toBe("ambiguous_scope");
    expect(result.reason).toBe("ambiguous_scope");
    expect(result.recommendation).toBeUndefined();
    expect(result.availability).toBeUndefined();
    expect(result.warning).toMatch(/product type|family/i);
    expect(result.evidence.similar_name_examples).toEqual(
      expect.arrayContaining([
        expect.stringContaining("108001"),
        expect.stringContaining("108101"),
      ]),
    );
    expect(result.evidence.neighboring_code_examples).toEqual(
      expect.arrayContaining([
        expect.stringContaining("107901"),
        expect.stringContaining("107902"),
        expect.stringContaining("107904"),
      ]),
    );
    expect(JSON.stringify(result.evidence)).not.toContain("9059");
    // "Which category?" is only answerable by a merchant who is told what the
    // categories are. No product type was supplied, so row count is the whole
    // order: Tea carries eight rows and Stationery two.
    expect(result.store_categories).toEqual(["Tea", "Stationery"]);
    expect(result.store_categories_truncated).toBe(false);

    const lookup = await getSidekickSkuLookup(SHOP, "108201");
    expect(lookup.status).toBe("ok");
    expect(lookup.availability.result).toBe("not_found_as_of");

    // Re-indexing cannot make an unstated product type stated, so this must
    // not queue a rebuild the way stale or incomplete data does.
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  it("recommends across two labels the shop's own rows prove are one family", async () => {
    // The production shape: one shelf, carried by both platforms, filed under
    // labels that word it differently. "Accessories" fits both equally, so the
    // label space alone can only tie, and every request from a dual-platform
    // shop in this state used to refuse. The pairs read below settle it: the
    // same SKUs sit under both labels, so the labels are one family.
    const shared: Array<[string, string, string]> = [
      ["300101", "Cast Iron Kettle", "Small"],
      ["300102", "Cast Iron Kettle", "Large"],
      ["300201", "Bamboo Whisk", "Small"],
      ["300202", "Bamboo Whisk", "Large"],
    ];
    stubSidekickSkuEntries([
      ...shared.map(([sku, name, variant]) =>
        row(sku, { name, variant, category: "Accessories" }),
      ),
      ...[
        ...shared,
        ["300301", "Stoneware Bowl", "Small"] as [string, string, string],
        ["300302", "Stoneware Bowl", "Large"] as [string, string, string],
      ].map(([sku, name, variant]) =>
        row(sku, {
          source: "SQUARE",
          sourceId: `square-${sku}`,
          name,
          variant,
          category: "Retail Accessories",
        }),
      ),
      row("905801", {
        name: "Greeting Card",
        variant: "1 pack",
        category: "Stationery",
      }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Copper Tray",
      productType: "Accessories",
      variantName: "Small",
    });

    expect(result.status).toBe("ok");
    expect(result.reason).toBeUndefined();
    expect(result.recommendation).toMatchObject({
      sku: "300401",
      rule: { format: "numeric_family", variantSuffix: "01" },
    });
    // The scope is the two tied labels, not the whole catalog: the Stationery
    // row is outside it, and the sample says so.
    expect(result.sample_scope).toBe("category");
    expect(result.distinct_skus_considered).toBe(6);
    // Three grouped reads now: the label space, the tie evidence for the tied
    // labels only, then the sample. The tie read is the price of the tie, and
    // only a tie pays it.
    expect(prisma.sidekickSkuEntry.groupBy).toHaveBeenCalledTimes(3);
  });

  it("names the tied labels when the rows do not prove one family", async () => {
    stubSidekickSkuEntries([
      row("108001", { name: "Jaipuri Assam", category: "Loose Leaf" }),
      row("108002", { name: "Jaipuri Assam", category: "Loose Leaf" }),
      row("108101", { name: "SML Mtn", category: "Loose Leaf" }),
      row("108102", { name: "SML Mtn", category: "Loose Leaf" }),
      row("108201", { name: "Assam Sampler", category: "Retail Leaf Tea" }),
      row("108202", { name: "Assam Sampler", category: "Retail Leaf Tea" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Leaf",
      variantName: "Default Title",
    });

    // LEAF is carried by both labels and the labels carry different products,
    // so this really is a choice only the merchant can make. Telling them to
    // "supply a product type" is advice they already followed; naming their own
    // two labels is something they can act on.
    expect(result.status).toBe("ambiguous_scope");
    expect(result.reason).toBe("tied_scope_labels");
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toContain("Loose Leaf");
    expect(result.warning).toContain("Retail Leaf Tea");
    // The warning already names the two labels that tied, and those two ARE the
    // choice. A list of every other label would only bury them.
    expect(result.store_categories).toBeUndefined();
    expect(result.store_categories_truncated).toBeUndefined();
    // Not a snapshot problem, so re-indexing cannot help and must not be
    // queued, the same as the other unproven scope.
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  it("offers the store's own categories when the product type matches none", async () => {
    // The refusal a merchant cannot act on without this list: the product type
    // named no category, so Sidekick can only ask "which one?" of a merchant
    // who is not being told what the options are. "Dessert" shares no word with
    // any of these labels, which is what makes the outcome the pure no-match
    // refusal rather than a tie.
    const shelves = Array.from({ length: 14 }, (_, index) => ({
      // Row count falls as the index rises, so the order the labels come back
      // in is the order this fixture states, not the order it lists them.
      label: `Shelf ${String(index + 1).padStart(2, "0")}`,
      rows: 20 - index,
    }));
    stubSidekickSkuEntries(
      shelves.flatMap(({ label, rows }, shelf) =>
        Array.from({ length: rows }, (_, index) => {
          const family = String(shelf + 1).padStart(2, "0");
          return row(`${family}${String(index + 1).padStart(4, "0")}`, {
            name: `${label} item ${index + 1}`,
            variant: "1 oz",
            category: label,
          });
        }),
      ),
    );

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Panna cotta",
      productType: "Dessert",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ambiguous_scope");
    expect(result.reason).toBe("ambiguous_scope");
    // Twelve of fourteen: the list is a question the merchant answers, so it
    // stays readable, and it says when it left something out.
    expect(result.store_categories).toEqual(
      shelves.slice(0, 12).map(({ label }) => label),
    );
    expect(result.store_categories_truncated).toBe(true);
    // The label space was read to the end, so this costs no query beyond the
    // two the refusal already paid for.
    expect(prisma.sidekickSkuEntry.groupBy).toHaveBeenCalledTimes(2);
  });

  it("keeps the snapshot status when only the requested variant is unsupported", async () => {
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "Blue",
    });

    // The snapshot is fine; only the request cannot be answered from it.
    expect(result.status).toBe("ok");
    expect(result.reason).toBe("unsupported_variant");
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toMatch(/variant/i);
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  // The four reasons map to two statuses, and the mapping is the contract the
  // Sidekick instructions are written against: only ambiguous_scope replaces
  // the snapshot's status, because only it says something about the REQUEST.
  // The other three leave the freshness-derived status alone and travel in
  // `reason`. ambiguous_scope and unsupported_variant are pinned above; these
  // two complete the table.
  it("reports an unusable catalog pattern as a reason on a healthy snapshot", async () => {
    stubSidekickSkuEntries([
      row("TEA-001", { category: "Products" }),
      row("TEA-002", { category: "Products" }),
      row("TEA-003", { category: "Products" }),
      row("MUG-001", { category: "Products" }),
      row("MUG-002", { category: "Products" }),
      row("MUG-003", { category: "Products" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "New product",
      productType: "Products",
      variantName: "Default Title",
    });

    expect(result.status).toBe("ok");
    expect(result.reason).toBe("no_supported_pattern");
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toMatch(/pattern/i);
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  it("reports an exhausted namespace as a reason on a healthy snapshot", async () => {
    stubSidekickSkuEntries([
      row("999801", { name: "Item A", variant: "1", category: "Items" }),
      row("999802", { name: "Item A", variant: "2", category: "Items" }),
      row("999901", { name: "Item B", variant: "1", category: "Items" }),
      row("999902", { name: "Item B", variant: "2", category: "Items" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Item C",
      productType: "Items",
      variantName: "1",
    });

    expect(result.status).toBe("ok");
    expect(result.reason).toBe("namespace_exhausted");
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toMatch(/no unused value|width/i);
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  it("names the occupied-candidate residual instead of blaming the pattern", async () => {
    // The one path with no `reason` to report: the engine DID infer a pattern,
    // and every candidate it derived is already in the index. The old warning
    // said Quadru could not infer a pattern, which is the opposite of what
    // happened, and the Sidekick instructions promised a `reason` that is not
    // there.
    stubSidekickSkuEntries(
      [
        row("TEA-001", { variant: "100g" }),
        row("TEA-002", { variant: "100g" }),
        row("TEA-003", { variant: "100g" }),
      ],
      // Every candidate the engine derives is already in the index.
      { occupied: (candidates) => candidates },
    );

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: "Tea",
      variantName: "100g",
    });

    expect(result.status).toBe("ok");
    expect(result.reason).toBeUndefined();
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toBe(
      "Quadru's inferred pattern produced only candidates that are already used in the indexed catalog.",
    );
    expect(sidekickResultNeedsRepair(result)).toBe(false);
  });

  it("labels stale data and does not claim a conclusive availability check", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        // Staleness is measured from the last FULL sweep (to-do.md P2-6.2):
        // per-product webhook patches say nothing about the rest of the shop.
        shopifyDataAt: new Date(Date.now() - 60 * 60 * 1_000),
        shopifySweptAt: new Date(Date.now() - 60 * 60 * 1_000),
      }) as never,
    );
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: "Tea",
      variantName: null,
    });

    // Best-effort on stale (owner directive): the engine still runs over the
    // rows the index holds, and the response qualifies rather than withholds.
    expect(result.status).toBe("stale");
    expect(result.recommendation).toMatchObject({ sku: "TEA-004" });
    // The availability check is honest about its basis: a stale snapshot can
    // only answer "not found in the snapshot", never "not found as of now".
    expect(result.availability).toMatchObject({
      result: "not_found_in_snapshot",
    });
    expect(result.freshness.shopify.fresh).toBe(false);
    expect(result.warning).toBe(
      "The Shopify index is stale, so the uniqueness check covers the snapshot, not changes made since. Verify in Shopify before assigning, or retry after the next refresh.",
    );
  });

  it("directs a Square-stale warning to Square", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareVerifiedAt: new Date(Date.now() - 60 * 60 * 1_000),
      }) as never,
    );
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: "Tea",
      variantName: null,
    });

    expect(result.status).toBe("stale");
    expect(result.freshness.shopify.fresh).toBe(true);
    expect(result.freshness.square.fresh).toBe(false);
    expect(result.warning).toBe(
      "The Square index is stale, so the uniqueness check covers the snapshot, not changes made since. Verify in Square before assigning, or retry after the next refresh.",
    );
  });

  it("directs a both-stale warning to Shopify and Square", async () => {
    const longAgo = new Date(Date.now() - 60 * 60 * 1_000);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifyDataAt: longAgo,
        shopifySweptAt: longAgo,
        squareVerifiedAt: longAgo,
      }) as never,
    );
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: "Tea",
      variantName: null,
    });

    expect(result.status).toBe("stale");
    expect(result.freshness.shopify.fresh).toBe(false);
    expect(result.freshness.square.fresh).toBe(false);
    expect(result.warning).toBe(
      "The Shopify and Square indexes are stale, so the uniqueness check covers the snapshot, not changes made since. Verify in Shopify and Square before assigning, or retry after the next refresh.",
    );
  });

  it("does not treat a connected but not-yet-indexed Square catalog as absent", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareComplete: false, squareDataAt: null }) as never,
    );
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: "Tea",
      variantName: null,
    });

    expect(result.status).toBe("insufficient_data");
    expect(result.recommendation).toBeUndefined();
    expect(result.freshness.square.connected).toBe(true);
    expect(result.freshness.square.complete).toBe(false);
  });

  it("keeps a largest-sample response bounded and fast", async () => {
    const rows = largeAsciiCatalog();
    stubSidekickSkuEntries(rows);
    const startedAt = performance.now();

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Large catalog product",
      productType: null,
      variantName: "Blue",
    });

    expect(performance.now() - startedAt).toBeLessThan(500);
    // Both guards, not one: bytes are the cheap outer ceiling and tokens are
    // the limit the platform actually enforces, and they disagree by a factor
    // of three between ASCII and CJK.
    expect(
      Buffer.byteLength(JSON.stringify(result), "utf8"),
    ).toBeLessThanOrEqual(SIDEKICK_RESPONSE_BYTE_LIMIT);
    expect(estimateTokens(JSON.stringify(result))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
    expect(result.catalog_rows_considered).toBe(2_500);
    expect(result.sample_truncated).toBe(false);
  });

  it("refuses to infer from a truncated 2,500-row sample", async () => {
    const rows = largeAsciiCatalog(2_501);
    stubSidekickSkuEntries(rows);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Large catalog product",
      productType: null,
      variantName: "Blue",
    });

    expect(result).toMatchObject({
      status: "insufficient_data",
      catalog_rows_considered: 2_500,
      sample_limit: 2_500,
      sample_truncated: true,
    });
    expect(result.recommendation).toBeUndefined();
    expect(result.warning).toMatch(/exceeds|outside/i);
    // No collision check: nothing was recommended to check.
    expect(prisma.sidekickSkuEntry.findMany).not.toHaveBeenCalled();
  });
});

describe("request-targeted retrieval (to-do.md \u00a78)", () => {
  const mixedCatalog = [
    row("108001", {
      name: "Jaipuri Assam Black",
      variant: "1 oz",
      category: "Loose Leaf",
    }),
    row("108002", {
      name: "Jaipuri Assam Black",
      variant: "2 oz",
      category: "Loose Leaf",
    }),
    row("108101", {
      name: "SML Mtn Black",
      variant: "1 oz",
      category: "loose leaf",
    }),
    row("108102", {
      name: "SML Mtn Black",
      variant: "2 oz",
      category: "loose leaf",
    }),
    row("905801", {
      name: "Greeting Card",
      variant: "1 pack",
      category: "Stationery",
    }),
    row("905802", {
      name: "Greeting Card",
      variant: "2 pack",
      category: "Stationery",
    }),
  ];

  function sampleQuery() {
    const calls = vi.mocked(prisma.sidekickSkuEntry.groupBy).mock.calls;
    return calls.find(
      (call) => (call[0] as { by: string[] }).by[0] === "normalizedSku",
    )?.[0] as { where: Record<string, unknown>; take: number } | undefined;
  }

  it("fetches only the selected categories, in every spelling the store uses", async () => {
    const result = await (async () => {
      stubSidekickSkuEntries(mixedCatalog);
      return getSidekickSkuRecommendation(SHOP, {
        productName: "Taiwanese black tea",
        productType: "Loose Leaf",
        variantName: "1 oz",
      });
    })();

    // Both spellings, or the "loose leaf" rows would silently fall out of a
    // scope that was just proven over them.
    expect(sampleQuery()?.where).toEqual({
      shop: SHOP,
      category: { in: ["Loose Leaf", "loose leaf"] },
    });
    expect(result.sample_scope).toBe("category");
    expect(result.catalog_rows_considered).toBe(4);
  });

  it("omits the category filter when nothing narrows the scope", async () => {
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jasmine pearls",
      productType: null,
      variantName: "100g",
    });

    // One label, so no family selection happens and the whole sample is the
    // scope. The response says so rather than implying a category sample.
    expect(sampleQuery()?.where).toEqual({ shop: SHOP });
    expect(result.sample_scope).toBe("catalog");
  });

  it("spends one budget slot on a SKU both platforms carry", async () => {
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-001", {
        source: "SQUARE",
        sourceId: "square-TEA-001",
        variant: "100g",
      }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "100g",
    });

    // Four rows, three SKUs. Before the SQL dedup the duplicate cost a slot of
    // the 2,500 the sample has, for every synced shop.
    expect(result.catalog_rows_considered).toBe(3);
    // Since the dedup moved into SQL these two fields count the same thing:
    // the sample IS one entry per distinct normalized SKU, so the second number
    // equals the sample length by construction, not by coincidence. The wire
    // field stays for the published Sidekick contract; the assertion says what
    // it now proves rather than implying an independent count.
    expect(result.distinct_skus_considered).toBe(
      result.catalog_rows_considered,
    );
  });

  it("drops metadata the two sources disagree on", async () => {
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g", category: "Tea" }),
      row("TEA-001", {
        source: "SQUARE",
        sourceId: "square-TEA-001",
        variant: "100g",
        category: "Drinks",
      }),
      row("TEA-002", { variant: "100g", category: "Tea" }),
      row("TEA-003", { variant: "100g", category: "Tea" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "100g",
    });

    // Shopify says Tea, Square says Drinks, so the row belongs to neither as
    // far as anything downstream is concerned. It keeps its SKU and loses the
    // category, rather than the aggregate quietly picking a winner.
    const rendered = JSON.stringify(result.evidence);
    expect(rendered).toContain("TEA-001");
    expect(rendered).not.toContain("Drinks");
  });

  it("treats two spellings of one category as agreement, not disagreement", async () => {
    // The same four SKUs on both platforms, spelled "Loose Leaf" by Shopify and
    // "loose leaf" by Square. Compared raw, min !== max, so the category nulled
    // — and because the scope filter selects ON the category, all four rows
    // fell out of the scope they belong to and the tool refused. The consumer
    // folds case before it does anything with this value, so a difference it
    // cannot see was never a disagreement.
    const paired = ["108001", "108002", "108101", "108102"].flatMap(
      (sku, index) => [
        row(sku, {
          name: `Jaipuri ${index < 2 ? "Assam" : "Nilgiri"}`,
          variant: index % 2 === 0 ? "1 oz" : "2 oz",
          category: "Loose Leaf",
        }),
        row(sku, {
          source: "SQUARE",
          sourceId: `square-${sku}`,
          name: `Jaipuri ${index < 2 ? "Assam" : "Nilgiri"}`,
          variant: index % 2 === 0 ? "1 oz" : "2 oz",
          category: "loose leaf",
        }),
      ],
    );
    stubSidekickSkuEntries([
      ...paired,
      row("905801", {
        name: "Greeting Card",
        variant: "1 pack",
        category: "Stationery",
      }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese oolong",
      productType: "Loose Leaf",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ok");
    expect(result.sample_scope).toBe("category");
    expect(result.recommendation?.sku).toBe("108201");
  });

  /** Labels that each carry ONE distinctive multi-char token, so a product type
   *  naming that token identifies exactly one of them. This is what makes the
   *  truncation guard testable: "Family 0".."Family 500" all tie on FAMILY (the
   *  single-digit tokens are dropped as too short), so that fixture refused for
   *  an unrelated reason and the guard could be deleted with every test still
   *  green. Here the scope WOULD be selected, and only the guard stops it. */
  function distinctLabelCatalog(count: number) {
    return Array.from({ length: count }, (_, index) => {
      // Two product families of two variants each per label: a 4-digit family
      // and a 2-digit variant suffix, which is a pattern the engine can
      // continue. A scope of one row refuses for want of evidence, and that
      // refusal would hide the difference this fixture exists to show. Labels
      // are ten family numbers apart so the next number after a label's own
      // two is free — adjacent labels would make every candidate occupied and
      // the response would carry no recommendation to assert on.
      const category = `Zone${String(index).padStart(4, "0")}`;
      return [
        ["Black", 1_000 + index * 10],
        ["Green", 1_000 + index * 10 + 1],
      ].flatMap(([name, family]) =>
        [
          ["01", "1 oz"],
          ["02", "2 oz"],
        ].map(([suffix, variant]) =>
          row(`${family}${suffix}`, {
            name: `Zone ${index} ${name}`,
            variant,
            category,
          }),
        ),
      );
    }).flat();
  }

  it("selects a scope from a label space it can read to the end", async () => {
    // The control for the test below: 500 labels of the same shape, one under
    // the ceiling, and the scope resolves. Without this the refusal at 501
    // would not be evidence that the CEILING is what refused.
    stubSidekickSkuEntries(distinctLabelCatalog(500));

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese oolong",
      productType: "Zone0003",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ok");
    expect(result.sample_scope).toBe("category");
    expect(result.recommendation?.sku).toBe("103201");
    expect(sampleQuery()?.where).toEqual({
      shop: SHOP,
      category: { in: ["Zone0003"] },
    });
  });

  it("refuses when the category label space is too large to read", async () => {
    // 501 labels: the +1 probe fires, so the decision would have been taken
    // from a label set we know is incomplete. It is not taken at all — even
    // though the product type names exactly one of them and the scope would
    // otherwise resolve, as the 500-label case above proves it does.
    stubSidekickSkuEntries(distinctLabelCatalog(501));

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese oolong",
      productType: "Zone0003",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ambiguous_scope");
    expect(result.reason).toBe("ambiguous_scope");
    expect(result.sample_scope).toBe("catalog");
    expect(sampleQuery()?.where).toEqual({ shop: SHOP });
  });

  it("still offers the likeliest labels when the label space overflowed", async () => {
    // The refusal above with the merchant's side of it: the decision refused
    // because it could not read every label, and the merchant is handed the
    // labels it DID read rather than nothing. Partial options beat none, and
    // the flag says the list is partial.
    //
    // This is also where the ranking earns its place. The scope rule never ran,
    // so a label CAN share a word with the product type here: "Dessert Cups
    // Retail" shares two, and it leads even though two other labels carry more
    // rows.
    // Every one of these carries more rows than any Zone label below, so the
    // label read returns all three before the +1 probe cuts the space off.
    const named: Array<[string, number]> = [
      ["Party Cups", 7],
      ["Dessert Cups Retail", 6],
      ["Frozen Dessert", 5],
    ];
    stubSidekickSkuEntries([
      ...named.flatMap(([label, count], shelf) =>
        Array.from({ length: count }, (_, index) =>
          row(`9${shelf}${String(index + 1).padStart(3, "0")}`, {
            name: `${label} item ${index + 1}`,
            variant: "1 oz",
            category: label,
          }),
        ),
      ),
      ...distinctLabelCatalog(500),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Panna cotta",
      productType: "Dessert Cups",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ambiguous_scope");
    expect(result.reason).toBe("ambiguous_scope");
    // Two shared words beat one; one shared word beats none; everything else
    // keeps the row-count order the label read returned it in.
    expect(result.store_categories?.slice(0, 3)).toEqual([
      "Dessert Cups Retail",
      "Party Cups",
      "Frozen Dessert",
    ]);
    expect(result.store_categories).toHaveLength(12);
    expect(result.store_categories?.slice(3)).toEqual(
      Array.from(
        { length: 9 },
        (_, index) => `Zone${String(index).padStart(4, "0")}`,
      ),
    );
    expect(result.store_categories_truncated).toBe(true);
  });

  it("does not spend a label slot on the rows that carry no label", async () => {
    // 500 real labels plus unlabelled rows. The label read groups by category,
    // and the NULL group is a group: without the `category: { not: null }`
    // filter this shop produced 501 groups, tripped the +1 probe, and refused
    // every recommendation over a label space that was never truncated.
    stubSidekickSkuEntries([
      ...distinctLabelCatalog(500),
      row("900000", { name: "Unlabelled", variant: "1 oz", category: null }),
      row("900001", { name: "Unlabelled", variant: "2 oz", category: null }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese oolong",
      productType: "Zone0003",
      variantName: "1 oz",
    });

    expect(result.status).toBe("ok");
    expect(result.reason).toBeUndefined();
    expect(result.sample_scope).toBe("category");
    expect(result.recommendation?.sku).toBe("103201");
  });

  it("keeps unlabelled rows out of the scope but inside an unscoped sample", async () => {
    stubSidekickSkuEntries([
      row("108001", { variant: "1 oz", category: null }),
      row("108002", { variant: "2 oz", category: null }),
      row("108101", { variant: "1 oz", category: "Loose Leaf" }),
      row("108102", { variant: "2 oz", category: "Loose Leaf" }),
    ]);

    const unscoped = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jade Rouge",
      productType: null,
      variantName: "1 oz",
    });
    // One label in the space (null is not a label), so nothing is selected and
    // every row — including the unlabelled ones — is in the sample.
    expect(unscoped.sample_scope).toBe("catalog");
    expect(unscoped.catalog_rows_considered).toBe(4);

    const scoped = await getSidekickSkuRecommendation(SHOP, {
      productName: "Jade Rouge",
      productType: "Loose Leaf",
      variantName: "1 oz",
    });
    // A row with no label cannot be shown to belong to the selected family, so
    // it is excluded rather than assumed in.
    expect(scoped.sample_scope).toBe("category");
    expect(scoped.catalog_rows_considered).toBe(2);
  });
});

describe("shape-aware fitters", () => {
  /** ASCII, so one character is one estimated token and the sizes below are
   *  readable as themselves. */
  function filler(tokens: number): string {
    return "x".repeat(tokens);
  }

  function evidenceOf(size: number) {
    return {
      total_skus: 40,
      category_examples: [filler(size)],
      similar_name_examples: [filler(size)],
      neighboring_code_examples: [filler(size)],
      other_examples: [filler(size)],
    };
  }

  function recommendationOf(skuTokens: number, alternates: number) {
    return {
      sku: filler(skuTokens),
      convention: "A fixture convention.",
      confidence: "high" as const,
      alternates: Array.from({ length: alternates }, () => filler(skuTokens)),
    };
  }

  it("empties the example arrays and says the digest was trimmed", async () => {
    // Over the limit on the examples alone, and under it once they go. The
    // counts and the rule that were derived from them stay.
    const fitted = fitRecommendationResponse({
      status: "ok",
      evidence: evidenceOf(1_200),
      recommendation: recommendationOf(20, 3),
    });

    expect(fitted.evidence).toMatchObject({
      total_skus: 40,
      category_examples: [],
      similar_name_examples: [],
      neighboring_code_examples: [],
      other_examples: [],
      truncated: true,
    });
    expect(fitted.recommendation.alternates).toHaveLength(3);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("drops the whole digest when emptying its arrays is not enough", async () => {
    // The digest's non-array fields are themselves over the limit, so stage one
    // reduces the response and still leaves it too big. A fitter that checked
    // once and returned would ship this.
    const fitted = fitRecommendationResponse({
      status: "ok",
      evidence: { ...evidenceOf(50), notes: filler(3_800) },
      recommendation: recommendationOf(20, 3),
    });

    expect(fitted.evidence).toBeUndefined();
    expect(fitted.recommendation.alternates).toHaveLength(3);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("trims the alternates once the digest is gone and it still does not fit", async () => {
    // Three stages in one call: examples emptied, digest dropped, alternates
    // cleared. The recommended SKU itself is never shortened — a truncated SKU
    // is a different SKU — so this is the last thing there is to give.
    const fitted = fitRecommendationResponse({
      status: "ok",
      evidence: evidenceOf(400),
      recommendation: recommendationOf(1_100, 3),
    });

    expect(fitted.evidence).toBeUndefined();
    expect(fitted.recommendation.alternates).toEqual([]);
    expect(fitted.recommendation.sku).toHaveLength(1_100);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("gives up the evidence before the categories a refusal offers", async () => {
    // On a refusal the labels ARE the answer: the merchant picks one and asks
    // again. The evidence is calibration next to that, so it goes first.
    const fitted = fitRecommendationResponse({
      status: "ambiguous_scope",
      reason: "ambiguous_scope",
      evidence: evidenceOf(1_200),
      store_categories: ["Tea", "Stationery"],
      store_categories_truncated: false,
    });

    expect(fitted.evidence).toMatchObject({ truncated: true });
    expect(fitted.store_categories).toEqual(["Tea", "Stationery"]);
    expect(fitted.store_categories_truncated).toBe(false);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("pops trailing categories once the evidence is gone, and says it did", async () => {
    // The ranking already put the likeliest labels in front, so the tail is
    // what a shrinking response can most afford to lose.
    const fitted = fitRecommendationResponse({
      status: "ambiguous_scope",
      reason: "ambiguous_scope",
      evidence: evidenceOf(10),
      store_categories: Array.from({ length: 4 }, () => filler(1_000)),
      store_categories_truncated: false,
    });

    expect(fitted.evidence).toBeUndefined();
    expect(fitted.store_categories?.length).toBeLessThan(4);
    expect(fitted.store_categories?.length).toBeGreaterThan(0);
    // The merchant is now choosing from a shorter list than the one the read
    // model built, and a list that does not say so reads as the whole store.
    expect(fitted.store_categories_truncated).toBe(true);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("drops a single category too large to send rather than shipping it", async () => {
    // One label left and still over the limit. A one-item list is not a choice,
    // so the field goes rather than claiming the store has one category.
    const fitted = fitRecommendationResponse({
      status: "ambiguous_scope",
      reason: "ambiguous_scope",
      store_categories: [filler(5_000)],
      store_categories_truncated: true,
    });

    expect(fitted.store_categories).toBeUndefined();
    expect(fitted.store_categories_truncated).toBeUndefined();
  });

  it("returns a response it cannot fit rather than looping forever", async () => {
    // One SKU no producer may shorten, and nothing else to give. The route's
    // gate is the terminal backstop for this, not the fitter.
    const oversized = {
      status: "ok",
      recommendation: { sku: filler(5_000), alternates: [] },
    };

    expect(fitRecommendationResponse(oversized)).toEqual(oversized);
  });

  it("pops trailing lookup matches until the response fits", async () => {
    const fitted = fitLookupResponse({
      status: "ok",
      matches: Array.from({ length: 20 }, (_, index) => ({
        sku: `TEA-${index}`,
        name: filler(400),
      })),
      truncated: false,
    });

    expect(fitted.matches.length).toBeLessThan(20);
    expect(fitted.matches.length).toBeGreaterThan(0);
    expect(fitted.truncated).toBe(true);
    expect(estimateTokens(JSON.stringify(fitted))).toBeLessThan(
      SIDEKICK_RESPONSE_TOKEN_LIMIT,
    );
  });

  it("leaves a fitting lookup response alone", async () => {
    const response = {
      status: "ok",
      matches: [{ sku: "TEA-001", name: "Tea" }],
      truncated: false,
    };

    expect(fitLookupResponse(response)).toEqual(response);
  });
});

describe("NFKC-aligned SKU normalization", () => {
  it("folds a SKU the way the recommendation engine folds catalog text", () => {
    // Full-width Latin and a ligature: the engine has always folded these, and
    // the stored form did not, so a candidate derived from folded text was
    // checked against unfolded rows.
    expect(normalizeSidekickSku("\uff34\uff25\uff21-\uff10\uff10\uff11")).toBe(
      "TEA-001",
    );
    expect(normalizeSidekickSku(" \ufb01ne-1 ")).toBe("FINE-1");
    expect(normalizeSidekickSku("  ")).toBeNull();
  });

  it("collision-checks both stored forms of every candidate", async () => {
    // Rows written before the alignment hold the old form, and the sweep only
    // rewrites them on its next pass. Asking for both forms costs at most twice
    // as many IN values on one indexed query, so the window never has to be
    // raced. For an ASCII candidate the two forms coincide and the probe is
    // exactly the old one — the duplicate is dropped, not sent twice.
    const probed: string[][] = [];
    stubSidekickSkuEntries(
      [
        row("TEA-001", { variant: "100g" }),
        row("TEA-002", { variant: "100g" }),
        row("TEA-003", { variant: "100g" }),
      ],
      {
        occupied: (candidates) => {
          probed.push(candidates);
          return [];
        },
      },
    );

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "100g",
    });

    expect(result.recommendation?.sku).toBe("TEA-004");
    expect(probed).toHaveLength(1);
    expect(probed[0]).toContain("TEA-004");
    expect(new Set(probed[0]).size).toBe(probed[0].length);
  });

  it("never recommends a SKU the sample holds in a full-width spelling", async () => {
    // The end-to-end shape of the same defect: TEA-004 is taken, but the index
    // spells it in full-width characters. Both normalizers now fold it, so the
    // candidate is recognized as occupied instead of handed out twice.
    stubSidekickSkuEntries([
      row("TEA-001", { variant: "100g" }),
      row("TEA-002", { variant: "100g" }),
      row("TEA-003", { variant: "100g" }),
      row("\uff34\uff25\uff21-\uff10\uff10\uff14", { variant: "100g" }),
    ]);

    const result = await getSidekickSkuRecommendation(SHOP, {
      productName: "Taiwanese black tea",
      productType: "Tea",
      variantName: "100g",
    });

    expect(result.recommendation?.sku).toBe("TEA-005");
  });
});

describe("response budgets under hostile text", () => {
  const catalogs = {
    ASCII: largeAsciiCatalog,
    CJK: largeCjkCatalog,
    emoji: largeEmojiCatalog,
    "high-entropy": largeHighEntropyCatalog,
  };

  for (const [label, build] of Object.entries(catalogs)) {
    it(`keeps a 2,500-row ${label} catalog under both response limits`, async () => {
      stubSidekickSkuEntries(build());

      const result = await getSidekickSkuRecommendation(SHOP, {
        productName: "New product",
        productType: null,
        variantName: null,
      });

      const serialized = JSON.stringify(result);
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
        SIDEKICK_RESPONSE_BYTE_LIMIT,
      );
      expect(estimateTokens(serialized)).toBeLessThan(
        SIDEKICK_RESPONSE_TOKEN_LIMIT,
      );
    });
  }
});

describe("Sidekick degradation and other reads", () => {
  it("returns a fallback before the configured deadline", async () => {
    const startedAt = performance.now();
    const fallback = { status: "temporarily_unavailable" as const };
    const result = await withinSidekickDeadline(
      () => new Promise<never>(() => undefined),
      fallback,
      20,
    );
    expect(result).toEqual(fallback);
    expect(performance.now() - startedAt).toBeLessThan(150);
  });

  it("bounds exact lookup output and reports truncation", async () => {
    stubSidekickSkuEntries(
      Array.from({ length: 21 }, (_, index) =>
        row("DUPLICATE", { sourceId: `v-${index}` }),
      ) as never,
    );
    const result = await getSidekickSkuLookup(SHOP, "duplicate");
    expect(result.found).toBe(true);
    expect(result.matches).toHaveLength(20);
    expect(result.truncated).toBe(true);
  });

  it("does not return found: false for an incomplete lookup snapshot", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareComplete: false, squareDataAt: null }) as never,
    );
    stubSidekickSkuEntries([]);

    const result = await getSidekickSkuLookup(SHOP, "MISSING");

    expect(result).not.toHaveProperty("found");
    expect(result.availability.result).toBe("not_found_in_snapshot");
  });

  it("returns persisted overview counts with an as-of status", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        catalogCounts: {
          all: 10,
          synced: 7,
          needs_review: 1,
          shopify_only: 1,
          square_only: 1,
        },
        catalogCountsDataAt: new Date(),
      }) as never,
    );
    const result = await getSidekickCatalogOverview(SHOP);
    expect(result.status).toBe("ok");
    expect(result.counts?.all).toBe(10);
  });
});

// Verified on the owner's own store. squareDataAt carries
// SquareConnection.catalogSyncedAt, which is Square's OWN latest_time: the
// newest catalog CHANGE, not the last successful sync. Measuring staleness from
// it told a merchant whose Square catalog had not been EDITED since July 20
// that Square was stale, and went on telling them so through every successful
// delta and full refresh afterwards, because nothing but a merchant editing
// their catalog can move that timestamp. Freshness now measures the
// VERIFICATION clock, the way the Shopify half has always measured
// shopifySweptAt.
describe("Square freshness measures verification, not the last catalog edit", () => {
  // Long enough ago that the old clock calls it stale several times over.
  const LAST_EDITED = new Date("2026-07-20T09:00:00Z");

  it("reports a quiet catalog as fresh when a refresh confirmed it minutes ago", async () => {
    const confirmedAt = new Date(Date.now() - 60 * 1_000);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: LAST_EDITED,
        squareVerifiedAt: confirmedAt,
      }) as never,
    );
    stubSidekickSkuEntries([row("TEA-001")]);

    const result = await getSidekickSkuLookup(SHOP, "TEA-001");

    expect(result.status).toBe("ok");
    expect(result.availability.square.fresh).toBe(true);
    // `as_of` stays the DATA clock: how old the Square data behind the index
    // is, which is a real and separate thing for the model to disclose. Only
    // `fresh` moved to the verification clock, and `verified_at` is the value
    // it now reads.
    expect(result.availability.square.as_of).toBe(LAST_EDITED.toISOString());
    expect(result.availability.square.verified_at).toBe(
      confirmedAt.toISOString(),
    );
  });

  it("still reports stale when the last confirmation is itself old", async () => {
    // The clock is a clock, not a way to always answer "fresh": a shop whose
    // refreshes stopped an hour ago is stale even though its catalog was edited
    // a moment ago.
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: new Date(),
        squareVerifiedAt: new Date(Date.now() - 60 * 60 * 1_000),
      }) as never,
    );
    stubSidekickSkuEntries([row("TEA-001")]);

    const result = await getSidekickSkuLookup(SHOP, "TEA-001");

    expect(result.status).toBe("stale");
    expect(result.availability.square.fresh).toBe(false);
  });

  it("leaves a row written before the split measuring exactly what it did before", async () => {
    // No squareVerifiedAt, which is every row in production until its shop's
    // next refresh, so the fallback measures squareDataAt: the pre-fix
    // behaviour, bug included. Degrading to the old answer is the point, since
    // the alternative is calling a never-verified index fresh.
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: LAST_EDITED, squareVerifiedAt: null }) as never,
    );
    stubSidekickSkuEntries([row("TEA-001")]);

    const stale = await getSidekickSkuLookup(SHOP, "TEA-001");

    expect(stale.status).toBe("stale");
    expect(stale.availability.square.fresh).toBe(false);
    expect(stale.availability.square).not.toHaveProperty("verified_at");

    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: new Date(), squareVerifiedAt: null }) as never,
    );

    const fresh = await getSidekickSkuLookup(SHOP, "TEA-001");

    expect(fresh.status).toBe("ok");
    expect(fresh.availability.square.fresh).toBe(true);
  });

  it("says nothing about a verification clock for a shop with no Square", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareConnected: false,
        squareComplete: false,
        squareDataAt: null,
        squareVerifiedAt: null,
      }) as never,
    );
    stubSidekickSkuEntries([row("TEA-001")]);

    const result = await getSidekickSkuLookup(SHOP, "TEA-001");

    expect(result.status).toBe("ok");
    expect(result.availability.square.connected).toBe(false);
    expect(result.availability.square).not.toHaveProperty("verified_at");
  });
});

// The page-load path must reach the durable queue, never the Admin API
// (to-do.md P2-8.3). queueSidekickShopifyIndexRebuild takes no admin client at
// all, so these assert the queue side: fresh index → no queue write, stale or
// missing index → exactly one CATALOG_REBUILD, and an in-flight rebuild absorbs
// every further page load instead of stacking crawls.
describe("queueSidekickShopifyIndexRebuild (P2-8.3)", () => {
  it("does not touch the queue when the persisted index is fresh", async () => {
    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.syncJob.findFirst).not.toHaveBeenCalled();
    expect(prisma.syncJob.create).not.toHaveBeenCalled();
  });

  it("queues a durable rebuild when no Shopify index exists yet", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(null);

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.syncJob.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.syncJob.create).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ type: "CATALOG_REBUILD", shop: SHOP }),
      }),
    );
  });

  it("queues a durable rebuild when the index is complete but stale", async () => {
    const longAgo = new Date(Date.now() - 60 * 60 * 1_000);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ shopifyDataAt: longAgo, shopifySweptAt: longAgo }) as never,
    );

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.syncJob.create).toHaveBeenCalledTimes(1);
  });

  it("reuses the rebuild already in flight instead of queuing a second crawl", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.syncJob.findFirst).mockResolvedValue({
      id: "job-1",
      type: "CATALOG_REBUILD",
      shop: SHOP,
      idempotencyKey: "catalog-rebuild:1",
      status: "PROCESSING",
    } as never);

    await queueSidekickShopifyIndexRebuild(SHOP);
    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.syncJob.create).not.toHaveBeenCalled();
  });

  // The cooldown is AGE-based, never completeness-based, and this is why.
  // sweepShopifyVariants stops at SWEEP_MAX_PAGES x SWEEP_PAGE_SIZE variants
  // (SWEEP_VARIANT_CEILING) and reports partial past that, which
  // replaceSidekickShopifyIndex turns into shopifyComplete: false. For a shop
  // above that ceiling the flag is false on every sweep it will ever run, so a
  // completeness-gated short-circuit can never fire and every embedded page
  // load enqueues another whole-catalog crawl, the exact flooding the durable
  // job exists to prevent, and re-crawling immediately would not have made the
  // index any less partial.
  it("does not re-queue on every page load for a shop whose index can never be complete", async () => {
    const justSwept = new Date(Date.now() - 60 * 1_000);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifyComplete: false,
        shopifyDataAt: justSwept,
        shopifySweptAt: justSwept,
      }) as never,
    );

    // Three page loads in the same minute, as a merchant clicking around the
    // embedded app produces.
    await queueSidekickShopifyIndexRebuild(SHOP);
    await queueSidekickShopifyIndexRebuild(SHOP);
    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.sidekickReadState.findUnique).toHaveBeenCalledTimes(3);
    expect(prisma.syncJob.findFirst).not.toHaveBeenCalled();
    expect(prisma.syncJob.create).not.toHaveBeenCalled();
  });

  it("still queues for a permanently incomplete index once its sweep goes stale", async () => {
    // The other half of the same rule: age, not completeness, is what decides.
    // A shop above the ceiling must still get re-swept on the normal cadence.
    const longAgo = new Date(Date.now() - 60 * 60 * 1_000);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifyComplete: false,
        shopifyDataAt: longAgo,
        shopifySweptAt: longAgo,
      }) as never,
    );

    await queueSidekickShopifyIndexRebuild(SHOP);

    expect(prisma.syncJob.create).toHaveBeenCalledTimes(1);
  });

  it("swallows a queue failure so a page load never fails on it", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockRejectedValue(
      new Error("database is down"),
    );
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(
      queueSidekickShopifyIndexRebuild(SHOP),
    ).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("Sidekick index writes", () => {
  it("scopes a Shopify snapshot replacement to one shop", async () => {
    await replaceSidekickShopifyIndex(SHOP, {
      variants: [
        {
          variantId: "gid://shopify/ProductVariant/1",
          variantTitle: "100g",
          sku: "TEA-001",
          priceCents: 1200,
          inventoryQuantity: 5,
          productId: "gid://shopify/Product/1",
          productTitle: "Tea",
          productStatus: "ACTIVE",
          productType: "Tea",
          productTotalInventory: 5,
          productCreatedAtMs: Date.now(),
          productUpdatedAtMs: Date.now(),
          variantImageUrl: null,
          productImageUrl: null,
        },
      ],
      shopCurrency: "USD",
      partial: false,
    });

    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, source: "SHOPIFY" },
    });
    // The sweep is staged off to the side (to-do.md P2-10.4), then flipped into
    // the live index by the server-side INSERT ... SELECT.
    expect(prisma.sidekickStage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ shop: SHOP, normalizedSku: "TEA-001" }),
        ],
      }),
    );
    expect(prisma.$executeRaw).toHaveBeenCalled();
    // The staged generation is GC'd after the flip.
    expect(prisma.sidekickStage.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, source: "SHOPIFY", generation: expect.any(String) },
    });
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it("gives the flip an explicit budget instead of Prisma's 5s default", async () => {
    // Why this matters more than one failed rebuild (to-do.md P2-10.5): the
    // flip does an advisory lock, two reads, a whole-shop deleteMany, an
    // INSERT ... SELECT of up to SWEEP_VARIANT_CEILING staged rows, a second
    // deleteMany, batched carry-forward inserts, a revision deleteMany and an
    // upsert. Past Prisma's 5,000 ms default that is a P2028, the rebuild job
    // retries the FULL SWEEP_MAX_PAGES crawl up to its attempt limit,
    // dead-letters, and, because shopifySweptAt never advanced, the next page
    // load enqueues the whole crawl again. Forever.
    await replaceSidekickShopifyIndex(SHOP, {
      variants: [],
      shopCurrency: "USD",
      partial: false,
    });

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_FLIP_TIMEOUT_MS,
      maxWait: SIDEKICK_FLIP_MAX_WAIT_MS,
    });
    // Comfortably past the default it replaces...
    expect(SIDEKICK_FLIP_TIMEOUT_MS).toBeGreaterThan(5_000);
    // ...and under the 60s statement_timeout the production DATABASE_URL
    // carries (to-do.md V9.5), so the aggregate bound is the app's own and
    // trips as a catchable P2028 rather than racing Postgres' per-statement
    // 57014. The TIGHTER bound on this number is the 30s lock_timeout from the
    // same connection string, which is what actually cancels a waiter blocked on
    // pg_advisory_xact_lock; it is asserted against the declared constant in
    // tests/prisma-transaction-budget.test.ts, which does not mock db.server.
    expect(SIDEKICK_FLIP_TIMEOUT_MS).toBeLessThan(60_000);
    // Longer than Prisma's 2s default: losing a whole-store crawl to a
    // transient pool spike is the expensive outcome here.
    expect(SIDEKICK_FLIP_MAX_WAIT_MS).toBeGreaterThan(2_000);
  });

  it("stages the whole sweep before the flip transaction opens", async () => {
    // SWEEP_VARIANT_CEILING / STAGE_BATCH_SIZE sequential createMany round trips
    // at a full sweep, ~10 today. Inside the flip they would
    // burn SIDEKICK_FLIP_TIMEOUT_MS and hold the per-shop writer lock, which
    // every queued webhook patch waits behind.
    await replaceSidekickShopifyIndex(SHOP, {
      variants: [sweepRow({ sku: "TEA-001" })],
      shopCurrency: "USD",
      partial: false,
    });

    const staged = vi.mocked(prisma.sidekickStage.createMany).mock
      .invocationCallOrder[0];
    const flipped = vi.mocked(prisma.$transaction).mock.invocationCallOrder[0];
    expect(staged).toBeLessThan(flipped);
  });

  it("reports how long the stage and the flip took, so the budget can stop being a guess", async () => {
    const timing = await replaceSidekickShopifyIndex(SHOP, {
      variants: [sweepRow({ sku: "TEA-001" })],
      shopCurrency: "USD",
      partial: false,
    });

    expect(timing.stageMs).toBeGreaterThanOrEqual(0);
    expect(timing.flipMs).toBeGreaterThanOrEqual(0);
  });

  it("measures flipMs over the transaction alone, not the stage cleanup that follows it", async () => {
    // The point of flipMs is to say whether the flip fits
    // SIDEKICK_FLIP_TIMEOUT_MS, and the timeout bounds the TRANSACTION. The
    // finally block afterwards runs discardStage, a whole DELETE of up to
    // SWEEP_VARIANT_CEILING stage rows, which the timeout does not bound and
    // which holds no writer lock. Folding it in would over-report the flip and
    // argue for raising a budget that was never the constraint.
    //
    // A synthetic clock rather than real sleeps, so the boundary is exact: every
    // tick is attributable to one named step.
    let clockMs = 0;
    const nowSpy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => clockMs);
    const runTransaction = vi
      .mocked(prisma.$transaction)
      .getMockImplementation();
    vi.mocked(prisma.$transaction).mockImplementation((async (
      ...args: unknown[]
    ) => {
      clockMs += 7;
      return runTransaction?.(
        ...(args as Parameters<NonNullable<typeof runTransaction>>),
      );
    }) as never);
    // discardStage (and the orphan sweep before staging) go through here.
    vi.mocked(prisma.sidekickStage.deleteMany).mockImplementation((async () => {
      clockMs += 5_000;
      return { count: 0 };
    }) as never);

    try {
      const timing = await replaceSidekickShopifyIndex(SHOP, {
        variants: [sweepRow({ sku: "TEA-001" })],
        shopCurrency: "USD",
        partial: false,
      });

      expect(timing.flipMs).toBe(7);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("reports flipMs for a flip that ABORTED, which is the case the field exists for", async () => {
    // to-do.md P2-10.5. flipMs used to be assigned on the success path only, next
    // to `let flipMs = 0`, so the one outcome the number was added to describe
    // reported zero: the flip exceeds SIDEKICK_FLIP_TIMEOUT_MS, P2028 propagates,
    // the job retries and dead-letters, CATALOG_REBUILD_FAILURE_COOLDOWN_MS parks
    // the shop for an hour. Zero is not merely a missing measurement, it is the
    // most REASSURING value the field can take, so the log argued the budget was
    // ample on precisely the rebuild that proved it was not.
    //
    // The synthetic clock makes the boundary exact rather than "greater than
    // zero": the number has to be the flip's own span, not the discardStage that
    // follows it in the same finally.
    let clockMs = 0;
    const nowSpy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => clockMs);
    const overrun = new Error(
      "Transaction API error: Transaction already closed",
    );
    vi.mocked(prisma.$transaction).mockImplementation((async () => {
      clockMs += SIDEKICK_FLIP_TIMEOUT_MS;
      throw overrun;
    }) as never);
    vi.mocked(prisma.sidekickStage.deleteMany).mockImplementation((async () => {
      clockMs += 5_000;
      return { count: 0 };
    }) as never);

    const timings: { stageMs: number; flipMs: number }[] = [];
    try {
      await expect(
        replaceSidekickShopifyIndex(
          SHOP,
          {
            variants: [sweepRow({ sku: "TEA-001" })],
            shopCurrency: "USD",
            partial: false,
          },
          new Date(),
          (timing) => timings.push(timing),
        ),
        // MUST STILL THROW: the durable queue's retry and dead-letter behaviour
        // is driven by this, and measuring must not swallow the failure.
      ).rejects.toThrow(overrun);
    } finally {
      nowSpy.mockRestore();
    }

    // At-least-the-budget, and not the extra 5,000 the stage cleanup costs.
    expect(timings).toHaveLength(1);
    expect(timings[0].flipMs).toBe(SIDEKICK_FLIP_TIMEOUT_MS);
  });

  it("does not recreate Shopify data after the shop session was removed", async () => {
    vi.mocked(prisma.session.findFirst).mockResolvedValue(null);

    await replaceSidekickShopifyIndex(SHOP, {
      variants: [],
      shopCurrency: "USD",
      partial: false,
    });

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("does not let an older Shopify sweep overwrite a newer sweep", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ shopifySweptAt: new Date("2026-07-23T12:00:00Z") }) as never,
    );

    await replaceSidekickShopifyIndex(
      SHOP,
      { variants: [], shopCurrency: "USD", partial: false },
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  // to-do.md P2-6.2. A per-product webhook is not an alternative to a whole
  // sweep: dropping the sweep because one product moved left a busy shop's
  // index permanently incomplete (every sweep loses to the next webhook).
  it("publishes an older sweep but carries forward products patched after its snapshot", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
        shopifyDataAt: new Date("2026-07-23T12:00:00Z"),
      }) as never,
    );
    vi.mocked(prisma.sidekickProductRevision.findMany).mockResolvedValue([
      { parentId: "gid://shopify/Product/patched" },
    ] as never);
    vi.mocked(prisma.sidekickSkuEntry.findMany).mockResolvedValue([
      {
        sourceId: "gid://shopify/ProductVariant/patched",
        parentId: "gid://shopify/Product/patched",
        sku: "WEBHOOK-001",
        normalizedSku: "WEBHOOK-001",
        name: "Patched",
        variant: "100g",
        category: null,
        status: "ACTIVE",
        inventory: 1,
        priceCents: 100,
        currency: null,
      },
    ] as never);

    await replaceSidekickShopifyIndex(
      SHOP,
      {
        variants: [
          sweepRow({ sku: "SWEEP-001", productId: "gid://shopify/Product/1" }),
          sweepRow({
            sku: "STALE-001",
            variantId: "gid://shopify/ProductVariant/patched",
            productId: "gid://shopify/Product/patched",
          }),
        ],
        shopCurrency: "USD",
        partial: false,
      },
      new Date("2026-07-23T11:00:00Z"),
    );

    // The whole sweep is staged, then flipped in by INSERT ... SELECT
    // (to-do.md P2-10.4).
    const staged = vi
      .mocked(prisma.sidekickStage.createMany)
      .mock.calls.flatMap((call) => (call[0] as { data: unknown[] }).data)
      .map((entry) => (entry as { normalizedSku: string }).normalizedSku);
    expect(staged).toEqual(["SWEEP-001", "STALE-001"]);
    expect(prisma.$executeRaw).toHaveBeenCalled();
    // The sweep's own copy of the product a newer webhook owns is dropped from
    // the flipped rows, and the webhook truth is carried forward on top — the
    // split fence, recomputed at flip time across the stage window.
    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        parentId: { in: ["gid://shopify/Product/patched"] },
      },
    });
    const carried = vi
      .mocked(prisma.sidekickSkuEntry.createMany)
      .mock.calls.flatMap((call) => (call[0] as { data: unknown[] }).data)
      .map((entry) => (entry as { normalizedSku: string }).normalizedSku);
    expect(carried).toEqual(["WEBHOOK-001"]);
    expect(prisma.sidekickProductRevision.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        dataAt: { lte: new Date("2026-07-23T11:00:00Z") },
      },
    });
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          shopifyComplete: true,
          shopifySweptAt: new Date("2026-07-23T11:00:00Z"),
          // Never dragged back to the sweep's older snapshot.
          shopifyDataAt: new Date("2026-07-23T12:00:00Z"),
        }),
      }),
    );
  });

  it("keeps the index incomplete when an unapplied change is newer than the sweep", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
        shopifyIncompleteAt: new Date("2026-07-23T12:00:00Z"),
        shopifyComplete: false,
      }) as never,
    );

    await replaceSidekickShopifyIndex(
      SHOP,
      { variants: [], shopCurrency: "USD", partial: false },
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ shopifyComplete: false }),
      }),
    );
  });

  it("applies a webhook patch that no newer sweep or revision supersedes", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
        shopifyDataAt: new Date("2026-07-23T10:00:00Z"),
      }) as never,
    );

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "PATCH-001" })],
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        parentId: "gid://shopify/Product/1",
      },
    });
    expect(prisma.sidekickProductRevision.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { dataAt: new Date("2026-07-23T11:00:00Z") },
      }),
    );
    // A patch is authoritative for its own product, so it no longer has to
    // demote the whole index to "incomplete".
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { shopifyDataAt: new Date("2026-07-23T11:00:00Z") },
      }),
    );
  });

  it("runs an INLINE patch on its own short budget instead of the worker one", async () => {
    // to-do.md P2-10.5. WHY THE INLINE PATH MUST NOT GET THE WORKER BUDGET.
    //
    // This transaction blocks on the shop's SHOPIFY advisory lock, which an
    // index flip can be holding. On a 5s budget the waiter gives up and RELEASES
    // its pooled connection; on the worker's 55s it holds one for the whole wait
    // instead. DATABASE_URL carries no pool parameters, so Prisma's pool is
    // num_physical_cpus * 2 + 1, about five on the 2-vCPU single-process box,
    // and a handful of concurrent products/update deliveries for one shop during
    // one flip can pin what is left. At that point EVERY other transaction in
    // the process fails its own maxWait: page loads, the /readyz database check,
    // the inbox drain. That is app-wide, against a webhook whose failure the
    // route already swallows by design and which the durable drain re-applies.
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
      }) as never,
    );

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "INLINE-001" })],
      new Date("2026-07-23T11:00:00Z"),
      "inline",
    );

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_INLINE_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_INLINE_WRITE_MAX_WAIT_MS,
    });
  });

  it("gives a WORKER patch the long budget explicitly", async () => {
    // The other half of the same decision, and the one that is easy to break by
    // "simplifying" both callers onto one path. The durable drain has nothing
    // waiting on an HTTP response, the delivery is already persisted, and giving
    // up burns a bounded inbox attempt and can dead-letter the delivery
    // outright, leaving the index stale or resurrecting a deleted product. This
    // is the waiter that must genuinely sit out a flip.
    //
    // It says so EXPLICITLY rather than inheriting it. The client default used to
    // be the long budget, which made this call site correct by accident and every
    // other optionless transaction in the app wrong by accident, including two
    // detached per-page-load writers holding one of five pooled connections for
    // 55 seconds. Asking for the long budget here is what lets the default be
    // short (see tests/prisma-transaction-budget.test.ts).
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
      }) as never,
    );

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "WORKER-001" })],
      new Date("2026-07-23T11:00:00Z"),
      "worker",
    );

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
    });
  });

  it("defaults an unspecified write path to the long budget, not the short one", async () => {
    // Direction of the default matters: a new call site that has not thought
    // about which path it is on should get the SAFE budget and wait, not the one
    // that fails fast. Opting DOWN to "inline" is the deliberate act.
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
      }) as never,
    );

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "DEFAULT-001" })],
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_WORKER_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_WORKER_WRITE_MAX_WAIT_MS,
    });
  });

  it("drops a webhook patch older than this product's applied revision", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T09:00:00Z"),
      }) as never,
    );
    vi.mocked(prisma.sidekickProductRevision.findUnique).mockResolvedValue({
      dataAt: new Date("2026-07-23T12:00:00Z"),
    } as never);

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "OLD-001" })],
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("drops a webhook patch a newer full sweep already covered", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T12:00:00Z"),
      }) as never,
    );

    await patchSidekickShopifyProduct(
      SHOP,
      [sweepRow({ sku: "OLD-001" })],
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("records a deleted product's revision so an in-flight sweep cannot resurrect it", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        shopifySweptAt: new Date("2026-07-23T10:00:00Z"),
      }) as never,
    );

    await deleteSidekickShopifyProducts(
      SHOP,
      ["gid://shopify/Product/1"],
      new Date("2026-07-23T11:00:00Z"),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        parentId: { in: ["gid://shopify/Product/1"] },
      },
    });
    expect(prisma.sidekickProductRevision.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: {
          shop: SHOP,
          source: "SHOPIFY",
          parentId: "gid://shopify/Product/1",
          dataAt: new Date("2026-07-23T11:00:00Z"),
        },
      }),
    );
  });

  it("serializes catalog-count writes on the shop's own lock", async () => {
    await persistSidekickCatalogCounts(
      SHOP,
      { all: 1, synced: 1, needs_review: 0, shopify_only: 0, square_only: 0 },
      new Date("2026-07-23T11:00:00Z"),
    );

    const lockKeys = vi
      .mocked(prisma.$queryRaw)
      .mock.calls.flatMap((call) => call.slice(1));
    expect(lockKeys).toContain(`sidekick:COUNTS:${SHOP}`);
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalled();
  });

  it("gives the catalog-count write a named short budget rather than the client default", async () => {
    // The lock above is BLOCKING, so this transaction needs a number of its own
    // (to-do.md retired item: advisory-lock budgets). It is deliberately equal
    // to the client default today: what
    // was wrong was inheriting it silently, because the bound on a blocking
    // advisory lock must not move the day that default moves for an unrelated
    // reason. The lock-key/budget PAIRING is asserted against the real client in
    // tests/prisma-transaction-budget.test.ts.
    await persistSidekickCatalogCounts(SHOP, { all: 1 });

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_COUNTS_WRITE_TIMEOUT_MS,
      maxWait: SIDEKICK_COUNTS_WRITE_MAX_WAIT_MS,
    });
  });

  it("gives the SQUARE flip the holder budget, the same as the Shopify one", async () => {
    // attemptSidekickSquareRebuild is the HOLDER of sidekick:SQUARE:<shop> and
    // the same shape as the Shopify flip: a whole-shop deleteMany plus a
    // server-side INSERT ... SELECT of the staged generation. It had no budget
    // assertion of its own, which is how it could have been left on the client
    // default when that default was inverted — the failure would have been a
    // Square rebuild that P2028s on any store big enough to need one.
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T12:00:00Z"));

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SIDEKICK_FLIP_TIMEOUT_MS,
      maxWait: SIDEKICK_FLIP_MAX_WAIT_MS,
    });
  });

  it("drops a Square rebuild whose connection changed while rows were loading", async () => {
    vi.mocked(prisma.squareConnection.findUnique)
      .mockResolvedValueOnce({
        id: "old-connection",
        catalogSyncedAt: new Date(),
      } as never)
      .mockResolvedValueOnce(null);

    await rebuildSidekickSquareIndex(SHOP, new Date());

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("does not let an older Square rebuild overwrite a newer generation", async () => {
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: new Date("2026-07-23T12:00:00Z") }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T11:00:00Z"));

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  // to-do.md P2-6.3. A refresh advances the connection watermark as it commits
  // a new catalog generation. The watermark is captured BEFORE the variation
  // rows and re-verified at commit; if it advanced underneath the read, the
  // rebuild must NOT stamp the loaded rows with the newer watermark — it must
  // re-read both together instead.
  it("retries instead of stamping loaded rows with a watermark that advanced", async () => {
    // capture -> verify per attempt. Attempt 1: captured at :00, advanced to
    // :01 by commit time. Attempt 2: stable at :01.
    vi.mocked(prisma.squareConnection.findUnique)
      .mockResolvedValueOnce({
        id: "connection",
        catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
      } as never)
      .mockResolvedValueOnce({
        id: "connection",
        catalogSyncedAt: new Date("2026-07-23T11:00:01Z"),
      } as never)
      .mockResolvedValue({
        id: "connection",
        catalogSyncedAt: new Date("2026-07-23T11:00:01Z"),
      } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([
      {
        squareVariationId: "variation-1",
        squareItemId: "item-1",
        sku: "SQ-001",
        name: "100g",
        inventoryTotal: 4,
        priceCents: 1200,
        currency: "USD",
        item: { name: "Tea", categoryName: "Tea", status: "ACTIVE" },
      },
    ] as never);

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T12:00:00Z"));

    // Two full attempts: the first bailed after seeing the watermark move.
    // Each attempt streams its variations (one page here) into the stage.
    expect(prisma.squareVariation.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.sidekickStage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ shop: SHOP, normalizedSku: "SQ-001" }),
        ],
      }),
    );
    // The flip publishes the staged generation server-side.
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledTimes(1);
  });

  it("publishes nothing when the watermark never settles", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let tick = 0;
    // Every capture/verify pair disagrees, so all three attempts bail.
    vi.mocked(prisma.squareConnection.findUnique).mockImplementation(
      (async () => ({
        id: "connection",
        catalogSyncedAt: new Date(1_700_000_000_000 + tick++),
      })) as never,
    );
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.squareVariation.findMany).mockResolvedValue([
      {
        squareVariationId: "variation-1",
        squareItemId: "item-1",
        sku: "SQ-001",
        name: "100g",
        inventoryTotal: 4,
        priceCents: 1200,
        currency: "USD",
        item: { name: "Tea", categoryName: "Tea", status: "ACTIVE" },
      },
    ] as never);

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T12:00:00Z"));

    expect(prisma.squareVariation.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(SHOP));
    warn.mockRestore();
  });

  // to-do.md P1-4.2. A merchant-initiated repair (delete, archive) calls in
  // with NO dataAt, because it has none to give: deleteSquareItem's tombstone
  // and setSquareItemArchived both write the local cache WITHOUT advancing
  // SquareConnection.catalogSyncedAt. Collapsing "no dataAt" to that watermark
  // and then running the recency guard against it made every one of those
  // repairs a silent no-op, since the stored squareDataAt (from the last real
  // refresh) is strictly newer than it.
  it("reprojects the local cache with no dataAt even though the stored stamp is ahead", async () => {
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: new Date("2026-07-23T12:00:00Z") }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP);

    // The stale SQUARE rows are actually dropped and the surviving cache
    // republished, which is the whole point of the repair.
    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, source: "SQUARE" },
    });
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledTimes(1);
    // ...and the stamp does NOT move. A reprojection republishes rows; it does
    // not claim newer data. Stamping it forward (or passing new Date() from the
    // route) would report a stale index as fresh and suppress the staleness
    // signal the read path shows the merchant.
    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).not.toHaveProperty("squareDataAt");
  });

  it("still fences a dataAt-carrying rebuild that is older than the stored stamp", async () => {
    // The guard is not weakened for callers that DO assert a generation.
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: new Date("2026-07-23T12:00:00Z") }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T11:30:00Z"));

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
  });

  it("keeps the verification instant when the fence discards the rows (PR review P1)", () => {
    // The single-item-then-delta flow: a webhook item refresh stamped
    // squareDataAt with the server's now, then a successful delta arrives
    // carrying Square's own latest_time, which lags it. The fence rightly
    // refuses the delta's rows — but the delta still read the WHOLE catalog,
    // and discarding its verification instant with the rows reported the shop
    // stale forever despite successful whole-catalog confirmations.
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    const storedVerifiedAt = new Date("2026-07-23T11:45:00Z");
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: new Date("2026-07-23T12:00:00Z"),
        squareVerifiedAt: storedVerifiedAt,
      }) as never,
    );

    const runStartedAt = new Date("2026-07-23T12:30:00Z");
    return rebuildSidekickSquareIndex(
      SHOP,
      new Date("2026-07-23T11:30:00Z"),
      undefined,
      runStartedAt,
    ).then(() => {
      // Rows and data clock: fenced, exactly as before.
      expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
      expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalled();
      // Verification: survives, monotonic via laterOf.
      expect(prisma.sidekickReadState.updateMany).toHaveBeenCalledWith({
        where: { shop: SHOP },
        data: { squareVerifiedAt: runStartedAt },
      });
    });
  });

  // THE PRODUCTION CASE, at the write end. The owner's Square catalog was last
  // EDITED on July 20, so Square's latest_time, and therefore the connection
  // watermark, and therefore squareDataAt, is pinned there however many
  // refreshes succeed afterwards. The refresh that just confirmed the whole
  // catalog is the only thing that can say the index is current, and until this
  // column existed it had nowhere to say it.
  it("stamps the verification clock from a refresh even when the data clock cannot move", async () => {
    const lastEdited = new Date("2026-07-20T09:00:00Z");
    const confirmedAt = new Date("2026-07-27T14:00:00Z");
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: lastEdited,
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({ squareDataAt: lastEdited, squareVerifiedAt: null }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP, lastEdited, true, confirmedAt);

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    // The data clock stands still (nothing was edited) while the verification
    // clock advances. That is the whole fix in one assertion.
    expect(args.update).toMatchObject({
      squareDataAt: lastEdited,
      squareVerifiedAt: confirmedAt,
    });
  });

  it("does not let a slower rebuild drag the verification clock backwards", async () => {
    // Two runs over an UNEDITED catalog carry the same effectiveDataAt, so the
    // recency guard lets both through and only commit order decides which lands
    // last. Without laterOf, a run that started earlier but committed later
    // would rewind a shop-wide marker that only ever moves forward.
    const lastEdited = new Date("2026-07-20T09:00:00Z");
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: lastEdited,
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: lastEdited,
        squareVerifiedAt: new Date("2026-07-27T14:05:00Z"),
      }) as never,
    );

    await rebuildSidekickSquareIndex(
      SHOP,
      lastEdited,
      true,
      new Date("2026-07-27T14:00:00Z"),
    );

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).toMatchObject({
      squareVerifiedAt: new Date("2026-07-27T14:05:00Z"),
    });
  });

  it("does not let a reprojection claim the index was verified against Square", async () => {
    // The same rule the data stamp already followed, applied to the clock that
    // now decides staleness: a reprojection republishes the LOCAL cache, and
    // nothing in it was checked against Square, so it may not restart the
    // freshness clock. Without this the read path would report a stale index as
    // fresh after every merchant-initiated repair.
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: new Date("2026-07-23T11:00:00Z"),
        squareVerifiedAt: new Date("2026-07-23T11:05:00Z"),
      }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP);

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).not.toHaveProperty("squareVerifiedAt");
    expect(args.update).not.toHaveProperty("squareDataAt");
    // A first-sighting row cannot claim one either.
    expect(args.create).toMatchObject({ squareVerifiedAt: null });
  });

  it("does not let a single-item refresh claim the whole catalog was verified", async () => {
    // refreshSidekickSquareReadModel DEFAULTS dataAt to `new Date()`, so
    // refreshSingleItem and the post-delete repair both reach the rebuild with
    // one. They checked ONE item against Square, exactly as a Shopify webhook
    // patch covers one product, and shopifySweptAt has always refused to count
    // those as a sweep. That is why the verification clock is opt-in per caller
    // rather than derived from "a dataAt was supplied".
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: new Date("2026-07-23T11:00:00Z"),
        squareVerifiedAt: null,
      }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP, new Date("2026-07-23T12:00:00Z"));

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).toMatchObject({
      squareDataAt: new Date("2026-07-23T12:00:00Z"),
    });
    expect(args.update).not.toHaveProperty("squareVerifiedAt");
  });

  it("clears both Square clocks when the rebuild finds no connection", async () => {
    // Disconnected: the data behind the index is gone, and so is any claim that
    // it was ever confirmed against that Square account. A verification stamp
    // left behind would make the next reconnect look verified before its first
    // refresh had run.
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(
      freshState({
        squareDataAt: new Date("2026-07-23T11:00:00Z"),
        squareVerifiedAt: new Date("2026-07-23T11:05:00Z"),
      }) as never,
    );

    await rebuildSidekickSquareIndex(SHOP);

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).toMatchObject({
      squareConnected: false,
      squareComplete: false,
      squareDataAt: null,
      squareVerifiedAt: null,
    });
  });

  it("clears the verification clock when the Square half is dropped outright", async () => {
    await clearSidekickSquareIndex(SHOP);

    const args = vi.mocked(prisma.sidekickReadState.upsert).mock.calls[0][0];
    expect(args.update).toMatchObject({
      squareConnected: false,
      squareComplete: false,
      squareDataAt: null,
      squareVerifiedAt: null,
    });
  });
});

// to-do.md P1-4.2. The per-process dedupe in front of the Square repair must
// COALESCE, not DROP. A bulk delete fires this once per item: if the second
// call is dropped while the first rebuild is mid-stream, that rebuild may
// already have staged the second item's rows, and the generation fence cannot
// catch it because a tombstone does not advance
// SquareConnection.catalogSyncedAt, so the published index still contains an
// item the merchant deleted.
describe("refreshSidekickSquareIndexInBackground coalescing (P1-4.2)", () => {
  // Each rebuild attempt streams the cache exactly once (an empty page ends the
  // stream), so a gate per findMany call is a gate per rebuild.
  function gateTheRebuildStream(): Array<() => void> {
    const gates: Array<() => void> = [];
    vi.mocked(prisma.squareVariation.findMany).mockImplementation((async () => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return [];
    }) as never);
    vi.mocked(prisma.squareConnection.findUnique).mockResolvedValue({
      id: "connection",
      catalogSyncedAt: new Date("2026-07-23T11:00:00Z"),
    } as never);
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue(null);
    return gates;
  }

  it("re-runs once for a repair that arrived while a rebuild was in flight", async () => {
    const gates = gateTheRebuildStream();

    // Delete A starts R1; delete B lands while R1 is still streaming.
    refreshSidekickSquareIndexInBackground(SHOP);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    refreshSidekickSquareIndexInBackground(SHOP);
    // Still one rebuild: B latched rather than starting a concurrent crawl.
    expect(gates).toHaveLength(1);

    gates[0]();
    // The latch fires exactly one trailing rebuild, which is the one that sees
    // B's tombstone.
    await vi.waitFor(() => expect(gates).toHaveLength(2));

    gates[1]();
    await vi.waitFor(() =>
      expect(prisma.sidekickReadState.upsert).toHaveBeenCalledTimes(2),
    );
  });

  it("collapses a burst of repairs into one trailing rebuild, not one per call", async () => {
    const gates = gateTheRebuildStream();

    refreshSidekickSquareIndexInBackground(SHOP);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    // A ten-item bulk delete.
    for (let i = 0; i < 10; i += 1)
      refreshSidekickSquareIndexInBackground(SHOP);

    gates[0]();
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]();
    // Settled: two rebuilds total for eleven calls, and no third one queued.
    await vi.waitFor(() =>
      expect(prisma.sidekickReadState.upsert).toHaveBeenCalledTimes(2),
    );
    expect(gates).toHaveLength(2);
  });

  it("does not re-run when nothing arrived during the rebuild", async () => {
    const gates = gateTheRebuildStream();

    refreshSidekickSquareIndexInBackground(SHOP);
    await vi.waitFor(() => expect(gates).toHaveLength(1));

    gates[0]();
    await vi.waitFor(() =>
      expect(prisma.sidekickReadState.upsert).toHaveBeenCalledTimes(1),
    );
    expect(gates).toHaveLength(1);
  });
});
