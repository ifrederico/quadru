import {
  SWEEP_MAX_PAGES,
  SWEEP_PAGE_SIZE,
  SWEEP_VARIANT_CEILING,
} from "../lib/catalog-limits";
import {
  CATALOG_SORT_FIELDS,
  DEFAULT_CATALOG_SORT,
  naturalCatalogSortDir,
  type CatalogSortDir,
  type CatalogSortField,
} from "../lib/catalog-sort";
import type { ProviderCallSurface } from "./provider-call-policy";
import { ShopifyReadError, runShopifyGraphqlRead } from "./shopify/call";

export const SHOPIFY_PRODUCTS_PAGE_SIZE = 50;

/** Views of the Compare page. `all` pages through Shopify's cursor API;
 *  the filtered views paginate locally over the variant sweep; `only_square`
 *  paginates locally over the cached Square catalog. */
const COMPARE_VIEWS = [
  "all",
  "matched",
  "differences",
  "only_shopify",
  "only_square",
] as const;
export type CompareView = (typeof COMPARE_VIEWS)[number];

export { type CatalogSortDir, type CatalogSortField };

export interface ShopifyProductsPageParams {
  q: string | null;
  status: string | null;
  after: string | null;
  before: string | null;
  view: CompareView;
  /** Zero-based page index for the locally paginated views. */
  page: number;
  sort: CatalogSortField;
  dir: CatalogSortDir;
  hideArchived: boolean;
}

export interface ShopifyProductListItem {
  id: string;
  legacyResourceId: string;
  title: string;
  status: string;
  totalInventory: number;
  imageUrl: string | null;
  imageAlt: string | null;
  variantsCount: number;
}

export interface ShopifyProductsPage {
  products: ShopifyProductListItem[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
}

export interface AdminGraphqlClient {
  graphql(
    query: string,
    options?: { variables?: Record<string, unknown>; signal?: AbortSignal },
  ): Promise<Response>;
}

interface ProductNode {
  id: string;
  legacyResourceId: string;
  title: string;
  status: string;
  totalInventory: number;
  featuredMedia?: {
    preview?: {
      image?: { url?: string | null; altText?: string | null } | null;
    } | null;
  } | null;
  variantsCount?: { count?: number | null } | null;
}

/** One top-level GraphQL error. `extensions.code` is the STRUCTURED half:
 *  Shopify reports a missing scope as ACCESS_DENIED there, over an HTTP 200,
 *  and that code is what a caller branches on rather than the prose message. */
interface GraphqlErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

interface ProductsResponseBody {
  data?: {
    products?: {
      edges?: Array<{ cursor: string; node: ProductNode }>;
      pageInfo?: {
        hasNextPage?: boolean;
        hasPreviousPage?: boolean;
        startCursor?: string | null;
        endCursor?: string | null;
      };
    };
  };
  errors?: GraphqlErrorEntry[];
}

const PRODUCT_FIELDS = `
  id
  legacyResourceId
  title
  status
  totalInventory
  featuredMedia {
    preview {
      image { url altText }
    }
  }
  variantsCount { count }
`;

const PRODUCTS_QUERY = `#graphql
  query QuadruShopifyProducts(
    $first: Int
    $last: Int
    $after: String
    $before: String
    $query: String
  ) {
    products(
      first: $first
      last: $last
      after: $after
      before: $before
      query: $query
      sortKey: TITLE
    ) {
      edges {
        cursor
        node { ${PRODUCT_FIELDS} }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
`;

const PRODUCTS_BY_IDS_QUERY = `#graphql
  query QuadruShopifyProductsByIds($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { ${PRODUCT_FIELDS} }
    }
  }
`;

/** Flat variant pages keep the GraphQL cost low; nesting variants under a
 *  products query would blow past the per-request budget at useful sizes. */
const VARIANT_SWEEP_QUERY = `#graphql
  query QuadruShopifyVariantSweep($first: Int!, $after: String, $withCount: Boolean!) {
    shop { currencyCode }
    productVariantsCount(limit: null) @include(if: $withCount) {
      count
      precision
    }
    productVariants(first: $first, after: $after) {
      nodes {
        id
        title
        sku
        price
        inventoryQuantity
        image { url }
        product {
          id
          title
          status
          productType
          totalInventory
          createdAt
          updatedAt
          featuredMedia {
            preview {
              image { url }
            }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Defined in app/lib so the merchant-facing "first N variants" banners can read
// the real cap from component code; re-exported here so server callers still
// import the crawl's limits from the module that does the crawling.
export { SWEEP_MAX_PAGES, SWEEP_PAGE_SIZE, SWEEP_VARIANT_CEILING };

export interface SweepVariantRow {
  variantId: string;
  variantTitle: string | null;
  sku: string | null;
  priceCents: number | null;
  /** Sum across locations; null when Shopify doesn't track this variant. */
  inventoryQuantity: number | null;
  productId: string;
  productTitle: string;
  productStatus: string;
  /** Shopify's free-text product type — the closest thing to a category. */
  productType: string | null;
  productTotalInventory: number;
  /** Product createdAt as epoch ms; null when Shopify omits it. */
  productCreatedAtMs: number | null;
  /** Product updatedAt as epoch ms; null when the source omits it. The
   *  event-time key for ordering an in-memory sweep graft against what the
   *  cache already holds, so a late/older products/update webhook cannot
   *  clobber a newer revision (to-do.md P2-6.4). */
  productUpdatedAtMs: number | null;
  /** The variant's own image, when it has one assigned. */
  variantImageUrl: string | null;
  /** The parent product's featured image; the usual thumbnail fallback. */
  productImageUrl: string | null;
}

export interface VariantSweep {
  variants: SweepVariantRow[];
  shopCurrency: string | null;
  partial: boolean;
  /** When the underlying whole-store crawl was taken (P2-8.3). Present on a
   *  sweep served from the durable snapshot or the in-memory cache; absent on a
   *  sweep freshly returned by sweepShopifyVariants (the rebuild job stamps it
   *  before persisting/caching). Null on the empty placeholder served while the
   *  very first snapshot is still being built. */
  snapshotAt?: Date | null;
  /** True when a durable rebuild is queued/running and this sweep is either an
   *  empty placeholder (no snapshot yet) or a stale snapshot being refreshed —
   *  what the Catalog page surfaces as "still syncing". */
  syncing?: boolean;
  /** True when this shop has NO snapshot at all AND the enqueue that would have
   *  built one was refused by CATALOG_REBUILD_FAILURE_COOLDOWN_MS. The empty
   *  page then means "the last rebuild failed and the next one is an hour away",
   *  not "a rebuild is running", and the two must not share a banner: telling a
   *  merchant to wait for work that is not queued is the exact untrue message
   *  the cooldown would otherwise produce. Only ever set on the placeholder. */
  rebuildDeferredByFailure?: boolean;
  /** Shopify's own count of every variant in the store, read once on the crawl's
   *  FIRST page and never after (to-do.md P2-10.5). It is the denominator a
   *  partial sweep otherwise lacks: `variants.length` saturates at the cap, so
   *  on its own it says THAT a store is over the ceiling but never HOW FAR over.
   *  Absent on a sweep that did not come straight from a crawl (the persisted
   *  snapshot does not carry a count column), null when Shopify omitted it. */
  expectedVariants?: number | null;
  /** Shopify's precision for `expectedVariants`: "EXACT", or "AT_LEAST" when it
   *  declined to count exactly. The crawl asks with `limit: null`, which should
   *  answer EXACT, but a lower bound must never be reported as a real total. */
  expectedVariantsPrecision?: string | null;
}

interface VariantSweepResponseBody {
  data?: {
    shop?: { currencyCode?: string | null } | null;
    productVariantsCount?: {
      count?: number | null;
      precision?: string | null;
    } | null;
    productVariants?: {
      nodes?: Array<{
        id?: string | null;
        title?: string | null;
        sku?: string | null;
        price?: string | null;
        inventoryQuantity?: number | null;
        image?: { url?: string | null } | null;
        product?: {
          id?: string | null;
          title?: string | null;
          status?: string | null;
          productType?: string | null;
          totalInventory?: number | null;
          createdAt?: string | null;
          updatedAt?: string | null;
          featuredMedia?: {
            preview?: { image?: { url?: string | null } | null } | null;
          } | null;
        } | null;
      }>;
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    };
  };
  errors?: GraphqlErrorEntry[];
}

interface NodesResponseBody {
  data?: { nodes?: Array<ProductNode | null> };
  errors?: GraphqlErrorEntry[];
}

function trimmedOrNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function timestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function parseCompareView(value: string | null): CompareView {
  return (COMPARE_VIEWS as readonly string[]).includes(value ?? "")
    ? (value as CompareView)
    : "all";
}

export function parseShopifyProductsParams(
  searchParams: URLSearchParams,
): ShopifyProductsPageParams {
  const after = trimmedOrNull(searchParams.get("after"));
  const before = after ? null : trimmedOrNull(searchParams.get("before"));
  const page = Number.parseInt(searchParams.get("p") ?? "", 10);
  const sortParam = searchParams.get("sort") as CatalogSortField | null;
  const sort =
    sortParam && CATALOG_SORT_FIELDS.includes(sortParam)
      ? sortParam
      : DEFAULT_CATALOG_SORT;
  const dirParam = searchParams.get("dir");
  return {
    q: trimmedOrNull(searchParams.get("q")),
    status: trimmedOrNull(searchParams.get("status")),
    after,
    before,
    view: parseCompareView(searchParams.get("view")),
    page: Number.isInteger(page) && page > 0 ? page : 0,
    sort,
    dir:
      dirParam === "desc" || dirParam === "asc"
        ? dirParam
        : naturalCatalogSortDir(sort),
    hideArchived: searchParams.get("archived") === "hidden",
  };
}

export function buildShopifyProductsSearchQuery(
  params: Pick<ShopifyProductsPageParams, "q" | "status">,
): string | null {
  const parts: string[] = [];
  if (params.q) {
    // Shopify's default term searches several product fields, including title,
    // vendor, product type and variant identifiers.
    parts.push(params.q);
  }
  if (params.status) parts.push(`status:${params.status.toLowerCase()}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

function variablesFor(params: ShopifyProductsPageParams) {
  const goingBack = Boolean(params.before);
  return {
    first: goingBack ? null : SHOPIFY_PRODUCTS_PAGE_SIZE,
    last: goingBack ? SHOPIFY_PRODUCTS_PAGE_SIZE : null,
    after: goingBack ? null : params.after,
    before: goingBack ? params.before : null,
    query: buildShopifyProductsSearchQuery(params),
  };
}

function productFromNode(node: ProductNode): ShopifyProductListItem {
  return {
    id: node.id,
    legacyResourceId: String(node.legacyResourceId),
    title: node.title,
    status: node.status,
    totalInventory: node.totalInventory,
    imageUrl: node.featuredMedia?.preview?.image?.url ?? null,
    imageAlt: node.featuredMedia?.preview?.image?.altText ?? null,
    variantsCount: node.variantsCount?.count ?? 0,
  };
}

interface RunQueryInput<Body> {
  admin: AdminGraphqlClient;
  query: string;
  variables: Record<string, unknown>;
  /** Stable, low-cardinality telemetry name. */
  operation: string;
  /** Which budget the read runs on. The paged list views are awaited by a
   *  loader (INTERACTIVE); the whole-store crawl only ever runs off the request
   *  path (WORKER). */
  surface: ProviderCallSurface;
  /** Prefix of the Error thrown when the call produced no parseable body. */
  failureLabel: string;
  /** Thrown when a parseable body carries neither errors nor the data asked for. */
  emptyMessage: string;
  hasData: (body: Body) => boolean;
}

// Every Admin read in this module goes through the shared throttle policy
// (to-do.md P2-9.3): Shopify reports rate limiting as a top-level THROTTLED over
// an HTTP 200, which a bare `response.json()` would have handed to the caller as
// an ordinary "errors" body and turned into a hard failure. The policy detects
// it, waits exactly until extensions.cost.throttleStatus says the leaky bucket
// has refilled for this query's cost, and resends. That matters most for
// sweepShopifyVariants, whose whole-store crawl issues up to SWEEP_MAX_PAGES
// back-to-back 250-variant reads and is the single most throttle-prone caller in
// the app. Reads carry READ idempotency, so a resend can never double-apply.
async function runQuery<Body extends { errors?: GraphqlErrorEntry[] }>(
  input: RunQueryInput<Body>,
): Promise<Body> {
  const body = await runShopifyGraphqlRead<Body>({
    admin: input.admin,
    query: input.query,
    variables: input.variables,
    operation: input.operation,
    surface: input.surface,
    failureLabel: input.failureLabel,
  });
  if (body.errors?.length || !input.hasData(body)) {
    // A ShopifyReadError, not a bare Error, so the resolved-body failure carries
    // the SAME structured facts as the transport failures runShopifyGraphqlRead
    // throws. This is the path a missing scope actually takes: Shopify answers
    // HTTP 200 with a top-level ACCESS_DENIED, so the code is the only signal
    // there is, and app.catalog.tsx branches on it to raise the reapprove
    // banner. Joining the messages for humans, as before.
    throw new ShopifyReadError(
      body.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join("; ") || input.emptyMessage,
      {
        graphqlErrorCodes: (body.errors ?? [])
          .map((error) => error.extensions?.code)
          .filter((code): code is string => Boolean(code)),
      },
    );
  }
  return body;
}

export async function getShopifyProductsPage(
  admin: AdminGraphqlClient,
  params: ShopifyProductsPageParams,
): Promise<ShopifyProductsPage> {
  const body = await runQuery<ProductsResponseBody>({
    admin,
    query: PRODUCTS_QUERY,
    variables: variablesFor(params),
    operation: "products",
    surface: "INTERACTIVE",
    failureLabel: "Shopify product list",
    emptyMessage: "Shopify returned no product data",
    hasData: (b) => Boolean(b.data?.products),
  });

  const connection = body.data!.products!;
  const pageInfo = connection.pageInfo ?? {};
  return {
    products: (connection.edges ?? []).map(({ node }) => productFromNode(node)),
    pageInfo: {
      hasNextPage: pageInfo.hasNextPage ?? false,
      hasPreviousPage: pageInfo.hasPreviousPage ?? false,
      startCursor: pageInfo.startCursor ?? null,
      endCursor: pageInfo.endCursor ?? null,
    },
  };
}

/** Display rows for the locally paginated views. Preserves the order of
 *  `ids`; products deleted since the sweep simply drop out. */
export async function getShopifyProductsByIds(
  admin: AdminGraphqlClient,
  ids: string[],
): Promise<ShopifyProductListItem[]> {
  if (ids.length === 0) return [];
  const body = await runQuery<NodesResponseBody>({
    admin,
    query: PRODUCTS_BY_IDS_QUERY,
    variables: { ids },
    operation: "productsByIds",
    surface: "INTERACTIVE",
    failureLabel: "Shopify product lookup",
    emptyMessage: "Shopify returned no product data",
    hasData: (b) => Array.isArray(b.data?.nodes),
  });
  return (body.data!.nodes ?? [])
    .filter((node): node is ProductNode => Boolean(node?.id))
    .map((node) => productFromNode(node));
}

/** Money scalar ("12.34") to integer cents; null when absent or unparsable. */
export function moneyToCents(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100);
}

/** A partial sweep can cut a product in half at the page cap; comparing
 *  against half a product would report phantom variant drift and wrong SKU
 *  sets. Drop the trailing product's rows — it may continue past the cap —
 *  so every product that survives the sweep is known-complete. */
function dropTruncatedTrailingProduct(
  rows: SweepVariantRow[],
): SweepVariantRow[] {
  if (rows.length === 0) return rows;
  const lastProductId = rows[rows.length - 1].productId;
  const trimmed = rows.filter((row) => row.productId !== lastProductId);
  // Defensive: never trim the sweep down to nothing.
  return trimmed.length > 0 ? trimmed : rows;
}

/** What the crawl knows after each page comes back. Handed to `onPage` so a
 *  caller can act on it DURING the crawl rather than after it. */
interface VariantSweepProgress {
  /** 0-based index of the page that just landed. */
  pageIndex: number;
  /** Variants accumulated so far, across every page of this crawl. */
  variants: number;
  /** Same fields as on the finished VariantSweep. Known from page 0 onward,
   *  which is the point: a crawl that later fails still measured the store. */
  expectedVariants: number | null;
  expectedVariantsPrecision: string | null;
}

export interface SweepShopifyVariantsOptions {
  /** Called after every page. Two jobs, both of which need to happen DURING a
   *  crawl that runs for minutes, in proportion to SWEEP_MAX_PAGES:
   *
   *  1. stamp the worker loop's progress heartbeat, so a long-but-healthy crawl
   *     is not reported as one impossibly long in-flight pass (which would turn
   *     /readyz red and can fail a deploy), and
   *  2. surface `expectedVariants` as soon as page 0 answers, so the store-size
   *     measurement survives a crawl that fails later, which is exactly what
   *     the largest stores, the ones the measurement exists to size, do.
   *
   *  Must not throw: it runs inside the crawl and a raising observer would fail
   *  the whole rebuild. Callers keep it to a log line and a counter stamp. */
  onPage?: (progress: VariantSweepProgress) => void;
}

/** Every variant SKU + price in the store, flattened, for matching against
 *  the cached Square catalog. Sequential pages; bounded by SWEEP_MAX_PAGES. */
export async function sweepShopifyVariants(
  admin: AdminGraphqlClient,
  options: SweepShopifyVariantsOptions = {},
): Promise<VariantSweep> {
  const variants: SweepVariantRow[] = [];
  let shopCurrency: string | null = null;
  let after: string | null = null;
  let partial = false;
  let expectedVariants: number | null = null;
  let expectedVariantsPrecision: string | null = null;

  for (let pageIndex = 0; ; pageIndex += 1) {
    if (pageIndex >= SWEEP_MAX_PAGES) {
      partial = true;
      break;
    }

    // The store-wide count is the same on every page and is not free to compute
    // on a large catalog, so ask for it once and let @include skip the field on
    // every page after the first.
    const withCount = pageIndex === 0;
    const body: VariantSweepResponseBody =
      await runQuery<VariantSweepResponseBody>({
        admin,
        query: VARIANT_SWEEP_QUERY,
        variables: { first: SWEEP_PAGE_SIZE, after, withCount },
        operation: "variantSweep",
        // The crawl only ever runs off the request path: runCatalogRebuildJob is
        // its ONE caller, and the Sidekick index refresh does not crawl at all:
        // it enqueues that same durable job and is fed the crawl's result. So the
        // sweep gets the resumable WORKER budget: it can afford to wait out a
        // real throttle window, and a page it gives up on is re-crawled by the
        // next rebuild.
        surface: "WORKER",
        failureLabel: "Shopify variant sweep",
        emptyMessage: "Shopify returned no variant data",
        hasData: (b) => Boolean(b.data?.productVariants),
      });

    shopCurrency = body.data?.shop?.currencyCode ?? shopCurrency;
    if (withCount) {
      const counted = body.data?.productVariantsCount;
      expectedVariants =
        typeof counted?.count === "number" ? counted.count : null;
      expectedVariantsPrecision = counted?.precision ?? null;
    }

    for (const node of body.data?.productVariants?.nodes ?? []) {
      const product = node.product;
      if (!product?.id) continue;
      variants.push({
        variantId: node.id ?? "",
        variantTitle: node.title ?? null,
        sku: node.sku ?? null,
        priceCents: moneyToCents(node.price),
        inventoryQuantity: node.inventoryQuantity ?? null,
        productId: product.id,
        productTitle: product.title ?? "",
        productStatus: product.status ?? "ACTIVE",
        productType: product.productType?.trim() || null,
        productTotalInventory: product.totalInventory ?? 0,
        productCreatedAtMs: timestampMs(product.createdAt),
        productUpdatedAtMs: timestampMs(product.updatedAt),
        variantImageUrl: node.image?.url ?? null,
        productImageUrl: product.featuredMedia?.preview?.image?.url ?? null,
      });
    }

    // After the rows are folded in, before the next page is asked for: the
    // observer sees a consistent count, and the heartbeat it stamps covers the
    // wait for the NEXT page, which is where a throttled crawl spends its time.
    options.onPage?.({
      pageIndex,
      variants: variants.length,
      expectedVariants,
      expectedVariantsPrecision,
    });

    const pageInfo = body.data?.productVariants?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }

  return {
    variants: partial ? dropTruncatedTrailingProduct(variants) : variants,
    shopCurrency,
    partial,
    expectedVariants,
    expectedVariantsPrecision,
  };
}
