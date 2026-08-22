import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  clearVariantSweepCache,
  getVariantSweep,
  storeFreshSweep,
} from "../app/.server/catalog-compare";
import {
  sweepShopifyVariants,
  type AdminGraphqlClient,
} from "../app/.server/shopify-products";
import {
  applyProductDeleteWebhook,
  applyProductUpdateWebhook,
  sweepRowsFromProductPayload,
  WEBHOOK_VARIANT_CAP,
  type ProductUpdateWebhookPayload,
} from "../app/.server/shopify/product-webhooks";

const SHOP = "shop-a.myshopify.com";

// GraphQL-shaped node for priming the sweep cache through getVariantSweep.
function gqlVariantNode(overrides: {
  variantId: string;
  productId: string;
  sku?: string | null;
  productTitle?: string;
  variantImageUrl?: string | null;
  productImageUrl?: string | null;
  productUpdatedAt?: string | null;
}) {
  return {
    id: overrides.variantId,
    title: "Default Title",
    sku: overrides.sku ?? null,
    price: "10.00",
    inventoryQuantity: 3,
    image: overrides.variantImageUrl ? { url: overrides.variantImageUrl } : null,
    product: {
      id: overrides.productId,
      title: overrides.productTitle ?? "Product",
      status: "ACTIVE",
      productType: null,
      totalInventory: 3,
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: overrides.productUpdatedAt ?? "2026-07-01T00:00:00Z",
      featuredMedia: overrides.productImageUrl
        ? { preview: { image: { url: overrides.productImageUrl } } }
        : null,
    },
  };
}

function sweepBody(nodes: unknown[]) {
  return {
    data: {
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };
}

// A REAL Response, not a `{ json() }` stand-in: the sweep now runs through the
// shared throttle policy (P2-9.3), which drains the body inside the attempt so
// the per-attempt deadline covers the download.
function fakeAdmin(body: unknown) {
  let calls = 0;
  const admin = {
    graphql: async () => {
      calls += 1;
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    },
  } as AdminGraphqlClient;
  return { admin, calls: () => calls };
}

// Warm the in-memory sweep cache the way a rebuild job or the Catalog loader
// would (P2-8.3): parse the fixture body into a sweep and store it. getVariantSweep
// itself no longer crawls, so priming happens through storeFreshSweep instead.
async function primeSweep(admin: AdminGraphqlClient): Promise<void> {
  const sweep = await sweepShopifyVariants(admin);
  storeFreshSweep(SHOP, sweep, new Date());
}

function updatePayload(
  overrides: Partial<ProductUpdateWebhookPayload> = {},
): ProductUpdateWebhookPayload {
  return {
    id: 632910392,
    admin_graphql_api_id: "gid://shopify/Product/632910392",
    title: "The Archived Snowboard",
    status: "archived",
    product_type: "  Snowboard  ",
    created_at: "2026-07-01T10:00:00Z",
    image: { id: 850703190, src: "https://cdn.example/product.png" },
    images: [{ id: 850703190, src: "https://cdn.example/product.png" }],
    variants: [
      {
        id: 808950810,
        admin_graphql_api_id: "gid://shopify/ProductVariant/808950810",
        title: "Default Title",
        sku: "TEST-DCV-003",
        price: "19.99",
        inventory_quantity: 5,
        image_id: 850703190,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  clearVariantSweepCache();
});

describe("sweepRowsFromProductPayload", () => {
  it("maps a REST payload onto sweep rows", () => {
    const rows = sweepRowsFromProductPayload(updatePayload());

    expect(rows).toEqual([
      {
        variantId: "gid://shopify/ProductVariant/808950810",
        variantTitle: "Default Title",
        sku: "TEST-DCV-003",
        priceCents: 1999,
        inventoryQuantity: 5,
        productId: "gid://shopify/Product/632910392",
        productTitle: "The Archived Snowboard",
        productStatus: "ARCHIVED",
        productType: "Snowboard",
        productTotalInventory: 5,
        productCreatedAtMs: Date.parse("2026-07-01T10:00:00Z"),
        productUpdatedAtMs: null,
        variantImageUrl: "https://cdn.example/product.png",
        productImageUrl: "https://cdn.example/product.png",
      },
    ]);
  });

  it("falls back to numeric ids when admin_graphql_api_id is absent", () => {
    const rows = sweepRowsFromProductPayload(
      updatePayload({
        admin_graphql_api_id: undefined,
        variants: [{ id: 7, sku: "A-1", price: "1.00" }],
      }),
    );

    expect(rows?.[0].productId).toBe("gid://shopify/Product/632910392");
    expect(rows?.[0].variantId).toBe("gid://shopify/ProductVariant/7");
  });

  it("sums total inventory across variants, treating untracked as null", () => {
    const rows = sweepRowsFromProductPayload(
      updatePayload({
        variants: [
          { id: 1, sku: "A-1", price: "1.00", inventory_quantity: 4 },
          { id: 2, sku: "A-2", price: "1.00" },
        ],
      }),
    );

    expect(rows?.map((row) => row.inventoryQuantity)).toEqual([4, null]);
    expect(rows?.every((row) => row.productTotalInventory === 4)).toBe(true);
  });

  it("returns null without a product id or without variants", () => {
    expect(
      sweepRowsFromProductPayload(
        updatePayload({ id: null, admin_graphql_api_id: undefined }),
      ),
    ).toBeNull();
    expect(sweepRowsFromProductPayload(updatePayload({ variants: [] }))).toBeNull();
    expect(
      sweepRowsFromProductPayload(updatePayload({ variants: undefined })),
    ).toBeNull();
  });

  it("returns null when a variant has no id at all", () => {
    expect(
      sweepRowsFromProductPayload(
        updatePayload({ variants: [{ sku: "A-1", price: "1.00" }] }),
      ),
    ).toBeNull();
  });

  it("returns null at the payload variant cap (possible truncation)", () => {
    const variants = Array.from({ length: WEBHOOK_VARIANT_CAP }, (_, i) => ({
      id: i + 1,
      sku: `A-${i}`,
      price: "1.00",
    }));
    expect(
      sweepRowsFromProductPayload(updatePayload({ variants })),
    ).toBeNull();
  });
});

describe("applyProductUpdateWebhook", () => {
  it("patches the edited product in the cached sweep and leaves others alone", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
          sku: null,
          productTitle: "The Archived Snowboard",
        }),
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/2",
          productId: "gid://shopify/Product/2",
          sku: "OTHER-1",
          productTitle: "Untouched",
        }),
      ]),
    );
    await primeSweep(admin);
    vi.mocked(prisma.sidekickSkuEntry.deleteMany).mockClear();
    vi.mocked(prisma.sidekickSkuEntry.createMany).mockClear();
    vi.mocked(prisma.sidekickReadState.upsert).mockClear();

    await applyProductUpdateWebhook(SHOP, updatePayload());
    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalledWith({
      where: expect.objectContaining({
        parentId: "gid://shopify/Product/632910392",
      }),
    });
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ shopifyComplete: false }),
        update: expect.objectContaining({ shopifyComplete: false }),
      }),
    );

    const sweep = await getVariantSweep(SHOP);
    const patched = sweep.variants.find(
      (row) => row.productId === "gid://shopify/Product/632910392",
    );
    const untouched = sweep.variants.find(
      (row) => row.productId === "gid://shopify/Product/2",
    );
    expect(patched?.sku).toBe("TEST-DCV-003");
    expect(patched?.productStatus).toBe("ARCHIVED");
    expect(untouched?.sku).toBe("OTHER-1");
  });

  it("adds a product the cached sweep has never seen", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/2",
          productId: "gid://shopify/Product/2",
          sku: "OTHER-1",
        }),
      ]),
    );
    await primeSweep(admin);

    await applyProductUpdateWebhook(SHOP, updatePayload());

    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants).toHaveLength(2);
    expect(
      sweep.variants.some((row) => row.sku === "TEST-DCV-003"),
    ).toBe(true);
  });

  // to-do.md P2-6.4: the in-memory sweep graft is ordered by Shopify's own
  // product `updated_at`, so a delayed products/update delivery cannot clobber
  // a newer revision the cache already holds.
  it("refuses an older webhook graft over a newer cached revision", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
          sku: "NEWER-SKU",
          productUpdatedAt: "2026-07-23T12:00:00Z",
        }),
      ]),
    );
    await primeSweep(admin);

    // An older delivery arrives late carrying a stale SKU.
    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({
        updated_at: "2026-07-23T09:00:00Z",
        variants: [
          {
            id: 808950810,
            admin_graphql_api_id:
              "gid://shopify/ProductVariant/808950810",
            sku: "STALE-SKU",
            price: "1.00",
          },
        ],
      }),
    );

    const sweep = await getVariantSweep(SHOP);
    const patched = sweep.variants.find(
      (row) => row.productId === "gid://shopify/Product/632910392",
    );
    expect(patched?.sku).toBe("NEWER-SKU");
  });

  it("applies a newer webhook graft over an older cached revision", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
          sku: "OLD-SKU",
          productUpdatedAt: "2026-07-23T09:00:00Z",
        }),
      ]),
    );
    await primeSweep(admin);

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({
        updated_at: "2026-07-23T12:00:00Z",
        variants: [
          {
            id: 808950810,
            admin_graphql_api_id:
              "gid://shopify/ProductVariant/808950810",
            sku: "FRESH-SKU",
            price: "1.00",
          },
        ],
      }),
    );

    const sweep = await getVariantSweep(SHOP);
    const patched = sweep.variants.find(
      (row) => row.productId === "gid://shopify/Product/632910392",
    );
    expect(patched?.sku).toBe("FRESH-SKU");
  });

  // Two deliveries for the same product arrive out of order: the newer one
  // first, then the older. The older must not undo the newer graft.
  it("keeps the newer revision when webhooks arrive out of order", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/2",
          productId: "gid://shopify/Product/2",
          sku: "OTHER-1",
          productUpdatedAt: "2026-07-23T08:00:00Z",
        }),
      ]),
    );
    await primeSweep(admin);

    const variantPayload = (sku: string, updated_at: string) =>
      updatePayload({
        updated_at,
        variants: [
          {
            id: 808950810,
            admin_graphql_api_id:
              "gid://shopify/ProductVariant/808950810",
            sku,
            price: "1.00",
          },
        ],
      });

    // Newer revision lands first.
    await applyProductUpdateWebhook(
      SHOP,
      variantPayload("V2", "2026-07-23T12:00:00Z"),
    );
    // Older revision replays late and must be refused.
    await applyProductUpdateWebhook(
      SHOP,
      variantPayload("V1", "2026-07-23T10:00:00Z"),
    );

    const sweep = await getVariantSweep(SHOP);
    const patched = sweep.variants.find(
      (row) => row.productId === "gid://shopify/Product/632910392",
    );
    expect(patched?.sku).toBe("V2");
    // The untouched product is still present.
    expect(
      sweep.variants.some((row) => row.productId === "gid://shopify/Product/2"),
    ).toBe(true);
  });

  it("drops the cached sweep when the payload cannot be mapped", async () => {
    const primed = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/2",
          productId: "gid://shopify/Product/2",
        }),
      ]),
    );
    await primeSweep(primed.admin);

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ variants: undefined }),
    );

    // The unmappable payload dropped the in-memory sweep, so the next read finds
    // no warm cache and (P2-8.3) serves an empty, syncing placeholder rather than
    // crawling Shopify in-request — the durable rebuild refreshes it.
    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants).toHaveLength(0);
    expect(sweep.syncing).toBe(true);
  });

  it("carries image urls forward when the payload omits the image fields", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
          variantImageUrl: "https://cdn.example/variant-old.png",
          productImageUrl: "https://cdn.example/product-old.png",
        }),
      ]),
    );
    await primeSweep(admin);

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ image: undefined, images: undefined }),
    );

    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants[0].variantImageUrl).toBe(
      "https://cdn.example/variant-old.png",
    );
    expect(sweep.variants[0].productImageUrl).toBe(
      "https://cdn.example/product-old.png",
    );
  });

  it("blanks image urls when the payload says the images are gone", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
          variantImageUrl: "https://cdn.example/variant-old.png",
          productImageUrl: "https://cdn.example/product-old.png",
        }),
      ]),
    );
    await primeSweep(admin);

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ image: null, images: [] }),
    );

    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants[0].variantImageUrl).toBeNull();
    expect(sweep.variants[0].productImageUrl).toBeNull();
  });

  it("is a no-op without a cached sweep (next load rebuilds durably)", async () => {
    await applyProductUpdateWebhook(SHOP, updatePayload());

    // No warm cache to graft into, so the webhook fabricated nothing. The next
    // read serves an empty, syncing placeholder (P2-8.3) without crawling —
    // getVariantSweep takes no Admin client, so it cannot reach Shopify at all.
    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants).toHaveLength(0);
    expect(sweep.syncing).toBe(true);
  });

  // to-do.md P2-6.2: the persisted index is patched under the read-model lock
  // and ordered by the payload's own updated_at, so a delivery the durable
  // worker replays late cannot undo a newer sweep or a newer delivery.
  it("patches the persisted index at the payload's own updated_at", async () => {
    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ updated_at: "2026-07-23T11:00:00Z" }),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        parentId: "gid://shopify/Product/632910392",
      },
    });
    expect(prisma.sidekickProductRevision.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: {
          shop: SHOP,
          source: "SHOPIFY",
          parentId: "gid://shopify/Product/632910392",
          dataAt: new Date("2026-07-23T11:00:00Z"),
        },
      }),
    );
    expect(prisma.sidekickReadState.upsert).not.toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ shopifyComplete: false }),
      }),
    );
  });

  it("drops a patch the persisted index already swept past", async () => {
    vi.mocked(prisma.sidekickReadState.findUnique).mockResolvedValue({
      shop: SHOP,
      shopifySweptAt: new Date("2026-07-23T12:00:00Z"),
      shopifyDataAt: new Date("2026-07-23T12:00:00Z"),
      shopifyComplete: true,
    } as never);

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ updated_at: "2026-07-23T11:00:00Z" }),
    );

    expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
    expect(prisma.sidekickProductRevision.upsert).not.toHaveBeenCalled();
  });

  it("falls back to marking the index incomplete when the payload has no updated_at", async () => {
    await applyProductUpdateWebhook(SHOP, updatePayload());

    expect(prisma.sidekickProductRevision.upsert).not.toHaveBeenCalled();
    expect(prisma.sidekickReadState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ shopifyComplete: false }),
      }),
    );
  });
});

describe("applyProductDeleteWebhook", () => {
  it("evicts the product's rows from the cached sweep", async () => {
    const { admin } = fakeAdmin(
      sweepBody([
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/808950810",
          productId: "gid://shopify/Product/632910392",
        }),
        gqlVariantNode({
          variantId: "gid://shopify/ProductVariant/2",
          productId: "gid://shopify/Product/2",
          sku: "OTHER-1",
        }),
      ]),
    );
    await primeSweep(admin);

    await applyProductDeleteWebhook(SHOP, { id: 632910392 });

    const sweep = await getVariantSweep(SHOP);
    expect(sweep.variants).toHaveLength(1);
    expect(sweep.variants[0].productId).toBe("gid://shopify/Product/2");
  });

  it("tombstones a link pointing at the deleted product", async () => {
    const mock = prisma as unknown as ReturnType<typeof createPrismaMock>;
    mock.productLink.findMany.mockResolvedValue([
      { id: "pl-1", source: "EXPORT" },
    ]);

    await applyProductDeleteWebhook(SHOP, { id: 632910392 });

    // Only ACTIVE links referencing the deleted Shopify product are considered.
    expect(mock.productLink.findMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        status: "ACTIVE",
        shopifyProductId: { in: ["gid://shopify/Product/632910392"] },
      },
      select: { id: true, source: true },
    });
    // EXPORT: Shopify is the SOURCE, so its deletion is SOURCE_DELETED.
    const [updateArgs] = mock.productLink.updateMany.mock.calls.at(-1)!;
    expect(updateArgs.data.status).toBe("SOURCE_DELETED");
    expect(updateArgs.data.statusReason).toBe(
      "Shopify webhook: product deleted",
    );
  });

  it("ignores a payload without an id", async () => {
    await expect(applyProductDeleteWebhook(SHOP, {})).resolves.toBeUndefined();
  });
});

describe("the inline write path and the writer lock (to-do.md P2-10.5)", () => {
  // The webhook routes call these appliers INLINE, before their 200, on
  // Shopify's five-second delivery budget — and on production the wait for the
  // sidekick writer lock is bounded by lock_timeout (30s), not by anything the
  // route could afford. So "inline" must reach the writer as a NON-BLOCKING
  // try of the advisory lock, while the durable inbox replay (the "worker"
  // default) must keep the blocking form that waits a flip out. Which lock
  // statement was issued is the observable seam.
  const lockSqlIssued = () =>
    vi
      .mocked(prisma.$queryRaw)
      .mock.calls.map(([strings]) =>
        Array.isArray(strings) ? strings.join("?") : "",
      )
      .filter((sql) => sql.includes("advisory_xact_lock"));

  it("inline tries the lock; the worker default blocks on it", async () => {
    vi.mocked(prisma.$queryRaw).mockClear();
    vi.mocked(prisma.sidekickProductRevision.upsert).mockClear();

    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ updated_at: "2026-07-24T00:00:00Z" }),
      "inline",
    );
    expect(lockSqlIssued()).toEqual([
      expect.stringContaining("pg_try_advisory_xact_lock"),
    ]);
    // The mock has no flip to contend with, so the try acquires and the write
    // lands — "inline" costs nothing when the lock is free.
    expect(prisma.sidekickProductRevision.upsert).toHaveBeenCalled();

    // The durable replay's form: same applier, default path, blocking lock.
    vi.mocked(prisma.$queryRaw).mockClear();
    await applyProductUpdateWebhook(
      SHOP,
      updatePayload({ updated_at: "2026-07-24T00:00:00Z" }),
    );
    expect(lockSqlIssued()).toEqual([
      expect.stringContaining("pg_advisory_xact_lock"),
    ]);
  });

  it("a declined try writes nothing and logs the deferral to the inbox replay", async () => {
    // The flip holds the lock: the first raw statement (the try) answers
    // "not acquired".
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([] as never);
    vi.mocked(prisma.sidekickSkuEntry.deleteMany).mockClear();
    vi.mocked(prisma.sidekickProductRevision.upsert).mockClear();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await applyProductUpdateWebhook(
        SHOP,
        updatePayload({ updated_at: "2026-07-24T00:00:00Z" }),
        "inline",
      );

      // Declined means DECLINED: no partial write behind a lock it never took.
      expect(prisma.sidekickSkuEntry.deleteMany).not.toHaveBeenCalled();
      expect(prisma.sidekickProductRevision.upsert).not.toHaveBeenCalled();
      // And not silently: until the inbox replay lands, the grafted in-memory
      // sweep and the persisted index disagree, which must be diagnosable.
      const line = log.mock.calls.map(([message]) => String(message)).join("\n");
      expect(line).toContain("inline-write-deferred-to-inbox-replay");
      expect(line).toContain(SHOP);
    } finally {
      log.mockRestore();
    }
  });
});
