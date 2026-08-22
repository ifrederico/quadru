import { Fragment, useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useNavigation,
  useRouteError,
  useSearchParams,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import {
  confirmSuggestedLink,
  disconnectProductLink,
  getComparisonContextWithAutomaticLinks,
  listBrokenProductLinks,
  relinkProductLink,
  repairProductLinkVariants,
  type BrokenProductLink,
  type VariantRepairResult,
} from "../.server/catalog-links";
import {
  buildCatalogMetrics,
  countCatalogViews,
} from "../.server/catalog-overview";
import { SquareCatalogWritePermissionError } from "../.server/square/catalog-mutations";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import { getShopSettings } from "../.server/shop-settings";
import { SQUARE_CATALOG_WRITE_SCOPES } from "../.server/square/oauth";
import { refreshSingleItem } from "../.server/square/refresh";
import {
  buildPublishPreview,
  publishProductToSquare,
} from "../.server/square/publish";
import {
  handleSquareImportIntent,
  handleSquareItemLifecycleIntent,
} from "../.server/square-item-actions";
import { isShopifyAccessDenied } from "../.server/shopify/call";
import { getShopifyProductForSquare } from "../.server/shopify/product-for-square";

import {
  clearComparisonContextCache,
  comparisonBelongsToView,
  evictProductsFromSweep,
  getVariantSweep,
  type ComparisonContext,
  type DriftField,
  type MatchKind,
  type ShopifyProductSummary,
  type SquareItemSummary,
  type SquareVariationSummary,
} from "../.server/catalog-compare";
import { buildSkuRows, loadSquareVariationRows } from "../.server/sku-rows";
import { SkuSuggestionScopeError } from "../.server/sku-input-scope";
import {
  SkuSuggestionUnavailableError,
  suggestSkuForShop,
} from "../.server/sku-suggestion";
import { catalogRefusalMessage } from "../lib/sku-catalog-recommendation";
import { deleteSidekickShopifyProducts } from "../.server/sidekick-read-model";
import {
  SHOPIFY_PRODUCTS_PAGE_SIZE,
  getShopifyProductsByIds,
  parseShopifyProductsParams,
  type CompareView,
  type ShopifyProductListItem,
  type ShopifyProductsPageParams,
} from "../.server/shopify-products";
import {
  DEFAULT_CATALOG_SORT,
  compareCatalogSku,
  minSku,
  naturalCatalogSortDir,
  type CatalogSortDir,
  type CatalogSortField,
} from "../lib/catalog-sort";
import { DebouncedSearchField } from "../components/DebouncedSearchField";
import { PolarisPaginatedTable } from "../components/PolarisPaginatedTable";
import {
  SKU_SUGGEST_MODAL_ID,
  SkuSuggestModal,
} from "../components/SkuSuggest";
import {
  DISCLOSURE_CELL_FILL_CLASS,
  SKU_VARIANTS_BUTTON_STYLES,
  VariantsCell,
  disclosureCellProps,
} from "../components/SkuVariantsPopover";
import { TruncatedName } from "../components/TruncatedName";
import { CatalogMetricsBar } from "../components/CatalogMetricsBar";
import { FooterHelp } from "../components/FooterHelp";
import {
  PopoverOption,
  SelectPopoverFilter,
} from "../components/SelectPopoverFilter";
import { QuickImportAction } from "../components/QuickImportAction";
import { RelativeTime } from "../components/RelativeTime";
import {
  SquareProductExportModal,
  useSquareProductExport,
  type SquareProductExportItem,
} from "../components/SquareProductExport";
import { TableRowHoverWash } from "../components/TableRowHoverWash";
import { Thumbnail } from "../components/Thumbnail";
import { useTableVariant } from "../components/useTableVariant";
import { SWEEP_VARIANT_CEILING } from "../lib/catalog-limits";
import { formatMoney, formatPriceRange } from "../lib/format";
import {
  buildSkuCsv,
  filterSkuRowsForExport,
  type SkuCsvExportScope,
} from "../lib/sku-csv";
import type { RulePlatform } from "../lib/rules";
import { authenticate } from "../shopify.server";

interface MatchInfo {
  /** `unknown` means the product appeared after the variant sweep (it is at
   *  most a minute old) — there is nothing to compare yet. */
  kind: MatchKind | "unknown";
  linked: boolean;
  matchCount: number;
  drift: DriftField[];
  /** A platform rule and reality disagree. See rowStateFor: a violation
   *  outranks `kind` in the state icon column. */
  ruleViolation: RulePlatform | null;
  square: {
    squareItemId: string;
    name: string;
    inventoryTotal: number | null;
    priceLabel: string;
    /** The Square item's variations, counted in the comparison card. */
    variations: SquareVariationCell[];
  } | null;
}

/** One line of the row's variant popover, Shopify side. */
interface ShopifyVariantCell {
  variantId: string;
  title: string | null;
  sku: string | null;
  inventoryQuantity: number | null;
  priceCents: number | null;
}

/** One line of the row's variant popover, Square side. */
interface SquareVariationCell {
  id: string;
  name: string | null;
  sku: string | null;
  inventoryTotal: number | null;
  priceLabel: string;
}

type ShopifyRow = ShopifyProductListItem & {
  match: MatchInfo;
  priceLabel: string | null;
  variants: ShopifyVariantCell[];
};

function variationCellFor(
  variation: SquareVariationSummary,
): SquareVariationCell {
  return {
    id: variation.squareVariationId,
    name: variation.name,
    sku: variation.sku,
    inventoryTotal: variation.inventoryTotal,
    priceLabel:
      variation.pricingType === "VARIABLE_PRICING"
        ? "Variable"
        : (formatMoney(variation.priceCents, variation.currency) ?? "—"),
  };
}

interface SquareRow {
  id: string;
  squareItemId: string;
  name: string;
  status: string;
  imageUrl: string | null;
  inventoryTotal: number | null;
  priceLabel: string;
  variations: SquareVariationCell[];
  /** True when a SHOPIFY-platform rule says this item shouldn't exist in
   *  Square at all. */
  ruleViolation: boolean;
  /** True when a SQUARE-platform rule explains why this item is Square-only:
   *  silenced, but visible with a covered marker. */
  ruleCovered: boolean;
}

interface PaginationInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

function squareCellFor(item: SquareItemSummary): MatchInfo["square"] {
  return {
    squareItemId: item.squareItemId,
    name: item.name,
    inventoryTotal: item.inventoryTotal,
    priceLabel: formatPriceRange({
      priceMinCents: item.priceMinCents,
      priceMaxCents: item.priceMaxCents,
      hasVariablePrice: item.hasVariablePrice,
      currency: item.currency,
    }),
    variations: item.variations.map(variationCellFor),
  };
}

function matchInfoFor(
  context: ComparisonContext,
  productId: string,
): MatchInfo {
  const comparison = context.comparisons.get(productId);
  if (!comparison) {
    return {
      kind: "unknown",
      linked: false,
      matchCount: 0,
      drift: [],
      ruleViolation: null,
      square: null,
    };
  }
  return {
    kind: comparison.kind,
    linked: comparison.linked,
    matchCount: comparison.matchCount,
    drift: comparison.drift,
    ruleViolation: comparison.ruleViolation,
    square: comparison.squareItem ? squareCellFor(comparison.squareItem) : null,
  };
}

function shopifyPriceLabelFor(
  context: ComparisonContext,
  productId: string,
): string | null {
  const summary = context.summaries.get(productId);
  if (
    !summary ||
    summary.priceMinCents === null ||
    summary.priceMaxCents === null
  ) {
    return null;
  }
  return formatPriceRange({
    priceMinCents: summary.priceMinCents,
    priceMaxCents: summary.priceMaxCents,
    hasVariablePrice: false,
    currency: context.shopCurrency,
  });
}

function toShopifyRow(
  context: ComparisonContext,
  product: ShopifyProductListItem,
): ShopifyRow {
  return {
    ...product,
    match: matchInfoFor(context, product.id),
    priceLabel: shopifyPriceLabelFor(context, product.id),
    variants: (context.summaries.get(product.id)?.variants ?? []).map(
      (variant) => ({
        variantId: variant.variantId,
        title: variant.title,
        sku: variant.sku,
        inventoryQuantity: variant.inventoryQuantity,
        priceCents: variant.priceCents,
      }),
    ),
  };
}

/** Search matches the name or any variant-level SKU — SKUs live on
 *  variants, so a title-only match would make products findable everywhere
 *  except here. SKUs are stored normalized (uppercased). */
function matchesSearch(
  q: string | null,
  name: string,
  skus: string[],
): boolean {
  if (!q) return true;
  const needle = q.trim().toLowerCase();
  return (
    name.toLowerCase().includes(needle) ||
    skus.some((sku) => sku.toLowerCase().includes(needle))
  );
}

function localPagination(page: number, total: number): PaginationInfo {
  const start = page * SHOPIFY_PRODUCTS_PAGE_SIZE;
  return {
    hasPreviousPage: page > 0,
    hasNextPage: start + SHOPIFY_PRODUCTS_PAGE_SIZE < total,
    startCursor: null,
    endCursor: null,
  };
}

interface SortableEntry {
  id: string;
  name: string;
  /** The product's minimum SKU across its variants (see minSku); null when
   *  no variant has one. Also what the SKU column shows for a multi-variant
   *  product, so this is the single source both read from. */
  sku: string | null;
  stock: number | null;
  price: number | null;
  /** Epoch ms the product/item was created; null when unknown. */
  added: number | null;
  /** Epoch ms the product/item last changed at its source — for a matched
   *  pair, whichever side changed most recently. Null when unknown. */
  updated: number | null;
}

function compareEntries(
  a: SortableEntry,
  b: SortableEntry,
  sort: CatalogSortField,
  dir: CatalogSortDir,
): number {
  const flip = dir === "desc" ? -1 : 1;
  let primary = 0;
  if (sort === "name") {
    primary = a.name.localeCompare(b.name) * flip;
  } else if (sort === "sku") {
    primary = compareCatalogSku(a.sku, b.sku, dir);
  } else {
    const av =
      sort === "stock"
        ? a.stock
        : sort === "price"
          ? a.price
          : sort === "updated"
            ? a.updated
            : a.added;
    const bv =
      sort === "stock"
        ? b.stock
        : sort === "price"
          ? b.price
          : sort === "updated"
            ? b.updated
            : b.added;
    // Unknown values sort last regardless of direction.
    if (av === null || bv === null)
      primary = av === bv ? 0 : av === null ? 1 : -1;
    else primary = (av - bv) * flip;
  }
  return primary || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** The pair-aware "last updated" stamp for a Shopify product: whichever side
 *  changed most recently — the product itself, or the Square item its
 *  comparison pairs it with. The primary-source setting decides who WINS a
 *  conflict; recency is about what MOVED, wherever that happened. */
function pairUpdatedMs(
  context: ComparisonContext,
  summary: ShopifyProductSummary,
): number | null {
  const square =
    context.comparisons.get(summary.id)?.squareItem?.sourceUpdatedAtMs ?? null;
  // `?? null` and not the bare field: a snapshot persisted before
  // productUpdatedAtMs existed deserializes to undefined, which would slip
  // past the null check and turn Math.max into NaN — an unsortable value
  // compareEntries cannot detect.
  const shopify = summary.updatedAtMs ?? null;
  if (shopify === null) return square;
  if (square === null) return shopify;
  return Math.max(shopify, square);
}

/** Rows of the main (6-column) table: a Shopify product annotated with its
 *  match, or — in the All view only — a Square item with no Shopify
 *  counterpart, rendered in the same columns with the Shopify side dashed. */
type CatalogRow =
  ({ kind: "shopify" } & ShopifyRow) | ({ kind: "square" } & SquareRow);

function toSquareRow(
  context: ComparisonContext,
  item: SquareItemSummary,
): SquareRow {
  return {
    id: item.id,
    squareItemId: item.squareItemId,
    name: item.name,
    status: item.status,
    imageUrl: item.imageUrl,
    inventoryTotal: item.inventoryTotal,
    priceLabel: squareCellFor(item)!.priceLabel,
    variations: item.variations.map(variationCellFor),
    // Consumed here, not returned: the context's Sets would not survive
    // serialization through the loader.
    ruleViolation: context.squareRuleViolations.has(item.id),
    ruleCovered: context.squareRuleCovered.has(item.id),
  };
}

// The All view is the union of both catalogs: every Shopify product from the
// sweep plus every Square item with no Shopify counterpart, sorted together
// by name and paginated locally. The visible Shopify page is then fetched
// live for display fidelity (thumbnails, exact titles).
async function loadAllView(
  admin: Parameters<typeof getShopifyProductsByIds>[0],
  context: ComparisonContext,
  params: ShopifyProductsPageParams,
): Promise<{
  rows: CatalogRow[];
  pagination: PaginationInfo;
  /** Products the display fetch found deleted since the sweep. */
  missingProductIds: string[];
}> {
  const matchesStatus = (status: string) =>
    (params.status ? status === params.status : true) &&
    (!params.hideArchived || status !== "ARCHIVED");

  const candidates: Array<
    | (SortableEntry & { type: "shopify" })
    | (SortableEntry & { type: "square"; item: SquareItemSummary })
  > = [
    ...[...context.summaries.values()]
      .filter(
        (summary) =>
          matchesSearch(params.q, summary.title, summary.skus) &&
          matchesStatus(summary.status),
      )
      .map((summary) => ({
        type: "shopify" as const,
        id: summary.id,
        name: summary.title,
        sku: minSku(summary.skus),
        stock: summary.totalInventory,
        price: summary.priceMinCents,
        added: summary.createdAtMs,
        updated: pairUpdatedMs(context, summary),
      })),
    ...context.onlySquare
      .filter(
        (item) =>
          matchesSearch(params.q, item.name, item.skus) &&
          matchesStatus(item.status),
      )
      .map((item) => ({
        type: "square" as const,
        id: item.id,
        name: item.name,
        sku: minSku(item.skus),
        stock: item.inventoryTotal,
        price: item.priceMinCents,
        added: item.createdAtMs,
        updated: item.sourceUpdatedAtMs,
        item,
      })),
  ].sort((a, b) => compareEntries(a, b, params.sort, params.dir));

  const start = params.page * SHOPIFY_PRODUCTS_PAGE_SIZE;
  const pageSlice = candidates.slice(start, start + SHOPIFY_PRODUCTS_PAGE_SIZE);
  const ids = pageSlice.flatMap((entry) =>
    entry.type === "shopify" ? [entry.id] : [],
  );
  const products = await getShopifyProductsByIds(admin, ids);
  const productById = new Map(products.map((product) => [product.id, product]));

  const rows = pageSlice.flatMap<CatalogRow>((entry) => {
    if (entry.type === "square") {
      return [{ kind: "square", ...toSquareRow(context, entry.item) }];
    }
    // A product can vanish between the sweep and this fetch.
    const product = productById.get(entry.id);
    return product
      ? [{ kind: "shopify", ...toShopifyRow(context, product) }]
      : [];
  });
  const missingProductIds = pageSlice.flatMap((entry) =>
    entry.type === "shopify" && !productById.has(entry.id) ? [entry.id] : [],
  );

  return {
    rows,
    pagination: localPagination(params.page, candidates.length),
    missingProductIds,
  };
}

// matched | differences | only_shopify: the sweep already classified every
// product, so filter and paginate locally, then fetch just the visible page
// for display fidelity (thumbnails, exact titles).
async function loadShopifyView(
  admin: Parameters<typeof getShopifyProductsByIds>[0],
  context: ComparisonContext,
  params: ShopifyProductsPageParams,
): Promise<{
  rows: CatalogRow[];
  pagination: PaginationInfo;
  /** Products the display fetch found deleted since the sweep. */
  missingProductIds: string[];
}> {
  // Entries are built ONCE and then sorted (same shape as loadAllView):
  // building them inside the comparator would cost two map lookups and two
  // object literals per comparison, on every page load, whatever the sort.
  const candidates = [...context.summaries.values()]
    .filter((summary) =>
      comparisonBelongsToView(
        context.comparisons.get(summary.id)?.kind,
        params.view,
      ),
    )
    .filter((summary) => matchesSearch(params.q, summary.title, summary.skus))
    .filter((summary) =>
      params.status ? summary.status === params.status : true,
    )
    .filter((summary) => !params.hideArchived || summary.status !== "ARCHIVED")
    .map((summary) => ({
      id: summary.id,
      name: summary.title,
      sku: minSku(summary.skus),
      stock: summary.totalInventory,
      price: summary.priceMinCents,
      added: summary.createdAtMs,
      updated: pairUpdatedMs(context, summary),
    }))
    .sort((a, b) => compareEntries(a, b, params.sort, params.dir));

  const start = params.page * SHOPIFY_PRODUCTS_PAGE_SIZE;
  const ids = candidates
    .slice(start, start + SHOPIFY_PRODUCTS_PAGE_SIZE)
    .map((entry) => entry.id);
  const products = await getShopifyProductsByIds(admin, ids);
  const fetchedIds = new Set(products.map((product) => product.id));

  return {
    rows: products.map((product) => ({
      kind: "shopify" as const,
      ...toShopifyRow(context, product),
    })),
    pagination: localPagination(params.page, candidates.length),
    missingProductIds: ids.filter((id) => !fetchedIds.has(id)),
  };
}

function loadSquareOnlyView(
  context: ComparisonContext,
  params: ShopifyProductsPageParams,
): { rows: CatalogRow[]; pagination: PaginationInfo } {
  // Entries built once, then sorted — never inside the comparator.
  const items = context.onlySquare
    .filter((item) => matchesSearch(params.q, item.name, item.skus))
    .filter((item) => (params.status ? item.status === params.status : true))
    .filter((item) => !params.hideArchived || item.status !== "ARCHIVED")
    .map((item) => ({
      entry: {
        id: item.id,
        name: item.name,
        sku: minSku(item.skus),
        stock: item.inventoryTotal,
        price: item.priceMinCents,
        added: item.createdAtMs,
        updated: item.sourceUpdatedAtMs,
      },
      item,
    }))
    .sort((a, b) => compareEntries(a.entry, b.entry, params.sort, params.dir));

  const start = params.page * SHOPIFY_PRODUCTS_PAGE_SIZE;
  const rows = items
    .slice(start, start + SHOPIFY_PRODUCTS_PAGE_SIZE)
    .map(({ item }) => ({
      kind: "square" as const,
      ...toSquareRow(context, item),
    }));

  return { rows, pagination: localPagination(params.page, items.length) };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const params = parseShopifyProductsParams(url.searchParams);
  const storeHandle = session.shop.replace(/\.myshopify\.com$/i, "");
  const adminProductsUrl = `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/products`;

  try {
    const [connection, settings] = await Promise.all([
      getSquareConnection(session.shop),
      getShopSettings(session.shop),
    ]);
    let automaticLinksCreated = 0;

    const buildPage = async () => {
      const { context, linkedCount } =
        await getComparisonContextWithAutomaticLinks(
          admin,
          session.shop,
          settings.autoLinkEnabled,
        );
      automaticLinksCreated += linkedCount;
      const viewCounts = countCatalogViews(context);
      // Every view renders the same table; only the row set changes.
      const view =
        params.view === "only_square"
          ? {
              ...loadSquareOnlyView(context, params),
              missingProductIds: [] as string[],
            }
          : params.view === "all"
            ? await loadAllView(admin, context, params)
            : await loadShopifyView(admin, context, params);
      return {
        stats: context.stats,
        viewCounts,
        shopCurrency: context.shopCurrency,
        // P2-8.3: whether the served sweep is the durable snapshot (and how
        // old) or an empty placeholder while the first rebuild runs. Cold
        // requests no longer crawl Shopify; they serve this and queue a rebuild.
        sweepSnapshotAt: context.sweepSnapshotAt,
        sweepSyncing: context.sweepSyncing,
        sweepRebuildDeferredByFailure: context.sweepRebuildDeferredByFailure,
        ...view,
      };
    };

    let page = await buildPage();
    if (page.missingProductIds.length > 0) {
      // The display fetch found products deleted since the sweep — Shopify
      // webhook delivery is best-effort, so this is the fallback discovery
      // path. Evict the ghosts and rebuild once, so counts, rows, and
      // Sidekick's read model agree within this response.
      evictProductsFromSweep(session.shop, page.missingProductIds);
      let evicted = true;
      // WHY THE TWO FAILURES ARE TRACKED APART. Both leave the ghosts in the
      // index, but they have different causes and different diagnoses: a false
      // return means the try-lock declined, so an index flip really does hold
      // sidekick:SHOPIFY:<shop>; a THROW means the write's own transaction
      // failed (P2028, a pool timeout, a dropped connection) on a path that
      // never waits for that lock at all. Logging both as flip contention sends
      // the next reader looking at rebuild durations for a problem that is not
      // there.
      let evictionError: string | null = null;
      try {
        evicted = await deleteSidekickShopifyProducts(
          session.shop,
          page.missingProductIds,
          new Date(),
          // "inline", not the default "worker": this await sits inside a
          // merchant PAGE LOAD. On "worker" it BLOCKS on
          // sidekick:SHOPIFY:<shop>, which an index flip can hold for a full
          // SIDEKICK_FLIP_TIMEOUT_MS, so the Catalog would stall behind a
          // rebuild and then still fail once the wait exceeded the worker
          // budget. "inline" tries the lock and declines in milliseconds.
          "inline",
        );
      } catch (error) {
        // A throw here 500s the whole Catalog page. Ghost rows for one render
        // beat an error page, and the next sweep repairs them authoritatively.
        evicted = false;
        evictionError = error instanceof Error ? error.message : String(error);
        console.error(`Sidekick eviction failed for ${session.shop}`, error);
      }
      if (!evicted) {
        // Deliberately NOT the webhook path's
        // "inline-write-deferred-to-inbox-replay" envelope: same lock, same
        // decline, different recovery. Nothing replays a loader eviction, so
        // the event name has to say so — this log line is the only
        // observability the divergence window has.
        const lockHeld = evictionError === null;
        console.log(
          JSON.stringify({
            type: "sidekick-write",
            event: "inline-write-declined-without-replay",
            shop: session.shop,
            write: "catalog-missing-product-eviction",
            products: page.missingProductIds.length,
            cause: lockHeld ? "writer-lock-held" : "write-failed",
            ...(lockHeld ? {} : { error: evictionError }),
            detail: lockHeld
              ? "an index flip holds the writer lock; NOTHING replays a loader eviction " +
                "(unlike the webhook path's durable inbox), so the deleted products stay " +
                "in the Sidekick index until the next full sweep or the next page load retries"
              : "the inline eviction write itself failed (it never waits for the writer " +
                "lock, so a flip is not what stopped it); NOTHING replays a loader eviction " +
                "(unlike the webhook path's durable inbox), so the deleted products stay " +
                "in the Sidekick index until the next full sweep or the next page load retries",
          }),
        );
      }
      page = await buildPage();
    }

    // The comparison flow has already populated the short-lived sweep cache,
    // so this exposes Shopify's existing product types without another API
    // round trip.
    const skuProductTypes = [
      ...new Set(
        (await getVariantSweep(session.shop)).variants
          .map((variant) => variant.productType?.trim())
          .filter((value): value is string => Boolean(value)),
      ),
    ].sort((left, right) => left.localeCompare(right));

    // Links the lifecycle (P1-4) tombstoned — a deleted counterpart, or a
    // pair a merchant severed. The correctness paths already exclude these;
    // surfacing them here is the only place the merchant can see the broken
    // state and drive an unlink or relink.
    const brokenLinks = await listBrokenProductLinks(session.shop);

    return {
      accessDenied: false as const,
      params,
      adminProductsUrl,
      automaticLinksCreated,
      brokenLinks,
      // The discrepancy banner only makes sense once a sync pair exists —
      // that's when Review and sync is the resolution path.
      syncPairLinked: Boolean(
        settings.squareSyncLocationId && settings.shopifyLocationGid,
      ),
      stats: page.stats,
      metrics: await buildCatalogMetrics(
        session.shop,
        page.viewCounts,
        Boolean(connection?.catalogSyncedAt),
      ),
      canWriteCatalog: connection
        ? hasSquareScopes(connection.scopes, SQUARE_CATALOG_WRITE_SCOPES)
        : false,
      shopCurrency: page.shopCurrency,
      rows: page.rows,
      pagination: page.pagination,
      skuProductTypes,
      // Freshness of the Shopify data on this page (P2-8.3). `building` means no
      // snapshot exists yet and the first rebuild is running; `stale` means an
      // older snapshot is shown while a rebuild refreshes it. Either way the
      // page never blocked on a live crawl.
      catalogSnapshot: {
        building: page.sweepSyncing && page.sweepSnapshotAt === null,
        stale: page.sweepSyncing && page.sweepSnapshotAt !== null,
        // No snapshot AND nothing queued to build one, because the shop's last
        // rebuild dead-lettered inside the failure cooldown. Distinct from
        // `building` on purpose: the page is empty either way, but only one of
        // the two is going to fill in on its own shortly.
        rebuildFailed: page.sweepRebuildDeferredByFailure,
        snapshotAt: page.sweepSnapshotAt
          ? page.sweepSnapshotAt.toISOString()
          : null,
      },
    };
  } catch (error) {
    // Structured, not a regex over the message. The message this used to match
    // is provider prose that now carries a slice of the error response body
    // (shopify/call.ts), so /access denied|access scope|permission/ both MISSED
    // the case it was written for (a bare "Shopify product list failed (403)"
    // contains none of those words) and could start matching an unrelated 5xx
    // whose body happens to mention a permission, silently swapping a real
    // outage for a reapprove banner. isShopifyAccessDenied reads the top-level
    // GraphQL ACCESS_DENIED code or the HTTP 403 instead, which is how Shopify
    // actually reports a missing scope.
    if (isShopifyAccessDenied(error)) {
      return {
        accessDenied: true as const,
      };
    }
    throw error;
  }
};

// Why a variant repair couldn't run, in merchant language. Every arm is a
// no-op on the server, so the copy always says what to do instead.
const VARIANT_REPAIR_FAILURE_COPY: Record<
  Extract<VariantRepairResult, { ok: false }>["reason"],
  string
> = {
  not_found: "That link no longer exists.",
  not_active: "This pair is broken at the product level: relink it instead.",
  objects_missing:
    "One of these products no longer exists. Unlink or relink this pair.",
  no_pairs:
    "Nothing left to repair, or these variants no longer share matching SKUs. Fix the SKUs, or unlink this pair.",
  would_hide:
    "Repairing part of this pair would hide the variants that still have no matching SKU. Fix those SKUs first, or unlink this pair.",
};

// Same contract as the Square Products page: writes touch Square only, and
// every failure mode maps to a distinct flag the row component can toast.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "export-preview") {
    const productId = String(formData.get("productId") ?? "");
    if (!productId) return { ok: false as const };

    try {
      const product = await getShopifyProductForSquare(admin, productId);
      const preview = await buildPublishPreview(session.shop, product);
      return { preview };
    } catch (error) {
      if (error instanceof Response) {
        return { exportError: await error.text() };
      }
      console.error(
        `Failed to build export preview for product ${productId}`,
        error,
      );
      return { exportError: "Could not load the export preview. Try again." };
    }
  }

  if (intent === "export-item") {
    const productId = String(formData.get("productId") ?? "");
    if (!productId) return { ok: false as const };
    const productType = String(formData.get("productType") ?? "");
    const categoryId = String(formData.get("categoryId") ?? "");
    const taxId = String(formData.get("taxId") ?? "");
    const uploadImage = formData.get("uploadImage") === "true";

    try {
      const product = await getShopifyProductForSquare(admin, productId);
      const result = await publishProductToSquare(session.shop, product, {
        productType,
        categoryIds: categoryId ? [categoryId] : [],
        taxIds: taxId ? [taxId] : [],
        uploadImage,
      });
      clearComparisonContextCache(session.shop);

      try {
        // trustUncached: the id came from Square's own create response, and
        // seeding the cache row is what flips this row to matched right away.
        await refreshSingleItem(session.shop, result.itemId, {
          trustUncached: true,
        });
      } catch (error) {
        console.error(
          `Failed to refresh newly exported Square item ${result.itemId}`,
          error,
        );
      }

      return {
        exported: true as const,
        itemName: result.itemName,
        imageWarning: result.image.warning,
      };
    } catch (error) {
      if (error instanceof SquareCatalogWritePermissionError) {
        return { writePermissionRequired: true as const };
      }
      if (error instanceof Response) {
        return { exportError: await error.text() };
      }
      console.error(`Failed to export product ${productId} to Square`, error);
      return { exportError: "Could not export this product. Try again." };
    }
  }

  if (intent === "import-preview" || intent === "import-item") {
    const squareItemId = String(formData.get("squareItemId") ?? "");
    if (!squareItemId) return { ok: false as const };

    return handleSquareImportIntent(intent, {
      admin,
      shop: session.shop,
      squareItemId,
      uploadImage: formData.get("uploadImage") === "true",
    });
  }

  if (intent === "confirm-link") {
    const productId = String(formData.get("productId") ?? "");
    const squareItemId = String(formData.get("squareItemId") ?? "");
    if (!productId || !squareItemId) return { ok: false as const };

    try {
      await confirmSuggestedLink(admin, session.shop, productId, squareItemId);
      clearComparisonContextCache(session.shop);
      return { linkConfirmed: true as const };
    } catch (error) {
      console.error(
        `Failed to confirm the match for product ${productId}`,
        error,
      );
      return {
        confirmError:
          error instanceof Error && /no longer current/.test(error.message)
            ? "This suggestion changed. Refresh and try again."
            : "Could not confirm this match. Try again.",
      };
    }
  }

  if (intent === "repair-broken-variants") {
    const linkId = String(formData.get("linkId") ?? "");
    if (!linkId) return { ok: false as const };

    try {
      const result = await repairProductLinkVariants(
        admin,
        session.shop,
        linkId,
      );
      if (!result.ok) {
        return { brokenLinkError: VARIANT_REPAIR_FAILURE_COPY[result.reason] };
      }
      // unresolved > 0 means the current SKUs only covered part of the break.
      // Those grains were deliberately left in place, so this link stays in the
      // broken list — say so, rather than letting the toast imply the pair is
      // whole again.
      return {
        variantsRepaired: result.repaired,
        variantsUnresolved: result.unresolved,
      };
    } catch (error) {
      console.error(`Failed to repair variant links for ${linkId}`, error);
      return { brokenLinkError: "Could not repair this link. Try again." };
    }
  }

  if (intent === "unlink-broken" || intent === "relink-broken") {
    const linkId = String(formData.get("linkId") ?? "");
    if (!linkId) return { ok: false as const };

    try {
      const changed =
        intent === "unlink-broken"
          ? // includeActive lets the merchant retire a pair whose PRODUCT link
            // is still ACTIVE but whose variant grains broke — the one case
            // this page lists an ACTIVE link as needing attention.
            // disconnectProductLink still refuses any link that isn't actually
            // broken at one grain or the other, so a crafted linkId can't sever
            // a healthy pairing.
            await disconnectProductLink(session.shop, linkId, {
              includeActive: true,
            })
          : await relinkProductLink(session.shop, linkId);
      // The tombstone never suppressed the pair in the comparison (that reads
      // ACTIVE only), but relinking releases its unique slot, so drop the
      // cached context to be safe.
      clearComparisonContextCache(session.shop);
      return intent === "unlink-broken"
        ? { linkUnlinked: changed }
        : { linkRelinked: changed };
    } catch (error) {
      console.error(
        `Failed to ${intent === "unlink-broken" ? "unlink" : "relink"} broken link ${linkId}`,
        error,
      );
      return { brokenLinkError: "Could not update this link. Try again." };
    }
  }

  // Unarchiving is deliberately not offered here: this page lists archived
  // Square items but leaves restoring them to the Square Products page, so the
  // intent never reaches the shared handler from the Catalog.
  if (intent === "archive-item" || intent === "delete-item") {
    const squareItemId = String(formData.get("squareItemId") ?? "");
    if (!squareItemId) return { ok: false as const };

    return handleSquareItemLifecycleIntent(intent, {
      shop: session.shop,
      squareItemId,
    });
  }

  if (intent === "suggest-sku") {
    const name = String(formData.get("name") ?? "").trim();
    if (!name) {
      return { suggestError: "Enter a product name to base the SKU on." };
    }
    if (name.length > 200) {
      return { suggestError: "Keep the product name under 200 characters." };
    }
    const productType =
      String(formData.get("productType") ?? "").trim() || null;
    const variant = String(formData.get("variant") ?? "").trim() || null;
    const notes = String(formData.get("notes") ?? "").trim() || null;
    const salesChannel = String(formData.get("salesChannel") ?? "");
    if (salesChannel !== "shopify" && salesChannel !== "square") {
      return { suggestError: "Choose Shopify or Square as the sales channel." };
    }
    if (
      (productType?.length ?? 0) > 255 ||
      (variant?.length ?? 0) > 200 ||
      (notes?.length ?? 0) > 500
    ) {
      return { suggestError: "One of the suggestion fields is too long." };
    }
    try {
      return {
        suggestion: await suggestSkuForShop(session.shop, {
          name,
          productType,
          variant,
          salesChannel,
          notes,
        }),
      };
    } catch (error) {
      if (error instanceof SkuSuggestionScopeError) {
        return { suggestError: error.message };
      }
      // The modal's own defaults ("No product type") land here, and "try
      // again" would send the merchant round the same loop. When the engine
      // named what it could not prove, say that instead, including the store's
      // own labels when what it could not prove is which of them to use.
      if (error instanceof SkuSuggestionUnavailableError && error.refusal) {
        return { suggestError: catalogRefusalMessage(error.refusal) };
      }
      console.error("Failed to build a SKU suggestion", error);
      return { suggestError: "Could not build a suggestion. Try again." };
    }
  }

  if (intent === "export-csv") {
    const scopeField = String(formData.get("scope") ?? "all");
    const scope: SkuCsvExportScope =
      scopeField === "view" ||
      scopeField === "search" ||
      scopeField === "selected"
        ? scopeField
        : "all";
    // Malformed selection payloads read as empty, which exports nothing —
    // never silently everything.
    let selectedIds: string[] = [];
    try {
      const parsed: unknown = JSON.parse(
        String(formData.get("selected") ?? "[]"),
      );
      if (Array.isArray(parsed)) {
        selectedIds = parsed.filter(
          (id): id is string => typeof id === "string",
        );
      }
    } catch {
      selectedIds = [];
    }
    const viewField = String(formData.get("view") ?? "all");
    const view: CompareView =
      viewField === "matched" ||
      viewField === "differences" ||
      viewField === "only_shopify" ||
      viewField === "only_square"
        ? viewField
        : "all";

    try {
      const [sweep, variations] = await Promise.all([
        getVariantSweep(session.shop),
        loadSquareVariationRows(session.shop),
      ]);
      const exportRows = filterSkuRowsForExport(
        buildSkuRows(sweep.variants, variations, sweep.shopCurrency),
        scope,
        view,
        String(formData.get("q") ?? ""),
        selectedIds,
      );
      return {
        csv: buildSkuCsv(exportRows, {
          bom: formData.get("format") !== "plain",
        }),
        csvCount: exportRows.length,
      };
    } catch (error) {
      console.error("Failed to build the inventory CSV export", error);
      return { csvError: "Could not build the export. Try again." };
    }
  }

  return { ok: false as const };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

/** The page's single export-confirmation modal. One element for the whole
 *  table, not one per row: the row buttons point their `commandFor` here and
 *  hand the controller the product the modal should describe. */
const SQUARE_EXPORT_MODAL_ID = "catalog-square-export-modal";

// Each row owns its own confirm fetcher, so a click's busy and error state
// stays scoped to the product being acted on. Export is different: the page
// renders ONE export modal (see SQUARE_EXPORT_MODAL_ID) and this button only
// names the row it should describe, because a modal per row meant every
// Polaris warning the modal emits was logged once per row and the page
// carried hundreds of hidden modal nodes.
//
// The cell itself is contextual — confirm for an unambiguous suggestion,
// export for rows with no Square match (the preview modal stays: exporting
// creates real items in the merchant's POS), a quiet check once linked, and
// nothing for multi-match suggestions (the SKU collision has to be resolved
// first). Once exported or confirmed, revalidation swaps the cell on its own.
function ProductRowAction({
  row,
  canWriteCatalog,
  onExport,
}: {
  row: ShopifyRow;
  canWriteCatalog: boolean;
  onExport: (item: SquareProductExportItem) => void;
}) {
  const shopify = useAppBridge();
  const confirmFetcher = useFetcher<typeof action>();
  const confirmBusy = confirmFetcher.state !== "idle";
  const linkConfirmed =
    confirmFetcher.data && "linkConfirmed" in confirmFetcher.data
      ? confirmFetcher.data.linkConfirmed
      : false;
  const confirmError =
    confirmFetcher.data && "confirmError" in confirmFetcher.data
      ? confirmFetcher.data.confirmError
      : null;

  useEffect(() => {
    if (linkConfirmed) {
      shopify.toast.show(`${row.title} linked to its Square item`);
    } else if (confirmError) {
      shopify.toast.show(confirmError, { isError: true });
    }
  }, [linkConfirmed, confirmError, row.title, shopify]);

  // Rows that already have a Square counterpart don't get an export option.
  const canExport = row.match.square === null;
  // Only an unambiguous suggestion is one-click confirmable; multi-matches
  // need the merchant to resolve the SKU collision first.
  const canConfirm =
    row.match.kind === "suggested" &&
    row.match.matchCount === 1 &&
    row.match.square !== null;
  // Linked one way or another — the row's action is done.
  const isLinked = row.match.square !== null && row.match.kind !== "suggested";

  return (
    <s-box inlineSize="32px">
      {canConfirm && (
        <s-tooltip id={`confirm-tip-${row.legacyResourceId}`}>
          Confirm match
        </s-tooltip>
      )}
      {canConfirm && (
        <s-button
          icon="link"
          variant="tertiary"
          accessibilityLabel={`Confirm match for ${row.title}`}
          interestFor={`confirm-tip-${row.legacyResourceId}`}
          disabled={confirmBusy}
          loading={confirmBusy}
          onClick={() =>
            confirmFetcher.submit(
              {
                intent: "confirm-link",
                productId: row.id,
                squareItemId: row.match.square!.squareItemId,
              },
              { method: "post" },
            )
          }
        />
      )}
      {canExport && (
        <s-tooltip id={`export-tip-${row.legacyResourceId}`}>
          Export to Square
        </s-tooltip>
      )}
      {canExport && (
        <s-button
          icon="export"
          variant="tertiary"
          accessibilityLabel={`Export ${row.title} to Square`}
          interestFor={`export-tip-${row.legacyResourceId}`}
          disabled={!canWriteCatalog}
          commandFor={SQUARE_EXPORT_MODAL_ID}
          command="--show"
          onClick={() =>
            onExport({
              productId: row.id,
              legacyResourceId: row.legacyResourceId,
              title: row.title,
            })
          }
        />
      )}
      {isLinked && (
        <s-box paddingInlineStart="small-400">
          <s-icon
            type="check"
            color="subdued"
            interestFor={`in-square-${row.legacyResourceId}`}
          />
          <s-tooltip id={`in-square-${row.legacyResourceId}`}>
            In Square
          </s-tooltip>
        </s-box>
      )}
    </s-box>
  );
}

/** SKU column: a single variant shows its own SKU. A multi-variant product
 *  shows its lowest SKU (the same value the SKU sort uses) plus a count of
 *  the other variants that also have one, for example "TEA-001 +3". This
 *  lets a merchant scan and sort by a real SKU value instead of a rollup
 *  label. A product with no SKU on any variant still shows "No SKUs". The
 *  reserve keeps the cell footprint constant, so a long SKU can't reflow
 *  the table (s-table has no column sizing).
 *
 *  Inert text, with no opener of its own: the Variants cell beside it
 *  already lists every variant name and SKU. */
function SkuCell({ skus }: { skus: Array<string | null> }) {
  const withSku = skus.filter((sku): sku is string => sku !== null);
  if (skus.length <= 1 || withSku.length === 0) {
    return (
      <TruncatedName maxWidth={120} reserve>
        {skus.length <= 1 ? (
          (skus[0] ?? <s-text color="subdued">No SKU</s-text>)
        ) : (
          <s-text color="subdued">No SKUs</s-text>
        )}
      </TruncatedName>
    );
  }
  return (
    <TruncatedName maxWidth={120} reserve>
      {minSku(withSku)}
      {withSku.length > 1 && (
        <s-text color="subdued"> +{withSku.length - 1}</s-text>
      )}
    </TruncatedName>
  );
}

function StatusBadge({ status }: { status: string }) {
  if (status === "ACTIVE") return <s-badge tone="success">Active</s-badge>;
  if (status === "DRAFT") return <s-badge tone="info">Draft</s-badge>;
  if (status === "ARCHIVED") return <s-badge tone="neutral">Archived</s-badge>;
  return <s-badge>{status}</s-badge>;
}

const CHANNEL_CELL_BUTTON_CLASS = "channel-cell-button";

// Native button, not s-clickable: s-clickable's hover wash paints a box far
// larger than the text — the same reason ChipPickerField and
// SelectPopoverField use native buttons. Font and color inherit, and the
// padding stays at zero, so the opener reads exactly like the plain cells
// around it. Rendered once per page (see the <style> beside the table).
const CHANNEL_CELL_BUTTON_STYLES = `
button.${CHANNEL_CELL_BUTTON_CLASS} {
  appearance: none;
  border: none;
  margin: 0;
  padding: 0;
  background: transparent;
  font: inherit;
  color: inherit;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
button.${CHANNEL_CELL_BUTTON_CLASS}:focus-visible {
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
/* Disclosure hint: the chevron's space is always reserved so revealing it
   can't reflow the row; it fades in to say "this opens". The whole table
   cell is the hover trigger, not just the text or the icon, so the hint
   appears before the pointer finds it. */
button.${CHANNEL_CELL_BUTTON_CLASS} .channel-cell-chevron {
  display: inline-flex;
  align-items: center;
  margin-inline-start: var(--p-space-050, 0.125rem);
  opacity: 0;
}
s-table-row:hover .channel-cell-chevron,
button.${CHANNEL_CELL_BUTTON_CLASS}:hover .channel-cell-chevron,
button.${CHANNEL_CELL_BUTTON_CLASS}:focus-visible .channel-cell-chevron {
  opacity: 1;
}
/* Channels popover: the admin's sales-channel menu shape. Native anchors,
   not s-link: a menu row inherits the text color and takes a grey hover
   wash instead of reading as an inline link. */
a.channels-popover-row {
  display: flex;
  align-items: center;
  gap: var(--p-space-200, 0.5rem);
  padding: var(--p-space-150, 0.375rem) var(--p-space-200, 0.5rem);
  border-radius: var(--p-border-radius-200, 0.5rem);
  color: inherit;
  text-decoration: none;
  white-space: nowrap;
}
a.channels-popover-row:hover {
  background: var(--p-color-bg-surface-hover, #f7f7f7);
}
a.channels-popover-row:focus-visible {
  background: var(--p-color-bg-surface-hover, #f7f7f7);
  outline: var(--p-border-width-050, 0.125rem) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: var(--p-space-025, 0.0625rem);
}
/* In the icon column the chevron rides in the cell's own padding gutter
   (the fill div's negative-margin trick), so its reserved space costs the
   column almost no width. */
button.${CHANNEL_CELL_BUTTON_CLASS} .channel-icon-chevron {
  margin-inline-end: -0.625rem;
}
`;

/** What the state icon column says about a Shopify row. An `alert` is inert
 *  and carries its own tooltip text, because a critical state must never
 *  read as a button. A `compare` state is a disclosure: caution for a guess
 *  Quadru made, warning for a linked pair whose values drifted apart. */
type RowState =
  | { kind: "alert"; message: string }
  | {
      kind: "compare";
      tone: "caution" | "warning";
      square: NonNullable<MatchInfo["square"]>;
    };

/** The row's state, first match wins: a rule violation outranks a missing
 *  counterpart, which outranks the guess and drift states. A rule violation
 *  is checked first because it carries kind "differences" (possibly with
 *  empty drift), which the later branches would read as drift. Null leaves
 *  the cell empty: a matched pair, a Shopify-only product, and a product
 *  the sweep has not compared yet all say nothing here. */
function rowStateFor(match: MatchInfo): RowState | null {
  if (match.ruleViolation === "SHOPIFY") {
    return {
      kind: "alert",
      message: "A channel rule says this should be in Shopify only",
    };
  }
  if (match.ruleViolation === "SQUARE") {
    return {
      kind: "alert",
      message: "A channel rule says this should be in Square only",
    };
  }
  if (match.kind === "differences" && match.square === null) {
    return { kind: "alert", message: "The linked Square item is missing" };
  }
  if (match.kind === "suggested" && match.square) {
    return { kind: "compare", tone: "caution", square: match.square };
  }
  if (match.kind === "differences" && match.square) {
    return { kind: "compare", tone: "warning", square: match.square };
  }
  return null;
}

/** The state icon column for a Shopify row, and the row's one comparison
 *  card: both the guess and the drift state open it, and they are mutually
 *  exclusive. A matched pair states its agreement by showing nothing. */
/** The one-sentence banner the comparison card opens with: why this row
 *  wears a state icon. Plain words, no metrics — the card's grid below is
 *  where the numbers are. */
function stateNotice(
  match: MatchInfo,
  state: Extract<RowState, { kind: "compare" }>,
): string {
  if (state.tone === "caution") {
    return match.matchCount > 1
      ? `Quadru found ${match.matchCount} possible Square matches for this product. This is the closest one.`
      : "Quadru thinks these two items are the same product.";
  }
  const price = match.drift.includes("price");
  const inventory = match.drift.includes("inventory");
  if (match.drift.includes("variants")) {
    return "The variants differ between Shopify and Square.";
  }
  if (price && inventory) {
    return "The price and the inventory differ between Shopify and Square.";
  }
  if (price) return "The price differs between Shopify and Square.";
  if (inventory) return "The inventory differs between Shopify and Square.";
  return "The two items differ. Compare the values below.";
}

function CatalogRowStateCell({ row }: { row: ShopifyRow }) {
  const state = rowStateFor(row.match);
  if (!state) return <s-table-cell></s-table-cell>;
  const tooltipId = `catalog-row-state-${row.legacyResourceId}`;
  if (state.kind === "alert") {
    return (
      <s-table-cell>
        <s-icon type="alert-circle" tone="critical" interestFor={tooltipId} />
        <s-tooltip id={tooltipId}>{state.message}</s-tooltip>
      </s-table-cell>
    );
  }
  const popoverId = `catalog-match-popover-${row.legacyResourceId}`;
  const label =
    state.tone === "caution"
      ? row.match.matchCount > 1
        ? `Show ${row.match.matchCount} possible Square matches for ${row.title}`
        : `Show the suggested Square item for ${row.title}`
      : `Show the linked Square item for ${row.title}`;
  return (
    <s-table-cell {...disclosureCellProps(true)}>
      <div className={DISCLOSURE_CELL_FILL_CLASS}>
        <button
          type="button"
          className={CHANNEL_CELL_BUTTON_CLASS}
          aria-label={label}
          {...{ commandfor: popoverId, command: "--show" }}
        >
          <s-icon type="alert-triangle" tone={state.tone} />
          <span
            className="channel-cell-chevron channel-icon-chevron"
            aria-hidden="true"
          >
            <s-icon type="chevron-down" size="small" color="subdued" />
          </span>
        </button>
        <MatchComparisonCard
          popoverId={popoverId}
          drift={row.match.drift}
          notice={stateNotice(row.match, state)}
          shopify={{
            name: row.title,
            priceLabel: row.priceLabel,
            inventory: row.totalInventory,
            variantCount: row.variants.length,
          }}
          square={{
            squareItemId: state.square.squareItemId,
            name: state.square.name,
            priceLabel: state.square.priceLabel,
            inventoryTotal: state.square.inventoryTotal,
            variationCount: state.square.variations.length,
          }}
        />
      </div>
    </s-table-cell>
  );
}

/** Side-by-side summary for rows that have both platforms: what the state
 *  icon warns about, shown as the actual numbers. Deliberately
 *  product-level — variations appear only as counts, because the Variants
 *  popover already lists each variant by name and SKU. Drifting pairs
 *  render bold so the difference the icon announced is findable at a
 *  glance. */
function MatchComparisonCard({
  popoverId,
  drift,
  notice,
  shopify,
  square,
}: {
  popoverId: string;
  drift: DriftField[];
  notice: string;
  shopify: {
    name: string;
    priceLabel: string | null;
    inventory: number;
    variantCount: number;
  };
  square: {
    squareItemId: string;
    name: string;
    priceLabel: string;
    inventoryTotal: number | null;
    variationCount: number;
  };
}) {
  // Native <strong>: s-text's type="strong" doesn't bold in the current
  // Polaris bundle (typings accept it, runtime no-ops — same family of
  // quirk as s-box's display prop).
  const cell = (value: string, strong: boolean) => (
    <TruncatedName maxWidth={120}>
      {strong ? <strong>{value}</strong> : value}
    </TruncatedName>
  );
  const label = (text: string) => <s-text color="subdued">{text}</s-text>;
  // The band and the body are separate grids, so the label column is a
  // fixed track — an auto track would size differently in each grid and
  // the platform columns would misalign.
  const COLUMNS = "80px minmax(0, 1fr) minmax(0, 1fr)";
  const row = (cells: React.ReactNode) => (
    <s-grid gridTemplateColumns={COLUMNS} gap="small-200" alignItems="center">
      {cells}
    </s-grid>
  );
  return (
    <s-popover id={popoverId}>
      <s-box padding="small-100" minInlineSize="300px" maxInlineSize="380px">
        <s-stack direction="block" gap="small-200">
          {/* Why the card opened, before the numbers that show it. A plain
              flex box in the banner's clothes, not s-banner: the banner
              centers its icon against a heading line this notice does not
              have, so the icon sat above the text's axis. */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.5rem",
              background: "var(--p-color-bg-surface-caution, #fff1e3)",
              borderRadius: "var(--p-border-radius-200, 0.5rem)",
              padding: "0.5rem 0.75rem",
            }}
          >
            <s-icon type="alert-triangle" tone="warning" />
            <s-text>{notice}</s-text>
          </div>
          {/* Grey well around the comparison, hairlines between rows; the
              button stays on white below. */}
          <s-box background="subdued" borderRadius="base" padding="small-100">
            <s-stack direction="block" gap="small-200">
              {row(
                <>
                  <s-box></s-box>
                  <strong>Shopify</strong>
                  <strong>Square</strong>
                </>,
              )}
              <s-divider />
              {row(
                <>
                  {label("Name")}
                  {cell(shopify.name, false)}
                  {cell(square.name, false)}
                </>,
              )}
              <s-divider />
              {row(
                <>
                  {label("Price")}
                  {cell(shopify.priceLabel ?? "—", drift.includes("price"))}
                  {cell(square.priceLabel, drift.includes("price"))}
                </>,
              )}
              <s-divider />
              {row(
                <>
                  {label("Stock")}
                  {cell(String(shopify.inventory), drift.includes("inventory"))}
                  {cell(
                    square.inventoryTotal === null
                      ? "Not tracked"
                      : String(square.inventoryTotal),
                    drift.includes("inventory"),
                  )}
                </>,
              )}
              <s-divider />
              {row(
                <>
                  {label("Variants")}
                  {cell(
                    String(shopify.variantCount),
                    drift.includes("variants"),
                  )}
                  {cell(
                    String(square.variationCount),
                    drift.includes("variants"),
                  )}
                </>,
              )}
            </s-stack>
          </s-box>
          {/* Right-aligned, natural width — the empty first track pushes
              the button to the card's trailing edge. */}
          <s-grid gridTemplateColumns="minmax(0, 1fr) auto">
            <s-box></s-box>
            <s-button
              href={`/app/square/items/${encodeURIComponent(square.squareItemId)}`}
            >
              View in Square products
            </s-button>
          </s-grid>
        </s-stack>
      </s-box>
    </s-popover>
  );
}

/** The two channels a row can be on, in the order the popover lists them:
 *  the logo file, the label, and where the link opens. Shopify stays in the
 *  embedded admin (_top); Square is an external dashboard (_blank). */
const CHANNEL_META = {
  shopify: {
    label: "Shopify",
    logoSrc: "/channel-shopify.png",
    target: "_top",
  },
  square: {
    label: "Square",
    logoSrc: "/channel-square.png",
    target: "_blank",
  },
} as const;

/** One channel the row is on, plus the product's page in that channel. */
interface ChannelLink {
  platform: keyof typeof CHANNEL_META;
  href: string;
}

/** The item's page in the Square Dashboard, the same deep link the Square
 *  Products page opens. */
function squareDashboardUrl(squareItemId: string): string {
  return `https://squareup.com/dashboard/items/library/${encodeURIComponent(squareItemId)}`;
}

/** The Channels popover: one row per channel the product is on, in the
 *  admin sales-channel shape (logo, then name). Each row links to the
 *  product's own page in that channel. */
function ChannelsPopover({
  popoverId,
  links,
}: {
  popoverId: string;
  links: ChannelLink[];
}) {
  return (
    <s-popover id={popoverId}>
      {/* Native anchors styled as menu rows (see the styles beside the
          table): inherited text color and a grey hover wash, so the rows
          read as the admin's sales-channel menu, not as inline links. The
          box keeps a hairline of padding so the rows' hover wash shows a
          margin against the popover edge, the admin menu's own inset. */}
      <s-box padding="small-400" minInlineSize="180px" maxInlineSize="260px">
        {links.map((link) => {
          const channel = CHANNEL_META[link.platform];
          return (
            <a
              key={link.platform}
              className="channels-popover-row"
              href={link.href}
              target={channel.target}
              {...(channel.target === "_blank"
                ? { rel: "noopener noreferrer" }
                : {})}
            >
              <img
                src={channel.logoSrc}
                alt=""
                width={20}
                height={20}
                style={{ borderRadius: 4, display: "block" }}
              />
              {channel.label}
            </a>
          );
        })}
      </s-box>
    </s-popover>
  );
}

/** The Channels cell both row kinds share: which channels carry the
 *  product, as the opener for the popover that links to them. One channel
 *  shows its logo, so a glance says which one; both channels show "2",
 *  because the logo pair reads as clutter and "2" can only mean both.
 *  Right-aligned like the Variants count. */
function ChannelsCell({
  popoverId,
  name,
  links,
}: {
  popoverId: string;
  name: string;
  links: ChannelLink[];
}) {
  const channelNames = links
    .map((link) => CHANNEL_META[link.platform].label)
    .join(" and ");
  return (
    <div
      className={DISCLOSURE_CELL_FILL_CLASS}
      style={{ justifyContent: "flex-end", minInlineSize: 80 }}
    >
      <button
        type="button"
        className={CHANNEL_CELL_BUTTON_CLASS}
        aria-label={`Show the channels for ${name}: ${channelNames}`}
        {...{ commandfor: popoverId, command: "--show" }}
      >
        {links.length > 1 ? (
          <s-text>{links.length}</s-text>
        ) : (
          <img
            src={CHANNEL_META[links[0].platform].logoSrc}
            alt=""
            width={18}
            height={18}
            style={{ borderRadius: 4, display: "block" }}
          />
        )}
        <span className="channel-cell-chevron" aria-hidden="true">
          <s-icon type="chevron-down" size="small" color="subdued" />
        </span>
      </button>
      <ChannelsPopover popoverId={popoverId} links={links} />
    </div>
  );
}

const VIEW_OPTIONS: Array<{ view: CompareView; label: string }> = [
  { view: "all", label: "All" },
  { view: "matched", label: "Matched" },
  { view: "differences", label: "Review" },
  { view: "only_shopify", label: "Shopify only" },
  { view: "only_square", label: "Square only" },
];

const CSV_EXPORT_MODAL_ID = "catalog-csv-export-modal";

/** What "the current tab" means at the variant grain of the CSV export.
 *  The "all" entry only ever renders disabled: the All tab has no narrower
 *  scope to offer beyond "All variants". */
const CSV_VIEW_OPTION_LABELS: Record<CompareView, string> = {
  all: "Variants in the current tab",
  matched: "Matched variants",
  differences: "Variants needing review",
  only_shopify: "Shopify-only variants",
  only_square: "Square-only variants",
};

/** The Export modal, owning its own scope and format choices and the fetcher
 *  that fills them. The CSV is built server side (the rows on screen are one
 *  server page, not the whole join), so the download waits on a round trip
 *  and lands as a Blob. */
function CatalogCsvExportModal({
  view,
  query,
  selectedIds,
}: {
  view: CompareView;
  query: string;
  selectedIds: Set<string>;
}) {
  const shopify = useAppBridge();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const [scope, setScope] = useState<SkuCsvExportScope>("all");
  const [format, setFormat] = useState<"excel" | "plain">("excel");
  // Fetcher data survives rerenders; the ref keeps a stale result from
  // re-downloading the same file on unrelated state changes.
  const lastResult = useRef<typeof fetcher.data>(undefined);

  useEffect(() => {
    const result = fetcher.data;
    if (!result || result === lastResult.current) return;
    lastResult.current = result;
    if ("csv" in result && typeof result.csv === "string") {
      const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `Inventory Export ${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      URL.revokeObjectURL(link.href);
      const count = result.csvCount;
      shopify.toast.show(
        `Exported ${count} ${count === 1 ? "variant" : "variants"}`,
      );
    } else if ("csvError" in result && result.csvError) {
      shopify.toast.show(result.csvError, { isError: true });
    }
  }, [fetcher.data, shopify]);

  // A lingering modal choice whose target evaporated (switched to the All
  // tab, cleared the search) falls back to everything rather than exporting
  // a mislabeled set — same fallback the old Inventory page used.
  const trimmedQuery = query.trim();
  const effectiveScope: SkuCsvExportScope =
    (scope === "view" && view === "all") ||
    (scope === "search" && trimmedQuery.length === 0) ||
    (scope === "selected" && selectedIds.size === 0)
      ? "all"
      : scope;

  const submit = () =>
    fetcher.submit(
      {
        intent: "export-csv",
        scope: effectiveScope,
        view,
        q: trimmedQuery,
        format,
        selected: JSON.stringify([...selectedIds]),
      },
      { method: "post" },
    );

  // accessibilityLabel repeats the heading rather than rewording it: it
  // REPLACES the heading for screen readers, and Polaris warns on every render
  // of a modal that has none.
  return (
    <s-modal
      id={CSV_EXPORT_MODAL_ID}
      heading="Export inventory"
      accessibilityLabel="Export inventory"
    >
      <s-stack direction="block" gap="base">
        <s-choice-list
          label="Export"
          name="catalog-csv-scope"
          values={[effectiveScope]}
          onChange={(event) => {
            const value = event.currentTarget.values[0];
            if (value) setScope(value as SkuCsvExportScope);
          }}
        >
          <s-choice value="all">All variants</s-choice>
          <s-choice value="view" disabled={view === "all"}>
            {CSV_VIEW_OPTION_LABELS[view]}
          </s-choice>
          <s-choice value="selected" disabled={selectedIds.size === 0}>
            {`Selected: ${selectedIds.size} ${
              selectedIds.size === 1 ? "product" : "products"
            }`}
          </s-choice>
          <s-choice value="search" disabled={trimmedQuery.length === 0}>
            Variants matching your search
          </s-choice>
        </s-choice-list>

        <s-choice-list
          label="Export as"
          name="catalog-csv-format"
          values={[format]}
          onChange={(event) => {
            const value = event.currentTarget.values[0];
            if (value) setFormat(value as "excel" | "plain");
          }}
        >
          <s-choice value="excel">
            CSV for Excel, Numbers, or other spreadsheet programs
          </s-choice>
          <s-choice value="plain">Plain CSV file</s-choice>
        </s-choice-list>
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        icon="export"
        accessibilityLabel="Export variants"
        disabled={busy}
        commandFor={CSV_EXPORT_MODAL_ID}
        command="--hide"
        onClick={submit}
      >
        Export variants
      </s-button>
      <s-button
        slot="secondary-actions"
        commandFor={CSV_EXPORT_MODAL_ID}
        command="--hide"
      >
        Cancel
      </s-button>
    </s-modal>
  );
}

const SORT_FIELD_OPTIONS: Array<{ value: CatalogSortField; label: string }> = [
  { value: "name", label: "Product" },
  { value: "sku", label: "SKU" },
  { value: "stock", label: "Inventory" },
  { value: "price", label: "Price" },
  { value: "added", label: "Date added" },
  { value: "updated", label: "Last updated" },
];

// Direction wording adapts to the field: alphabetical fields read A–Z,
// numeric fields read lowest/highest, dates read oldest/newest.
function sortDirectionLabelsFor(sort: CatalogSortField): {
  asc: string;
  desc: string;
} {
  if (sort === "name" || sort === "sku") return { asc: "A–Z", desc: "Z–A" };
  if (sort === "added" || sort === "updated") {
    return { asc: "Oldest first", desc: "Newest first" };
  }
  return { asc: "Lowest first", desc: "Highest first" };
}

const EMPTY_VIEW_COPY: Record<CompareView, string> = {
  all: "Products from Shopify and Square will appear here",
  matched: "No products are linked across both catalogs yet",
  differences: "No conflicts or unresolved SKU matches to review",
  only_shopify: "Every Shopify product has a Square counterpart",
  only_square: "Every Square item has a Shopify counterpart",
};

const BROKEN_LINKS_MODAL_ID = "broken-links-modal";

const BROKEN_LINK_STATUS_LABELS: Record<BrokenProductLink["status"], string> = {
  // The pairing itself survives; only some variant grains broke.
  ACTIVE: "Some variants stopped syncing",
  SOURCE_DELETED: "Original item deleted",
  TARGET_DELETED: "Linked counterpart deleted",
  BROKEN: "Variants no longer match",
};

// The numeric tail of a Shopify gid, for a compact merchant-readable id.
function shortId(gid: string): string {
  const tail = gid.split("/").pop();
  return tail && tail.length > 0 ? tail : gid;
}

// One link needing attention, with the controls that apply to its kind of
// break. Each row owns a fetcher so a click acts on that link alone; the loader
// revalidates on success and the resolved row drops out of the list.
//
// A variant-level break (parent still ACTIVE) gets "Repair variants": the dead
// grains are replaced from the current SKU pairing, and the pair keeps syncing.
// A product-level break can't be repaired — one of the two objects is gone — so
// it only offers unlink or relink.
function BrokenLinkRow({ link }: { link: BrokenProductLink }) {
  const shopify = useAppBridge();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const variantOnly = link.status === "ACTIVE";

  useEffect(() => {
    const result = fetcher.data;
    if (!result) return;
    if ("linkUnlinked" in result && result.linkUnlinked) {
      shopify.toast.show("Link removed");
    } else if ("linkRelinked" in result && result.linkRelinked) {
      shopify.toast.show("Link cleared: these items can be linked again");
    } else if ("variantsRepaired" in result) {
      const repaired =
        result.variantsRepaired === 1
          ? "1 variant is syncing again"
          : `${result.variantsRepaired} variants are syncing again`;
      // A partial repair leaves the rest broken on purpose (their SKUs no
      // longer pair 1:1, or their objects are gone). The link stays in this
      // list, so the toast has to name the remainder instead of reading as
      // "done" — the whole point of the lifecycle is that nothing stops
      // syncing invisibly.
      const unresolved = result.variantsUnresolved ?? 0;
      const remainder =
        unresolved === 1
          ? "1 variant still needs matching SKUs"
          : `${unresolved} variants still need matching SKUs`;
      shopify.toast.show(
        unresolved === 0 ? repaired : `${repaired}. ${remainder}`,
      );
    } else if ("brokenLinkError" in result && result.brokenLinkError) {
      shopify.toast.show(result.brokenLinkError, { isError: true });
    }
  }, [fetcher.data, shopify]);

  const submit = (
    intent: "unlink-broken" | "relink-broken" | "repair-broken-variants",
  ) => fetcher.submit({ intent, linkId: link.id }, { method: "post" });

  const detail = link.statusReason ?? link.variantIssueReason;

  return (
    <s-box
      padding="base"
      borderRadius="base"
      border="base"
      background="subdued"
    >
      <s-stack direction="block" gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone="warning">
            {BROKEN_LINK_STATUS_LABELS[link.status]}
          </s-badge>
          <s-text color="subdued">{link.source}</s-text>
        </s-stack>
        {variantOnly && (
          <s-text color="subdued">
            {link.variantIssues === 1
              ? "1 variant on this pair is excluded from inventory sync."
              : `${link.variantIssues} variants on this pair are excluded from inventory sync.`}
          </s-text>
        )}
        {detail && <s-text color="subdued">{detail}</s-text>}
        <s-text color="subdued">
          Shopify #{shortId(link.shopifyProductId)} · Square {link.squareItemId}
        </s-text>
        <s-stack direction="inline" gap="small-200">
          {variantOnly ? (
            <s-button
              variant="primary"
              disabled={busy}
              loading={busy}
              onClick={() => submit("repair-broken-variants")}
            >
              Repair variants
            </s-button>
          ) : (
            <s-button
              disabled={busy}
              loading={busy}
              onClick={() => submit("relink-broken")}
            >
              Relink
            </s-button>
          )}
          <s-button
            disabled={busy}
            loading={busy}
            onClick={() => submit("unlink-broken")}
          >
            Unlink
          </s-button>
        </s-stack>
      </s-stack>
    </s-box>
  );
}

// Warning banner + modal listing every link that stopped syncing — whole pairs
// the lifecycle broke, and still-linked pairs whose variant grains broke.
// Repairing re-pairs the dead variants; relinking releases the pair so the
// merchant can link it afresh; unlinking severs it for good. None of them
// touches the sync audit ledger (SyncEvent / ProviderOperation).
function BrokenLinksNotice({ links }: { links: BrokenProductLink[] }) {
  if (links.length === 0) return null;
  const count = links.length;

  return (
    <>
      <s-banner tone="warning">
        <s-stack direction="block" gap="small-200">
          <s-text>
            {count === 1
              ? "1 link stopped syncing because a product was deleted or its variants no longer match."
              : `${count} links stopped syncing because products were deleted or their variants no longer match.`}{" "}
            The affected products stay out of inventory sync until you resolve
            them.
          </s-text>
          <s-box>
            <s-button commandFor={BROKEN_LINKS_MODAL_ID} command="--show">
              Review broken links
            </s-button>
          </s-box>
        </s-stack>
      </s-banner>

      <s-modal
        id={BROKEN_LINKS_MODAL_ID}
        heading="Broken links"
        accessibilityLabel="Broken links"
      >
        <s-stack direction="block" gap="base">
          <s-text color="subdued">
            Repair variants re-pairs the variants that stopped syncing, using
            their current SKUs. Any variant whose SKUs still don&rsquo;t match
            stays listed here. Relink releases a whole pair so you can link
            those items again through import, export, or a SKU match, and that
            drops the pair&rsquo;s break record. Unlink severs it for good and
            keeps the record. Your sync history is kept either way.
          </s-text>
          {links.map((link) => (
            <BrokenLinkRow key={link.id} link={link} />
          ))}
        </s-stack>
        <s-button
          slot="secondary-actions"
          commandFor={BROKEN_LINKS_MODAL_ID}
          command="--hide"
        >
          Close
        </s-button>
      </s-modal>
    </>
  );
}

/** One lead cell with fixed grid tracks (checkbox 20px · image 40px · name
 *  1fr): the gaps are ours instead of the table's unreachable cell padding,
 *  every row's image and name land on identical x positions, fixed tracks
 *  cannot wrap at narrow widths, and surplus table width is absorbed by the
 *  name track instead of drifting the lead apart. Shared by the header and
 *  both row kinds, so every image lands on the same x position. */
const LEAD_GRID_COLUMNS = "20px 40px minmax(140px, 1fr)";

/** Which optional columns are showing. One object rather than a handful of
 *  loose booleans, so the row components below keep a stable signature.
 *  Every column but Product is here: the lead cell carries the row's
 *  identity and its checkbox, so it always shows. */
interface CatalogColumns {
  sku: boolean;
  variants: boolean;
  channel: boolean;
  stock: boolean;
  price: boolean;
  status: boolean;
  action: boolean;
}

/** The Columns menu's rows, as a descriptor array rather than six
 *  near-identical blocks of markup, the same way the Square Products page
 *  drives its column toggles. Table order, so the menu reads left to
 *  right like the header. */
const COLUMN_OPTIONS: Array<{ key: keyof CatalogColumns; label: string }> = [
  { key: "sku", label: "SKU" },
  { key: "variants", label: "Variants" },
  { key: "channel", label: "Channels" },
  { key: "stock", label: "Inventory" },
  { key: "price", label: "Price" },
  { key: "status", label: "Status" },
  { key: "action", label: "Action" },
];

/** The views live as tabs inside the table card (like the admin's product
 *  index): tab pills on the left; search and sort icons on the right, with
 *  the search field expanding onto its own row under the tabs. */
function CatalogToolbar({
  slot,
  loading,
  activeView,
  onViewChange,
  searchOpen,
  onSearchOpenChange,
  query,
  onQueryChange,
  sort,
  dir,
  onSortChange,
  hideArchived,
  onToggleHideArchived,
  columns,
  onToggleColumn,
}: {
  slot?: "filters";
  loading: boolean;
  activeView: CompareView;
  onViewChange: (view: CompareView) => void;
  searchOpen: boolean;
  onSearchOpenChange: (open: boolean) => void;
  query: string;
  onQueryChange: (value: string) => void;
  sort: CatalogSortField;
  dir: CatalogSortDir;
  onSortChange: (key: "sort" | "dir", value: string) => void;
  hideArchived: boolean;
  onToggleHideArchived: () => void;
  columns: CatalogColumns;
  onToggleColumn: (key: keyof CatalogColumns) => void;
}) {
  const sortFieldLabel =
    SORT_FIELD_OPTIONS.find((option) => option.value === sort)?.label ??
    "Product";

  return (
    <s-stack slot={slot} direction="block" gap="small-200">
      {/* Single row: pill, then the search field filling the middle column
          when open (so it expands leftward from the search icon, like the
          admin's index tables), then the icon cluster. minBlockSize keeps
          the row from changing height as the field mounts. */}
      <s-grid
        gap="small-200"
        gridTemplateColumns="auto minmax(0, 1fr) auto"
        alignItems="center"
        minBlockSize="32px"
      >
        {/* max-content column: s-clickable is full-width by default, which
            would stretch the pill across the toolbar. Same select-pill
            style as the Inventory and Square Products pages. */}
        <s-grid gridTemplateColumns="max-content" alignItems="center">
          <SelectPopoverFilter
            popoverId="catalog-view-filter"
            accessibilityLabel="Filter the catalog by view"
            value={activeView}
            options={VIEW_OPTIONS.map((option) => ({
              value: option.view,
              label: option.label,
            }))}
            onChange={(value) => onViewChange(value as CompareView)}
          />
        </s-grid>

        {searchOpen ? (
          <DebouncedSearchField
            label="Search products"
            placeholder="Search by product or SKU"
            initialValue={query}
            onCommit={onQueryChange}
          />
        ) : (
          <s-box />
        )}

        <s-stack direction="inline" gap="small-200" alignItems="center">
          {loading && (
            <s-spinner accessibilityLabel="Loading catalog" size="base" />
          )}
          <s-button
            icon="search"
            variant="tertiary"
            accessibilityLabel={searchOpen ? "Close search" : "Search"}
            onClick={() => {
              if (searchOpen && query) onQueryChange("");
              onSearchOpenChange(!searchOpen);
            }}
          />
          <s-button
            icon="layout-columns-3"
            variant="tertiary"
            accessibilityLabel="Display options"
            commandFor="catalog-display-popover"
          />
          <s-popover id="catalog-display-popover">
            <s-stack direction="block" gap="none" minInlineSize="276px">
              <s-box padding="small-200">
                <s-stack direction="block" gap="small-300">
                  <s-grid
                    gridTemplateColumns="minmax(0, 1fr) auto"
                    gap="small-200"
                    alignItems="center"
                  >
                    <s-stack
                      direction="inline"
                      gap="small-300"
                      alignItems="center"
                    >
                      <s-icon type="sort" />
                      <s-text>Sort by</s-text>
                    </s-stack>
                    <s-clickable
                      commandFor="catalog-sort-popover"
                      accessibilityLabel="Change sort"
                      paddingInline="small-300"
                      paddingBlock="small-400"
                      borderRadius="base"
                    >
                      <s-stack
                        direction="inline"
                        gap="small-500"
                        alignItems="center"
                      >
                        <s-text>{sortFieldLabel}</s-text>
                        <s-icon type="select" />
                      </s-stack>
                    </s-clickable>
                    <s-popover id="catalog-sort-popover">
                      <s-stack direction="block" gap="none">
                        <s-box padding="small-400">
                          <s-stack direction="block" gap="small-500">
                            {SORT_FIELD_OPTIONS.map((option) => (
                              <PopoverOption
                                key={option.value}
                                popoverId="catalog-sort-popover"
                                option={option}
                                selected={sort === option.value}
                                onChange={(value) =>
                                  onSortChange("sort", value)
                                }
                              />
                            ))}
                          </s-stack>
                        </s-box>
                        <s-divider />
                        <s-box padding="small-400">
                          <s-stack direction="block" gap="small-500">
                            <PopoverOption
                              popoverId="catalog-sort-popover"
                              option={{
                                value: "asc",
                                label: sortDirectionLabelsFor(sort).asc,
                              }}
                              selected={dir === "asc"}
                              onChange={(value) => onSortChange("dir", value)}
                            />
                            <PopoverOption
                              popoverId="catalog-sort-popover"
                              option={{
                                value: "desc",
                                label: sortDirectionLabelsFor(sort).desc,
                              }}
                              selected={dir === "desc"}
                              onChange={(value) => onSortChange("dir", value)}
                            />
                          </s-stack>
                        </s-box>
                      </s-stack>
                    </s-popover>
                  </s-grid>

                  <s-grid
                    gridTemplateColumns="minmax(0, 1fr) auto"
                    gap="small-200"
                    alignItems="center"
                  >
                    <s-stack
                      direction="inline"
                      gap="small-300"
                      alignItems="center"
                    >
                      <s-icon type="archive" />
                      <s-text>Hide archived</s-text>
                    </s-stack>
                    <s-switch
                      accessibilityLabel="Hide archived"
                      {...(hideArchived ? { checked: true } : {})}
                      onChange={onToggleHideArchived}
                    />
                  </s-grid>
                </s-stack>
              </s-box>

              <s-divider />

              <s-box padding="small-200">
                <s-stack direction="block" gap="small-400">
                  <s-text color="subdued">Columns</s-text>
                  <s-grid
                    gridTemplateColumns="minmax(0, 1fr) auto"
                    gap="small-500 small-200"
                    alignItems="center"
                  >
                    {COLUMN_OPTIONS.map((option) => (
                      <Fragment key={option.key}>
                        <s-text
                          color={columns[option.key] ? undefined : "subdued"}
                        >
                          {option.label}
                        </s-text>
                        <s-button
                          variant="tertiary"
                          icon={columns[option.key] ? "view" : "hide"}
                          accessibilityLabel={
                            columns[option.key]
                              ? `Hide ${option.label} column`
                              : `Show ${option.label} column`
                          }
                          onClick={() => onToggleColumn(option.key)}
                        />
                      </Fragment>
                    ))}
                  </s-grid>
                </s-stack>
              </s-box>
            </s-stack>
          </s-popover>
        </s-stack>
      </s-grid>

      {/* Full-bleed rule at the toolbar's bottom edge: the negative margins
          cancel the surrounding 0.5rem padding so the line sits flush
          against the table header with no white gap. */}
      <div style={{ marginInline: -8, marginBlockEnd: -8 }}>
        <s-divider />
      </div>
    </s-stack>
  );
}

/** Every Inventory and Price cell on this page is the same shape: the Shopify
 *  value, a slash, the Square value. nowrap keeps the pair on one line, and
 *  "—" is the placeholder for a side with nothing to show. */
function PairCell({
  shopify,
  square,
}: {
  shopify: React.ReactNode;
  square: React.ReactNode;
}) {
  return (
    <span style={{ whiteSpace: "nowrap" }}>
      {shopify} / {square}
    </span>
  );
}

function CatalogTableHeaderRow({
  columns,
  allSelected,
  someSelected,
  onToggleAll,
}: {
  columns: CatalogColumns;
  allSelected: boolean;
  someSelected: boolean;
  onToggleAll: (selected: boolean) => void;
}) {
  return (
    <s-table-header-row>
      {/* The lead cell also serves the phone list as its combined primary
          content. */}
      <s-table-header listSlot="primary">
        <s-grid
          gridTemplateColumns={LEAD_GRID_COLUMNS}
          gap="small"
          alignItems="center"
        >
          <s-checkbox
            label="Select all products on this page"
            labelAccessibilityVisibility="exclusive"
            {...(allSelected ? { checked: true } : {})}
            {...(someSelected ? { indeterminate: true } : {})}
            onChange={(event) => onToggleAll(event.currentTarget.checked)}
          />
          <s-box></s-box>
          <s-text>Product</s-text>
        </s-grid>
      </s-table-header>
      {/* The state icon column, right beside Product: a thin column with no
          heading, because its alert icon speaks for itself and a heading
          would claim more width than the icon needs. It rides with the
          Channels column, which names the platforms the icon compares. */}
      {columns.channel && <s-table-header></s-table-header>}
      {/* labeled, not secondary: the phone list pins secondary
          content beside the product name where long SKUs clip;
          labeled gives it its own "SKU — value" row. */}
      {columns.sku && <s-table-header listSlot="labeled">SKU</s-table-header>}
      {/* Same reason as the SKU header: labeled gives the variant count a
          row of its own in the phone list. numeric right-aligns the header
          over its right-aligned counts. */}
      {columns.variants && (
        <s-table-header listSlot="labeled" format="numeric">
          Variants
        </s-table-header>
      )}
      {/* labeled, not inline: on phones inline text dangles under the
          product name with no context; labeled puts the count on the right
          of its "Channels" label, matching the Variants and Status rows.
          numeric right-aligns the header over its right-aligned counts. */}
      {columns.channel && (
        <s-table-header listSlot="labeled" format="numeric">
          Channels
        </s-table-header>
      )}
      {columns.stock && (
        <s-table-header listSlot="labeled">
          <span style={{ whiteSpace: "nowrap" }}>
            Inventory (Shopify / Square)
          </span>
        </s-table-header>
      )}
      {columns.price && (
        <s-table-header listSlot="labeled">
          <span style={{ whiteSpace: "nowrap" }}>Price (Shopify / Square)</span>
        </s-table-header>
      )}
      {columns.status && (
        <s-table-header listSlot="labeled">Status</s-table-header>
      )}
      {/* Visible header text: the phone list variant renders a
          labeled column as a heading-content pair, so the
          contextual icon gets its title instead of sitting
          unlabeled. "Action" matches the Square Products column. */}
      {columns.action && (
        <s-table-header listSlot="labeled">Action</s-table-header>
      )}
    </s-table-header-row>
  );
}

/** The checkbox · thumbnail · name lead every top-level row opens with. The
 *  name stack itself is the caller's, because the two row kinds link to
 *  different places and carry different markers. */
function CatalogRowLeadCell({
  name,
  imageUrl,
  imageAlt,
  selected,
  onSelectedChange,
  children,
}: {
  name: string;
  imageUrl: string | null;
  imageAlt: string;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <s-table-cell>
      <s-grid
        gridTemplateColumns={LEAD_GRID_COLUMNS}
        gap="small"
        alignItems="center"
      >
        <s-checkbox
          label={`Select ${name}`}
          labelAccessibilityVisibility="exclusive"
          {...(selected ? { checked: true } : {})}
          onChange={(event) => onSelectedChange(event.currentTarget.checked)}
        />
        <Thumbnail imageUrl={imageUrl} name={imageAlt} />
        {children}
      </s-grid>
    </s-table-cell>
  );
}

/** A Square item with no Shopify counterpart. The Shopify half of every
 *  paired cell is empty by construction, which is why the inventory and
 *  price cells read "— / value". */
function CatalogSquareRow({
  row,
  columns,
  selected,
  onSelectedChange,
}: {
  row: SquareRow;
  columns: CatalogColumns;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
}) {
  const channelsPopoverId = `catalog-channels-popover-${row.id}`;
  const skus = row.variations.map((variation) => variation.sku);

  return (
    // Clicking the row's dead space follows the name link (the admin's
    // index-table pattern); interactive cells claim their clicks first.
    <s-table-row clickDelegate={`catalog-square-link-${row.id}`}>
      <CatalogRowLeadCell
        name={row.name}
        imageUrl={row.imageUrl}
        imageAlt={row.name}
        selected={selected}
        onSelectedChange={onSelectedChange}
      >
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <TruncatedName maxWidth={260} wrap>
            <s-link
              id={`catalog-square-link-${row.id}`}
              href={`/app/square/items/${encodeURIComponent(row.squareItemId)}`}
              tone="neutral"
            >
              {row.name}
            </s-link>
          </TruncatedName>
          {row.ruleCovered && (
            <>
              <s-icon
                type="clipboard-checklist"
                color="subdued"
                interestFor={`rule-covered-${row.id}`}
              />
              <s-tooltip id={`rule-covered-${row.id}`}>
                Covered by a channel rule
              </s-tooltip>
            </>
          )}
        </s-stack>
      </CatalogRowLeadCell>
      {/* The state icon column: no Shopify product, so the one state this
          row kind can be in is an item a Shopify-platform rule forbids in
          Square. */}
      {columns.channel &&
        (row.ruleViolation ? (
          <s-table-cell>
            <s-icon
              type="alert-circle"
              tone="critical"
              interestFor={`rule-violation-${row.id}`}
            />
            <s-tooltip id={`rule-violation-${row.id}`}>
              A channel rule says this should be in Shopify only
            </s-tooltip>
          </s-table-cell>
        ) : (
          <s-table-cell></s-table-cell>
        ))}
      {columns.sku && (
        <s-table-cell>
          <SkuCell skus={skus} />
        </s-table-cell>
      )}
      {columns.variants && (
        <s-table-cell {...disclosureCellProps(true)}>
          <VariantsCell
            popoverId={`catalog-variants-popover-${row.id}`}
            productName={row.name}
            entries={row.variations.map((variation) => ({
              key: variation.id,
              name: variation.name,
              sku: variation.sku,
            }))}
          />
        </s-table-cell>
      )}
      {columns.channel && (
        // Square is the row's only channel, by definition.
        <s-table-cell {...disclosureCellProps(true)}>
          <ChannelsCell
            popoverId={channelsPopoverId}
            name={row.name}
            links={[
              {
                platform: "square",
                href: squareDashboardUrl(row.squareItemId),
              },
            ]}
          />
        </s-table-cell>
      )}
      {columns.stock && (
        <s-table-cell>
          <PairCell shopify="—" square={row.inventoryTotal ?? "—"} />
        </s-table-cell>
      )}
      {columns.price && (
        <s-table-cell>
          <PairCell shopify="—" square={row.priceLabel} />
        </s-table-cell>
      )}
      {columns.status && (
        <s-table-cell>
          <StatusBadge status={row.status} />
        </s-table-cell>
      )}
      {columns.action && (
        <s-table-cell>
          {/* Square-only rows are by definition not in Shopify yet — the
              import icon is their whole action; revalidation moves the row
              out of this section once the link exists. */}
          <QuickImportAction
            item={{
              id: row.id,
              squareItemId: row.squareItemId,
              name: row.name,
              inShopify: false,
            }}
          />
        </s-table-cell>
      )}
    </s-table-row>
  );
}

/** A Shopify product, matched or not. The Square half of each paired cell
 *  comes from the matched item when there is one. */
function CatalogShopifyRow({
  row,
  columns,
  selected,
  onSelectedChange,
  adminProductsUrl,
  canWriteCatalog,
  onExport,
}: {
  row: ShopifyRow;
  columns: CatalogColumns;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
  adminProductsUrl: string;
  canWriteCatalog: boolean;
  onExport: (item: SquareProductExportItem) => void;
}) {
  const skus = row.variants.map((variant) => variant.sku);
  // Which channels carry this product. A guess is not a channel yet, and a
  // linked item that vanished from Square is no longer one, so both leave
  // Shopify as the only channel.
  const squareChannel =
    row.match.square && row.match.kind !== "suggested"
      ? row.match.square
      : null;
  const channelLinks: ChannelLink[] = [
    {
      platform: "shopify",
      href: `${adminProductsUrl}/${row.legacyResourceId}`,
    },
    ...(squareChannel
      ? [
          {
            platform: "square" as const,
            href: squareDashboardUrl(squareChannel.squareItemId),
          },
        ]
      : []),
  ];

  return (
    // Clicking the row's dead space follows the name link (the admin's
    // index-table pattern); interactive cells claim their clicks first.
    <s-table-row clickDelegate={`catalog-product-link-${row.legacyResourceId}`}>
      <CatalogRowLeadCell
        name={row.title}
        imageUrl={row.imageUrl}
        imageAlt={row.imageAlt ?? row.title}
        selected={selected}
        onSelectedChange={onSelectedChange}
      >
        {/* Which Square item this row is paired with lives in the comparison
            card, and the Channels popover links to it, so the lead cell
            stays one shape for every row. */}
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <TruncatedName maxWidth={260} wrap>
            <s-link
              id={`catalog-product-link-${row.legacyResourceId}`}
              href={`${adminProductsUrl}/${row.legacyResourceId}`}
              target="_top"
              tone="neutral"
            >
              {row.title}
            </s-link>
          </TruncatedName>
          {row.match.kind === "rule_covered" && (
            <>
              <s-icon
                type="clipboard-checklist"
                color="subdued"
                interestFor={`rule-covered-${row.legacyResourceId}`}
              />
              <s-tooltip id={`rule-covered-${row.legacyResourceId}`}>
                Covered by a channel rule
              </s-tooltip>
            </>
          )}
        </s-stack>
      </CatalogRowLeadCell>
      {columns.channel && <CatalogRowStateCell row={row} />}
      {columns.sku && (
        <s-table-cell>
          <SkuCell skus={skus} />
        </s-table-cell>
      )}
      {columns.variants && (
        <s-table-cell {...disclosureCellProps(true)}>
          <VariantsCell
            popoverId={`catalog-variants-popover-${row.legacyResourceId}`}
            productName={row.title}
            entries={row.variants.map((variant) => ({
              key: variant.variantId,
              name: variant.title,
              sku: variant.sku,
            }))}
          />
        </s-table-cell>
      )}
      {columns.channel && (
        <s-table-cell {...disclosureCellProps(true)}>
          <ChannelsCell
            popoverId={`catalog-channels-popover-${row.legacyResourceId}`}
            name={row.title}
            links={channelLinks}
          />
        </s-table-cell>
      )}
      {columns.stock && (
        <s-table-cell>
          <PairCell
            shopify={row.totalInventory}
            square={row.match.square?.inventoryTotal ?? "—"}
          />
        </s-table-cell>
      )}
      {columns.price && (
        <s-table-cell>
          <PairCell
            shopify={row.priceLabel ?? "—"}
            square={row.match.square?.priceLabel ?? "—"}
          />
        </s-table-cell>
      )}
      {columns.status && (
        <s-table-cell>
          <StatusBadge status={row.status} />
        </s-table-cell>
      )}
      {columns.action && (
        <s-table-cell>
          <ProductRowAction
            row={row}
            canWriteCatalog={canWriteCatalog}
            onExport={onExport}
          />
        </s-table-cell>
      )}
    </s-table-row>
  );
}

export default function CompareCatalogs() {
  const data = useLoaderData<typeof loader>();
  const [, setSearchParams] = useSearchParams();
  const navigation = useNavigation();
  // Tab, search, and sort changes are all loader navigations; a spinner
  // after the last tab shows while the next view is in flight.
  const tableLoading = navigation.state === "loading";
  const pendingViewValue = navigation.location
    ? new URLSearchParams(navigation.location.search).get("view")
    : null;
  const activeView = navigation.location
    ? (VIEW_OPTIONS.find((option) => option.view === pendingViewValue)?.view ??
      "all")
    : data.accessDenied
      ? "all"
      : data.params.view;
  // Collapsed by default like the admin's index tables; stays open while a
  // query is active so the filter being applied is never invisible.
  const [searchOpen, setSearchOpen] = useState(
    Boolean(!data.accessDenied && data.params.q),
  );
  // Display preference, not data state — resets on reload, like a fresh tab.
  // Every column starts on but Inventory: its paired "Shopify / Square"
  // counts are the widest cell on the page, and the state icon beside
  // Channels already flags when the two disagree. One click in the Columns
  // menu brings it back. Inventory starts hidden by request; Price keeps
  // its long-standing hidden default. Both are one Columns-menu tap away.
  const [columns, setColumns] = useState<CatalogColumns>({
    sku: true,
    variants: true,
    channel: true,
    stock: false,
    price: false,
    status: true,
    action: true,
  });
  const toggleColumn = (key: keyof CatalogColumns) =>
    setColumns((current) => ({ ...current, [key]: !current[key] }));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const tableVariant = useTableVariant();
  // The whole table shares one export modal and one export fetcher; a row's
  // export button only says which product it should describe.
  const exportController = useSquareProductExport(SQUARE_EXPORT_MODAL_ID);

  if (data.accessDenied) {
    return (
      <s-page heading="Catalog" inlineSize="large">
        <s-section>
          <s-banner tone="critical">
            <s-paragraph>
              Quadru doesn&rsquo;t have permission to read Shopify products yet.
              Reopen the app and approve the updated permissions.
            </s-paragraph>
          </s-banner>
        </s-section>
        <FooterHelp />
      </s-page>
    );
  }

  const {
    params,
    stats,
    metrics,
    adminProductsUrl,
    pagination,
    skuProductTypes,
  } = data;

  const setView = (view: CompareView) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (view === "all") next.delete("view");
        else next.set("view", view);
        next.delete("after");
        next.delete("before");
        next.delete("p");
        return next;
      },
      { replace: true },
    );
  };

  const updateFilter = (key: "q" | "status", value: string) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set(key, value);
        else next.delete(key);
        next.delete("after");
        next.delete("before");
        next.delete("p");
        return next;
      },
      { replace: true },
    );
  };

  const goNext = () => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (pagination.endCursor) {
          next.set("after", pagination.endCursor);
          next.delete("before");
        } else {
          next.set("p", String(params.page + 1));
        }
        return next;
      },
      { replace: true },
    );
  };

  const goPrevious = () => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (pagination.startCursor) {
          next.set("before", pagination.startCursor);
          next.delete("after");
        } else {
          const target = params.page - 1;
          if (target > 0) next.set("p", String(target));
          else next.delete("p");
        }
        return next;
      },
      { replace: true },
    );
  };

  const rowCount = data.rows.length;
  const hasFilters = Boolean(params.q);

  const visibleIds = data.rows.map((row) => row.id);
  const allSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  const toggleAll = (selected: boolean) =>
    setSelectedIds(selected ? new Set(visibleIds) : new Set());

  const toggleRow = (id: string, selected: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });

  const updateSort = (key: "sort" | "dir", value: string) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (key === "sort") {
          if (value === DEFAULT_CATALOG_SORT) next.delete("sort");
          else next.set("sort", value);
          // Picking a field starts from its natural direction; a lingering
          // dir param from the previous field would flip it arbitrarily.
          next.delete("dir");
        } else if (value === naturalCatalogSortDir(params.sort)) {
          next.delete("dir");
        } else {
          next.set("dir", value);
        }
        next.delete("after");
        next.delete("before");
        next.delete("p");
        return next;
      },
      { replace: true },
    );
  };

  const toggleHideArchived = () => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (params.hideArchived) next.delete("archived");
        else next.set("archived", "hidden");
        next.delete("after");
        next.delete("before");
        next.delete("p");
        return next;
      },
      { replace: true },
    );
  };

  // The toolbar renders in two places: as the table's filters slot, and bare
  // above the empty state (the tabs are the only way back out of an empty
  // view).
  const toolbarProps = {
    loading: tableLoading,
    activeView,
    onViewChange: setView,
    searchOpen,
    onSearchOpenChange: setSearchOpen,
    query: params.q ?? "",
    onQueryChange: (value: string) => updateFilter("q", value),
    sort: params.sort,
    dir: params.dir,
    onSortChange: updateSort,
    hideArchived: params.hideArchived,
    onToggleHideArchived: toggleHideArchived,
    columns,
    onToggleColumn: toggleColumn,
  };

  return (
    <s-page heading="Catalog" inlineSize="large">
      {/* No header Refresh: sync is automatic (webhooks + on-open delta),
          and the one manual control lives on Home next to the sync status
          and last-refresh timestamp. */}
      {/* Bare "Export" (user's call, 2026-07-18): the header action reads
          cleaner without the format, and the modal it opens spells out
          what's being exported. The row-level "Export to Square" action
          keeps its own explicit label, so the two stay distinguishable. */}
      <s-button
        slot="secondary-actions"
        commandFor={CSV_EXPORT_MODAL_ID}
        command="--show"
      >
        Export
      </s-button>
      <s-button
        slot="secondary-actions"
        commandFor={SKU_SUGGEST_MODAL_ID}
        command="--show"
      >
        Suggest a SKU
      </s-button>

      <SkuSuggestModal productTypes={skuProductTypes} />

      <CatalogCsvExportModal
        view={params.view}
        query={params.q ?? ""}
        selectedIds={selectedIds}
      />

      {/* One modal for every exportable row (see SQUARE_EXPORT_MODAL_ID). It
          stays mounted with no subject so a row button's `commandFor` always
          has something to open; the row that was clicked is what fills it. */}
      <SquareProductExportModal
        modalId={SQUARE_EXPORT_MODAL_ID}
        adminProductsUrl={adminProductsUrl}
        controller={exportController}
      />

      {data.automaticLinksCreated > 0 && (
        <s-banner tone="success">
          Quadru automatically linked {data.automaticLinksCreated}{" "}
          {data.automaticLinksCreated === 1 ? "product" : "products"} using
          unique one-to-one SKUs. Product names did not need to match.
        </s-banner>
      )}

      <BrokenLinksNotice links={data.brokenLinks} />

      <CatalogMetricsBar
        metrics={metrics}
        onSelect={(view) => setView(view as CompareView)}
      />

      {data.catalogSnapshot.rebuildFailed ? (
        <s-banner tone="warning">
          <s-paragraph>
            Quadru could not finish reading your Shopify catalog, so this page
            has nothing to show yet. Quadru waits an hour after a failed read
            before trying again. Reload this page after that and it will start a
            new attempt. If it stays empty, contact support.
          </s-paragraph>
        </s-banner>
      ) : data.catalogSnapshot.building ? (
        <s-banner tone="info">
          <s-paragraph>
            Quadru is building your Shopify catalog view in the background. This
            page will fill in shortly. Refresh in a moment.
          </s-paragraph>
        </s-banner>
      ) : (
        data.catalogSnapshot.stale && (
          <s-banner tone="info">
            <s-paragraph>
              Showing your last saved Shopify catalog
              {data.catalogSnapshot.snapshotAt ? (
                <>
                  {" from "}
                  <RelativeTime iso={data.catalogSnapshot.snapshotAt} />
                </>
              ) : (
                ""
              )}
              . Quadru is refreshing it in the background.
            </s-paragraph>
          </s-banner>
        )
      )}

      {stats.sweepPartial && (
        <s-banner tone="info">
          This store is large, so this page covers the first{" "}
          {SWEEP_VARIANT_CEILING.toLocaleString("en-US")} product variants. Rows
          on every page are still compared live.
        </s-banner>
      )}

      {data.syncPairLinked &&
        stats.locationScoped &&
        stats.inventoryDrift > 0 && (
          <s-banner tone="warning">
            {stats.inventoryDrift === 1
              ? "1 linked product has"
              : `${stats.inventoryDrift} linked products have`}{" "}
            different stock counts between Shopify and Square at your linked
            locations. Use Review and sync in{" "}
            <s-link href="/app/settings">Settings</s-link> to see and resolve
            the differences.
          </s-banner>
        )}

      <style>{CHANNEL_CELL_BUTTON_STYLES}</style>
      <style>{SKU_VARIANTS_BUTTON_STYLES}</style>
      <TableRowHoverWash />
      <s-section padding="none" accessibilityLabel="Catalog comparison">
        {rowCount === 0 ? (
          <>
            {/* Mirrors the 0.5rem padding s-table gives its filters slot so
                the bar doesn't shift between the empty and table states. The
                toolbar always renders: the tabs are the only way back out of
                an empty view. */}
            <s-box padding="small-200">
              <CatalogToolbar {...toolbarProps} />
            </s-box>
            <s-stack
              direction="block"
              gap="small-200"
              alignItems="center"
              paddingBlock="large-400"
              paddingInline="base"
            >
              <s-heading>Nothing in this view</s-heading>
              <s-paragraph color="subdued">
                {hasFilters
                  ? "Try a different search term"
                  : EMPTY_VIEW_COPY[params.view]}
              </s-paragraph>
            </s-stack>
          </>
        ) : (
          <PolarisPaginatedTable
            variant={tableVariant}
            hasPreviousPage={pagination.hasPreviousPage}
            hasNextPage={pagination.hasNextPage}
            onPreviousPage={goPrevious}
            onNextPage={goNext}
          >
            {selectedIds.size > 0 ? (
              <s-box
                slot="filters"
                padding="small"
                background="strong"
                borderRadius="base"
              >
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-button
                    variant="tertiary"
                    commandFor="catalog-selection-menu"
                  >
                    {selectedIds.size} selected
                  </s-button>
                  <s-menu
                    id="catalog-selection-menu"
                    accessibilityLabel="Selection actions"
                  >
                    {!allSelected ? (
                      <s-button onClick={() => toggleAll(true)}>
                        Select all {visibleIds.length} on page
                      </s-button>
                    ) : null}
                    <s-button onClick={() => setSelectedIds(new Set())}>
                      Unselect all
                    </s-button>
                  </s-menu>
                </s-stack>
              </s-box>
            ) : (
              <CatalogToolbar slot="filters" {...toolbarProps} />
            )}

            <>
              <CatalogTableHeaderRow
                columns={columns}
                allSelected={allSelected}
                someSelected={someSelected}
                onToggleAll={toggleAll}
              />
              <s-table-body>
                {data.rows.map((row) => {
                  const rowKey =
                    row.kind === "square" ? `square-${row.id}` : row.id;

                  if (row.kind === "square") {
                    return (
                      <CatalogSquareRow
                        key={rowKey}
                        row={row}
                        columns={columns}
                        selected={selectedIds.has(row.id)}
                        onSelectedChange={(selected) =>
                          toggleRow(row.id, selected)
                        }
                      />
                    );
                  }

                  return (
                    <CatalogShopifyRow
                      key={rowKey}
                      row={row}
                      columns={columns}
                      selected={selectedIds.has(row.id)}
                      onSelectedChange={(selected) =>
                        toggleRow(row.id, selected)
                      }
                      adminProductsUrl={adminProductsUrl}
                      canWriteCatalog={data.canWriteCatalog}
                      onExport={exportController.openFor}
                    />
                  );
                })}
              </s-table-body>
            </>
          </PolarisPaginatedTable>
        )}
      </s-section>

      <FooterHelp />
    </s-page>
  );
}
