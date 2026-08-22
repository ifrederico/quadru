import { describe, expect, it, vi } from "vitest";

import {
  SWEEP_MAX_PAGES,
  SWEEP_PAGE_SIZE,
  SWEEP_VARIANT_CEILING,
  buildShopifyProductsSearchQuery,
  getShopifyProductsByIds,
  getShopifyProductsPage,
  moneyToCents,
  parseShopifyProductsParams,
  sweepShopifyVariants,
} from "../app/.server/shopify-products";
import {
  ShopifyReadError,
  isShopifyAccessDenied,
} from "../app/.server/shopify/call";

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function productNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "gid://shopify/Product/1",
    legacyResourceId: "1",
    title: "Earl Grey",
    status: "ACTIVE",
    totalInventory: 12,
    featuredMedia: {
      preview: {
        image: { url: "https://cdn.example/tea.jpg", altText: "Tea" },
      },
    },
    variantsCount: { count: 2 },
    ...overrides,
  };
}

function productBody() {
  return {
    data: {
      products: {
        edges: [{ cursor: "cursor-1", node: productNode() }],
        pageInfo: {
          hasNextPage: true,
          hasPreviousPage: false,
          startCursor: "cursor-1",
          endCursor: "cursor-1",
        },
      },
    },
  };
}

interface SweepBodyNode {
  sku: string | null;
  price: string;
  product: {
    id: string;
    title: string;
    status: string;
    totalInventory: number;
  };
}

function sweepBody({
  hasNextPage = false,
  endCursor = null as string | null,
  nodes = [
    {
      sku: "TEA-001",
      price: "18.00",
      product: {
        id: "gid://shopify/Product/1",
        title: "Earl Grey",
        status: "ACTIVE",
        totalInventory: 12,
      },
    },
  ] as SweepBodyNode[],
  // Shopify only returns this on the page that asked for it (@include).
  count = null as { count: number; precision: string } | null,
} = {}) {
  return {
    data: {
      shop: { currencyCode: "USD" },
      ...(count ? { productVariantsCount: count } : {}),
      productVariants: {
        nodes,
        pageInfo: { hasNextPage, endCursor },
      },
    },
  };
}

describe("parseShopifyProductsParams", () => {
  it("trims filters and prefers an after cursor", () => {
    expect(
      parseShopifyProductsParams(
        new URLSearchParams({
          q: "  tea  ",
          status: "ACTIVE",
          after: " next ",
          before: "previous",
        }),
      ),
    ).toEqual({
      q: "tea",
      status: "ACTIVE",
      after: "next",
      before: null,
      view: "all",
      page: 0,
      sort: "updated",
      dir: "desc",
      hideArchived: false,
    });
  });

  it("derives the natural direction per sort field when dir is unset", () => {
    const bare = parseShopifyProductsParams(new URLSearchParams());
    expect(bare).toMatchObject({ sort: "updated", dir: "desc" });
    expect(
      parseShopifyProductsParams(new URLSearchParams({ sort: "name" })),
    ).toMatchObject({ sort: "name", dir: "asc" });
    expect(
      parseShopifyProductsParams(new URLSearchParams({ dir: "asc" })),
    ).toMatchObject({ sort: "updated", dir: "asc" });
  });

  it("validates the view and page params", () => {
    expect(
      parseShopifyProductsParams(
        new URLSearchParams({ view: "only_square", p: "3" }),
      ),
    ).toMatchObject({ view: "only_square", page: 3 });
    expect(
      parseShopifyProductsParams(
        new URLSearchParams({ view: "nonsense", p: "-2" }),
      ),
    ).toMatchObject({ view: "all", page: 0 });
  });
});

describe("buildShopifyProductsSearchQuery", () => {
  it("combines free text and status using Shopify search syntax", () => {
    expect(
      buildShopifyProductsSearchQuery({ q: "tea", status: "ACTIVE" }),
    ).toBe("tea status:active");
  });
});

describe("moneyToCents", () => {
  it("parses Money scalars into integer cents", () => {
    expect(moneyToCents("18.00")).toBe(1800);
    expect(moneyToCents("0.05")).toBe(5);
    expect(moneyToCents("")).toBeNull();
    expect(moneyToCents("not money")).toBeNull();
    expect(moneyToCents(null)).toBeNull();
  });
});

describe("getShopifyProductsPage", () => {
  it("maps product rows", async () => {
    const admin = {
      graphql: vi.fn(async () => response(productBody())),
    };

    const result = await getShopifyProductsPage(admin, {
      q: null,
      status: null,
      after: null,
      before: null,
      view: "all",
      page: 0,
      sort: "added",
      dir: "desc",
      hideArchived: false,
    });

    expect(result.products[0]).toMatchObject({
      legacyResourceId: "1",
      title: "Earl Grey",
      totalInventory: 12,
      variantsCount: 2,
      imageUrl: "https://cdn.example/tea.jpg",
    });
    expect(result.pageInfo.hasNextPage).toBe(true);
  });

  it("carries a top-level ACCESS_DENIED code so a caller can raise the scopes banner", async () => {
    // How Shopify actually reports a missing scope: HTTP 200, top-level
    // errors[].extensions.code === "ACCESS_DENIED". app.catalog.tsx branches on
    // that CODE, so it has to survive the joined-message throw; before, only the
    // prose "Access denied" made it out and the branch was a regex over it.
    const admin = {
      graphql: vi.fn(async () =>
        response({
          errors: [
            {
              message: "Access denied for products field",
              extensions: { code: "ACCESS_DENIED" },
            },
          ],
        }),
      ),
    };

    let thrown: unknown;
    try {
      await getShopifyProductsPage(admin, {
        q: null,
        status: null,
        after: null,
        before: null,
        view: "all",
        page: 0,
        sort: "name",
        dir: "asc",
        hideArchived: false,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShopifyReadError);
    expect((thrown as Error).message).toBe("Access denied for products field");
    expect(isShopifyAccessDenied(thrown)).toBe(true);
  });

  it("does not mark an ordinary empty-data failure as access denied", async () => {
    const admin = {
      graphql: vi.fn(async () => response({ data: {} })),
    };

    let thrown: unknown;
    try {
      await getShopifyProductsPage(admin, {
        q: null,
        status: null,
        after: null,
        before: null,
        view: "all",
        page: 0,
        sort: "name",
        dir: "asc",
        hideArchived: false,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShopifyReadError);
    expect(isShopifyAccessDenied(thrown)).toBe(false);
  });

  it("uses backward cursor pagination when before is set", async () => {
    const admin = {
      graphql: vi.fn(
        async (
          _query: string,
          _options?: { variables?: Record<string, unknown> },
        ) => {
          void _query;
          void _options;
          return response(productBody());
        },
      ),
    };

    await getShopifyProductsPage(admin, {
      q: null,
      status: null,
      after: null,
      before: "cursor-before",
      view: "all",
      page: 0,
      sort: "added",
      dir: "desc",
      hideArchived: false,
    });

    expect(admin.graphql.mock.calls[0][1]?.variables).toMatchObject({
      first: null,
      last: 50,
      after: null,
      before: "cursor-before",
    });
  });
});

describe("getShopifyProductsByIds", () => {
  it("returns rows in input order and drops deleted products", async () => {
    const admin = {
      graphql: vi.fn(async () =>
        response({
          data: {
            nodes: [
              productNode(),
              null,
              productNode({ id: "gid://shopify/Product/3", title: "Sencha" }),
            ],
          },
        }),
      ),
    };

    const result = await getShopifyProductsByIds(admin, [
      "gid://shopify/Product/1",
      "gid://shopify/Product/2",
      "gid://shopify/Product/3",
    ]);

    expect(result.map((product) => product.title)).toEqual([
      "Earl Grey",
      "Sencha",
    ]);
  });

  it("skips the API entirely for an empty id list", async () => {
    const admin = { graphql: vi.fn() };
    expect(await getShopifyProductsByIds(admin, [])).toEqual([]);
    expect(admin.graphql).not.toHaveBeenCalled();
  });
});

describe("sweepShopifyVariants", () => {
  it("follows pagination and flattens variant rows", async () => {
    const admin = {
      graphql: vi
        .fn()
        .mockResolvedValueOnce(
          response(sweepBody({ hasNextPage: true, endCursor: "c1" })),
        )
        .mockResolvedValueOnce(
          response(
            sweepBody({
              nodes: [
                {
                  sku: null,
                  price: "9.00",
                  product: {
                    id: "gid://shopify/Product/2",
                    title: "Gift Set",
                    status: "DRAFT",
                    totalInventory: 3,
                  },
                },
              ],
            }),
          ),
        ),
    };

    const sweep = await sweepShopifyVariants(admin);

    expect(admin.graphql).toHaveBeenCalledTimes(2);
    expect(admin.graphql.mock.calls[1][1]?.variables).toMatchObject({
      first: SWEEP_PAGE_SIZE,
      after: "c1",
    });
    expect(sweep.shopCurrency).toBe("USD");
    expect(sweep.partial).toBe(false);
    expect(sweep.variants).toHaveLength(2);
    expect(sweep.variants[0]).toMatchObject({
      sku: "TEA-001",
      priceCents: 1800,
      productId: "gid://shopify/Product/1",
    });
    expect(sweep.variants[1]).toMatchObject({
      sku: null,
      priceCents: 900,
      productStatus: "DRAFT",
    });
  });

  it("reads the store's own variant count once, on the first page only", async () => {
    // The denominator a partial sweep otherwise lacks (to-do.md P2-10.5).
    // variants.length saturates at the cap, so on its own it can say THAT a
    // store is over the ceiling but never HOW FAR over.
    const admin = {
      graphql: vi
        .fn()
        .mockResolvedValueOnce(
          response(
            sweepBody({
              hasNextPage: true,
              endCursor: "c1",
              count: { count: 41320, precision: "EXACT" },
            }),
          ),
        )
        .mockResolvedValueOnce(response(sweepBody())),
    };

    const sweep = await sweepShopifyVariants(admin);

    expect(sweep.expectedVariants).toBe(41320);
    expect(sweep.expectedVariantsPrecision).toBe("EXACT");
    // The count is identical on every page and is not free on a large catalog,
    // so only the first page pays for it.
    expect(admin.graphql.mock.calls[0][1]?.variables).toMatchObject({
      withCount: true,
    });
    expect(admin.graphql.mock.calls[1][1]?.variables).toMatchObject({
      withCount: false,
    });
  });

  it("reports each page as it lands, carrying the count from page 0 onward", async () => {
    // The crawl runs for minutes, in proportion to SWEEP_MAX_PAGES. Two things
    // must not wait for it to finish (to-do.md P2-10.5): the worker's progress
    // heartbeat, and the store-size measurement, which is lost on exactly the
    // oversized stores it exists to size if a later page fails.
    const admin = {
      graphql: vi
        .fn()
        .mockResolvedValueOnce(
          response(
            sweepBody({
              hasNextPage: true,
              endCursor: "c1",
              count: { count: 41320, precision: "EXACT" },
            }),
          ),
        )
        .mockResolvedValueOnce(response(sweepBody())),
    };
    const pages: unknown[] = [];

    await sweepShopifyVariants(admin, {
      onPage: (progress) => pages.push({ ...progress }),
    });

    expect(pages).toEqual([
      {
        pageIndex: 0,
        variants: 1,
        expectedVariants: 41320,
        expectedVariantsPrecision: "EXACT",
      },
      {
        pageIndex: 1,
        variants: 2,
        expectedVariants: 41320,
        expectedVariantsPrecision: "EXACT",
      },
    ]);
  });

  it("reports the last page before giving up at the cap", async () => {
    // The stamp has to cover a crawl that runs all the way to SWEEP_MAX_PAGES:
    // that is the long one, and the only one whose heartbeat matters.
    const admin = {
      graphql: vi.fn(async () =>
        response(sweepBody({ hasNextPage: true, endCursor: "again" })),
      ),
    };
    let pages = 0;

    await sweepShopifyVariants(admin, { onPage: () => (pages += 1) });

    expect(pages).toBe(SWEEP_MAX_PAGES);
  });

  it("carries a null count rather than inventing one when Shopify omits it", async () => {
    const admin = {
      graphql: vi.fn(async () => response(sweepBody())),
    };

    const sweep = await sweepShopifyVariants(admin);

    expect(sweep.expectedVariants).toBeNull();
    expect(sweep.expectedVariantsPrecision).toBeNull();
  });

  it("caps the crawl at 20 pages, which is 5,000 variants, unchanged pending telemetry", () => {
    // THIS TEST IS THE DECISION, not a restatement of the constant. The branch
    // that added it raised SWEEP_MAX_PAGES to 100 and then found that every
    // serious problem the raise produced (flip timeouts, torn-down lock waiters,
    // a 20-30 minute head-of-line block on the single serial SyncJob drain, an
    // unbounded sweep cache under MemoryMax=512M) was a consequence of the 5x
    // rather than of any one fix. The fixes were kept; the ceiling was not.
    //
    // So this pins the number ON PURPOSE. Raising it is allowed, and expected,
    // once catalog-rebuild-completed has produced real crawlMs / snapshotBytes /
    // peakRssBytes / flipMs values for a large store. Editing this line is the
    // moment to go and read them: nothing else in the repo forces that pause.
    expect(SWEEP_MAX_PAGES).toBe(20);
    expect(SWEEP_VARIANT_CEILING).toBe(5_000);
    // The merchant-facing banners on Catalog and rule impact render
    // SWEEP_VARIANT_CEILING directly, so they say 5,000 without a second edit.
    expect(SWEEP_VARIANT_CEILING).toBe(SWEEP_MAX_PAGES * SWEEP_PAGE_SIZE);
  });

  it("stops at the page cap and reports a partial sweep", async () => {
    const admin = {
      graphql: vi.fn(async () =>
        response(sweepBody({ hasNextPage: true, endCursor: "again" })),
      ),
    };

    const sweep = await sweepShopifyVariants(admin);

    expect(admin.graphql).toHaveBeenCalledTimes(SWEEP_MAX_PAGES);
    expect(sweep.partial).toBe(true);
    // Every page here is the same product, so the mid-product trim's
    // defensive branch keeps the rows instead of emptying the sweep.
    expect(sweep.variants).toHaveLength(SWEEP_MAX_PAGES);
  });

  it("reschedules a top-level THROTTLED over an HTTP 200 and resumes the crawl", async () => {
    // The whole-store crawl is the app's most throttle-prone caller: up to
    // SWEEP_MAX_PAGES back-to-back 250-variant reads. Shopify reports the rate
    // limit as a top-level THROTTLED inside an HTTP 200, which the bare
    // response.json() path turned into "Shopify returned no variant data" and
    // failed the whole rebuild. A read cannot double-apply, so the shared policy
    // (to-do.md P2-9.3) waits out the leaky bucket and resends the SAME page.
    vi.useFakeTimers();
    try {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(
          response({
            errors: [
              { message: "Throttled", extensions: { code: "THROTTLED" } },
            ],
            extensions: {
              cost: {
                requestedQueryCost: 200,
                throttleStatus: {
                  maximumAvailable: 2000,
                  currentlyAvailable: 0,
                  restoreRate: 100,
                },
              },
            },
          }),
        )
        .mockResolvedValueOnce(response(sweepBody()));

      const promise = sweepShopifyVariants({ graphql });
      // The cost-based reschedule is 200 units short at 100/s => 2s.
      await vi.advanceTimersByTimeAsync(2_500);
      const sweep = await promise;

      expect(graphql).toHaveBeenCalledTimes(2);
      // The resend repeats the SAME page, so no variant is skipped or doubled.
      expect(graphql.mock.calls[1][1]?.variables).toMatchObject({
        first: SWEEP_PAGE_SIZE,
        after: null,
      });
      expect(sweep.variants).toHaveLength(1);
      expect(sweep.partial).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the trailing product from a partial sweep — it may be cut mid-product", async () => {
    let call = 0;
    const admin = {
      graphql: vi.fn(async () => {
        call += 1;
        return response(
          sweepBody({
            nodes: [
              {
                sku: `TEA-${call}`,
                price: "18.00",
                product: {
                  id:
                    call === SWEEP_MAX_PAGES
                      ? "gid://shopify/Product/tail"
                      : "gid://shopify/Product/head",
                  title: "Tea",
                  status: "ACTIVE",
                  totalInventory: 0,
                },
              },
            ],
            hasNextPage: true,
            endCursor: `c${call}`,
          }),
        );
      }),
    };

    const sweep = await sweepShopifyVariants(admin);

    expect(sweep.partial).toBe(true);
    // The tail product may continue past the cap, so its rows are dropped
    // and every surviving product is known-complete.
    expect(sweep.variants).toHaveLength(SWEEP_MAX_PAGES - 1);
    expect(
      sweep.variants.every(
        (row) => row.productId === "gid://shopify/Product/head",
      ),
    ).toBe(true);
  });
});
