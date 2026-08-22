import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  useFetcher,
  useLoaderData,
  useNavigate,
  useRevalidator,
  useRouteError,
  useSearchParams,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  handleSquareImportIntent,
  handleSquareItemLifecycleIntent,
} from "../.server/square-item-actions";
import { getSquareConnection, hasSquareScopes } from "../.server/square/client";
import {
  RefreshAlreadyRunningError,
  getLatestRefreshLog,
  startFullRefresh,
} from "../.server/square/refresh";
import {
  SavedViewError,
  createSavedView,
  deleteSavedView,
  duplicateSavedView,
  listSavedViews,
  renameSavedView,
  updateSavedViewConfig,
  type SavedViewConfig,
  type SavedViewSummary,
} from "../.server/saved-views";
import { SQUARE_CATALOG_WRITE_SCOPES } from "../.server/square/oauth";
import {
  itemStockStatus,
  variationStockStatus,
} from "../.server/square/stock-status";
import {
  KEYSET_FETCH_LIMIT,
  buildItemOrderBy,
  buildItemWhere,
  buildKeysetWhere,
  encodeCursor,
  parseCursorRequest,
  parseLibraryParams,
} from "../.server/library-query";
import {
  DEFAULT_LIBRARY_SORT,
  PAGE_SIZE,
  UNCATEGORIZED,
  type LibraryParams,
  type LibrarySort,
} from "../lib/library";
import { formatMoney, formatPriceRange } from "../lib/format";
import { RECONNECT_BEFORE_MANAGING_ITEMS } from "../lib/constants";
import { FooterHelp } from "../components/FooterHelp";
import { PolarisPaginatedTable } from "../components/PolarisPaginatedTable";
import { QuickImportAction } from "../components/QuickImportAction";
import { Thumbnail } from "../components/Thumbnail";
import {
  SKU_VARIANTS_BUTTON_STYLES,
  VariantsCell,
  disclosureCellProps,
} from "../components/SkuVariantsPopover";
import { TableRowHoverWash } from "../components/TableRowHoverWash";
import { TruncatedName } from "../components/TruncatedName";
import { useTableVariant } from "../components/useTableVariant";
import { DebouncedSearchField } from "../components/DebouncedSearchField";
import { useRefreshStatusPolling } from "../hooks/useRefreshStatusPolling";
import { useSequentialFetcherQueue } from "../hooks/useSequentialFetcherQueue";
import { useTopLevelAuthorizationRedirect } from "../hooks/useTopLevelAuthorizationRedirect";
import { PopoverOption } from "../components/SelectPopoverFilter";
import {
  SquareBulkImportModal,
  useSquareBulkImport,
  type SquareBulkImportItem,
} from "../components/SquareBulkImport";
import type { action as homeAction } from "./app._index";
import "../styles/square-products.css";

// The SavedView scope for this surface.
const SAVED_VIEWS_PAGE = "square-products";

// This page reads only the local DB on GET so it stays fast; Square API
// calls (catalog, inventory, merchant refresh) only happen from the
// refresh-full / refresh-item actions below.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const connection = await getSquareConnection(shop);
  const url = new URL(request.url);

  // No redirect: a nav item that teleports elsewhere reads as a bug. The
  // component renders an empty state with a Connect action instead.
  if (!connection) {
    return { connected: false as const };
  }

  const params = parseLibraryParams(url.searchParams);
  const { direction, cursor } = parseCursorRequest(
    url.searchParams,
    params.sort,
  );
  // `baseWhere` (filters only) drives the total count and the empty state; the
  // keyset predicate narrows the page fetch to rows past the cursor without
  // an OFFSET scan.
  const baseWhere = buildItemWhere(shop, params);
  const keysetWhere = buildKeysetWhere(params.sort, cursor, direction);
  const where = keysetWhere ? { AND: [baseWhere, keysetWhere] } : baseWhere;

  const [
    itemCountAll,
    categoryRows,
    locationRows,
    refreshLog,
    total,
    fetchedRows,
    views,
  ] = await Promise.all([
    prisma.squareItem.count({ where: { shop } }),
    prisma.squareCategory.findMany({
      where: { shop },
      orderBy: { name: "asc" },
    }),
    prisma.squareLocation.findMany({
      where: { shop },
      orderBy: { name: "asc" },
    }),
    getLatestRefreshLog(shop),
    prisma.squareItem.count({ where: baseWhere }),
    prisma.squareItem.findMany({
      where,
      // Reversed for a backward (Previous) fetch; re-ordered below. One row
      // past the page tells us whether another page exists in that direction.
      orderBy: buildItemOrderBy(params.sort, direction),
      take: KEYSET_FETCH_LIMIT,
      select: {
        id: true,
        squareItemId: true,
        name: true,
        skuMin: true,
        categoryName: true,
        locationsLabel: true,
        presentAtAllLocations: true,
        locationIds: true,
        soldByText: true,
        status: true,
        priceMinCents: true,
        priceMaxCents: true,
        hasVariablePrice: true,
        currency: true,
        imageUrl: true,
        lastRefreshedAt: true,
        refreshError: true,
        createdAt: true,
        sourceUpdatedAt: true,
        variations: {
          orderBy: { ordinal: "asc" },
          select: {
            squareVariationId: true,
            name: true,
            sku: true,
            pricingType: true,
            priceCents: true,
            currency: true,
            stockable: true,
            inventoryTotal: true,
            inventory: true,
            rawJson: true,
          },
        },
      },
    }),
    listSavedViews(shop, SAVED_VIEWS_PAGE),
  ]);

  // Trim the sentinel extra row and resolve the page's cursors. A backward
  // fetch came back in reversed order, so drop the extra from the far end and
  // flip the rest into natural (display) order.
  const hasExtra = fetchedRows.length > PAGE_SIZE;
  const trimmed = hasExtra ? fetchedRows.slice(0, PAGE_SIZE) : fetchedRows;
  const items = direction === "backward" ? [...trimmed].reverse() : trimmed;

  const pageInfo = {
    // A backward fetch only happens from a later page, so a Next always exists;
    // a forward fetch with a cursor always has a Previous.
    hasPreviousPage: direction === "backward" ? hasExtra : cursor !== null,
    hasNextPage: direction === "backward" ? true : hasExtra,
    startCursor: items.length > 0 ? encodeCursor(items[0], params.sort) : null,
    endCursor:
      items.length > 0
        ? encodeCursor(items[items.length - 1], params.sort)
        : null,
  };

  // Which page items already exist in Shopify: drives the row-level quick
  // import icon (unlinked) vs the quiet "In Shopify" check (linked).
  const productLinks = await prisma.productLink.findMany({
    where: {
      shop,
      // Only ACTIVE links mean "this item is in Shopify". A tombstoned link
      // (P1-4 — its Shopify product was deleted) must show as importable again,
      // not as the quiet "In Shopify" check.
      status: "ACTIVE",
      squareItemId: { in: items.map((item) => item.squareItemId) },
    },
    select: { squareItemId: true },
  });
  const linkedSquareItemIds = new Set(
    productLinks.map((link) => link.squareItemId),
  );

  // One clock for the whole page: a timed sold-out toggle (sold_out_valid_until)
  // is judged against the moment the list was served.
  const now = new Date();
  const allLocationIds = locationRows.map((l) => l.squareLocationId);

  return {
    connected: true as const,
    views,
    deleted: url.searchParams.get("deleted") === "1",
    canWriteCatalog: hasSquareScopes(
      connection.scopes,
      SQUARE_CATALOG_WRITE_SCOPES,
    ),
    itemCountAll,
    categories: categoryRows.map((c) => ({
      id: c.squareCategoryId,
      name: c.name,
    })),
    locations: locationRows.map((l) => ({
      id: l.squareLocationId,
      name: l.name,
    })),
    refreshLog: refreshLog
      ? {
          id: refreshLog.id,
          type: refreshLog.type,
          status: refreshLog.status,
          startedAt: refreshLog.startedAt.toISOString(),
          completedAt: refreshLog.completedAt
            ? refreshLog.completedAt.toISOString()
            : null,
          itemsFetched: refreshLog.itemsFetched,
          categoriesFetched: refreshLog.categoriesFetched,
          locationsFetched: refreshLog.locationsFetched,
          errorMessage: refreshLog.errorMessage,
        }
      : null,
    params,
    total,
    pageInfo,
    items: items.map((item) => {
      // Status derivation mirrors the Square Dashboard's item library: tracked
      // variations roll up to a count, untracked ones to Available/Sold out —
      // see stock-status.ts. The sold-out rollup needs the item's presence
      // set, which is every connected location when present_at_all_locations.
      const presenceLocationIds = item.presentAtAllLocations
        ? allLocationIds
        : item.locationIds;
      const variationStatuses = item.variations.map((variation) =>
        variationStockStatus(variation, presenceLocationIds, now),
      );

      return {
        id: item.id,
        squareItemId: item.squareItemId,
        inShopify: linkedSquareItemIds.has(item.squareItemId),
        name: item.name,
        categoryName: item.categoryName,
        presentAtAllLocations: item.presentAtAllLocations,
        locationIds: item.locationIds,
        soldByText: item.soldByText,
        status: item.status,
        priceMinCents: item.priceMinCents,
        priceMaxCents: item.priceMaxCents,
        hasVariablePrice: item.hasVariablePrice,
        currency: item.currency,
        imageUrl: item.imageUrl,
        lastRefreshedAt: item.lastRefreshedAt.toISOString(),
        refreshError: item.refreshError,
        stock: itemStockStatus(variationStatuses),
        variations: item.variations.map((variation, index) => ({
          id: variation.squareVariationId,
          name: variation.name,
          sku: variation.sku,
          pricingType: variation.pricingType,
          priceCents: variation.priceCents,
          currency: variation.currency,
          stock: variationStatuses[index],
        })),
      };
    }),
  };
};

export const action = async (args: ActionFunctionArgs) => {
  const formData = await args.request.formData();
  const intent = formData.get("intent");

  if (intent === "refresh-full") {
    const { session } = await authenticate.admin(args.request);
    try {
      const { refreshLogId } = await startFullRefresh(session.shop);
      return { refreshStarted: true as const, refreshLogId };
    } catch (error) {
      if (error instanceof RefreshAlreadyRunningError) {
        return { refreshAlreadyRunning: true as const };
      }
      throw error;
    }
  }

  if (intent === "import-preview" || intent === "import-item") {
    const { admin, session } = await authenticate.admin(args.request);
    const squareItemId = String(formData.get("squareItemId") ?? "");
    if (!squareItemId) return { ok: false as const };

    return handleSquareImportIntent(intent, {
      admin,
      shop: session.shop,
      squareItemId,
      uploadImage: formData.get("uploadImage") === "true",
    });
  }

  if (
    intent === "archive-item" ||
    intent === "unarchive-item" ||
    intent === "delete-item"
  ) {
    const { session } = await authenticate.admin(args.request);
    const squareItemId = String(formData.get("squareItemId") ?? "");
    if (!squareItemId) return { ok: false as const };

    return handleSquareItemLifecycleIntent(intent, {
      shop: session.shop,
      squareItemId,
    });
  }

  if (
    intent === "view-create" ||
    intent === "view-update" ||
    intent === "view-rename" ||
    intent === "view-duplicate" ||
    intent === "view-delete"
  ) {
    const { session } = await authenticate.admin(args.request);
    const shop = session.shop;
    try {
      if (intent === "view-create") {
        const config = JSON.parse(String(formData.get("config") ?? "null"));
        const view = await createSavedView(
          shop,
          SAVED_VIEWS_PAGE,
          formData.get("name"),
          config,
        );
        return { viewCreated: { id: view.id, name: view.name } };
      }
      const viewId = String(formData.get("viewId") ?? "");
      if (!viewId) return { ok: false as const };
      if (intent === "view-update") {
        const config = JSON.parse(String(formData.get("config") ?? "null"));
        await updateSavedViewConfig(shop, SAVED_VIEWS_PAGE, viewId, config);
        return { viewUpdated: true as const };
      }
      if (intent === "view-rename") {
        await renameSavedView(
          shop,
          SAVED_VIEWS_PAGE,
          viewId,
          formData.get("name"),
        );
        return { viewRenamed: true as const };
      }
      if (intent === "view-duplicate") {
        const view = await duplicateSavedView(shop, SAVED_VIEWS_PAGE, viewId);
        return { viewCreated: { id: view.id, name: view.name } };
      }
      await deleteSavedView(shop, SAVED_VIEWS_PAGE, viewId);
      return { viewDeleted: true as const };
    } catch (error) {
      if (error instanceof SavedViewError) {
        return { viewError: error.message };
      }
      if (error instanceof SyntaxError) {
        return { viewError: "The view could not be saved. Try again." };
      }
      console.error(`Failed ${intent} for ${shop}`, error);
      return { viewError: "Could not update views. Try again." };
    }
  }

  return { ok: false as const };
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

type LoaderData = Awaited<ReturnType<typeof loader>>;
type PageData = Extract<LoaderData, { connected: true }>;
type LibraryItem = PageData["items"][number];
type RefreshLogSummary = PageData["refreshLog"];

function renderLocationsCell(
  item: LibraryItem,
  locationNameById: Map<string, string>,
): string {
  if (item.presentAtAllLocations) return "All locations";
  if (item.locationIds.length === 0) return "—";
  const [firstId, ...rest] = item.locationIds;
  const firstName = locationNameById.get(firstId) ?? firstId;
  return rest.length > 0 ? `${firstName} +${rest.length}` : firstName;
}

type LibraryVariation = LibraryItem["variations"][number];

// Matches normalizeSku's semantics (app/.server/catalog-compare.ts): trim,
// uppercase, blank becomes null. Restated here (not imported) because this
// component also renders on the client, and normalizeSku lives in a
// server-only module. Comparison only — the cell below still displays the
// variation's own stored text.
function normalizedSkuKey(sku: string | null): string | null {
  if (!sku) return null;
  const normalized = sku.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

/** Collapsed-parent SKU cell: the lowest normalized SKU under localeCompare
 *  (the ordering the skuMin sort column approximates in the database) plus a
 *  subdued count of the other variations that also have one, for example
 *  "TEA-001 +3". The winning variation's own stored text renders, never the
 *  normalized form. A product with no SKU on any variation shows "No SKUs". */
function skuRollupCell(variations: LibraryVariation[]) {
  let winnerText: string | null = null;
  let winnerKey: string | null = null;
  let withSkuCount = 0;
  for (const variation of variations) {
    const key = normalizedSkuKey(variation.sku);
    if (key === null) continue;
    withSkuCount += 1;
    if (winnerKey === null || key.localeCompare(winnerKey) < 0) {
      winnerKey = key;
      winnerText = variation.sku;
    }
  }
  if (winnerText === null) return <s-text color="subdued">No SKUs</s-text>;
  const otherCount = withSkuCount - 1;
  return (
    <>
      {winnerText}
      {otherCount > 0 && <s-text color="subdued"> +{otherCount}</s-text>}
    </>
  );
}

function variationPriceLabel(variation: LibraryVariation): string {
  if (variation.pricingType === "VARIABLE_PRICING") return "Variable";
  return formatMoney(variation.priceCents, variation.currency) ?? "—";
}

// Counts can be fractional for weight-sold items, so allow a few decimals but
// keep whole numbers clean.
function formatAvailableCount(total: number): string {
  return total.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

/** Shared by the item row (rollup) and the variant popover's Status column,
 *  mirroring the Square Dashboard's Status column: tracked stock reads as a
 *  count (caution tone when some locations or variations are sold out),
 *  untracked stock as Available/Sold out — see stock-status.ts for the
 *  derivation. */
function stockBadge(stock: LibraryItem["stock"]) {
  if (stock.kind === "available")
    return <s-badge tone="success">Available</s-badge>;
  if (stock.kind === "soldOut" || stock.total <= 0)
    return <s-badge tone="critical">Sold out</s-badge>;
  return (
    <s-badge
      tone={stock.partial ? "caution" : "success"}
    >{`${formatAvailableCount(stock.total)} available`}</s-badge>
  );
}

// Same inter-item pacing as the bulk import queue.
const BULK_ACTION_PACING_MS = 300;

type BulkRowActionIntent = "archive-item" | "unarchive-item" | "delete-item";

const BULK_ACTION_VERBS: Record<
  BulkRowActionIntent,
  { progress: string; done: string }
> = {
  "archive-item": { progress: "Archiving", done: "archived" },
  "unarchive-item": { progress: "Unarchiving", done: "unarchived" },
  "delete-item": { progress: "Deleting", done: "deleted" },
};

/** Sequential archive/delete adapter: progress is a line in the selection
 * bar and the outcome lands as one terminal toast. */
function useBulkRowActions(onSettled: () => void) {
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<typeof action>();
  const [run, setRun] = useState<{
    intent: BulkRowActionIntent;
    total: number;
  } | null>(null);
  const successCountRef = useRef(0);
  const failCountRef = useRef(0);
  const abortedRef = useRef(false);

  const start = (intent: BulkRowActionIntent, squareItemIds: string[]) => {
    if (squareItemIds.length === 0) return;
    successCountRef.current = 0;
    failCountRef.current = 0;
    abortedRef.current = false;
    setRun({ intent, total: squareItemIds.length });
    queue.start(squareItemIds);
  };

  const queue = useSequentialFetcherQueue<
    string,
    Awaited<ReturnType<typeof action>>
  >({
    idle: fetcher.state === "idle",
    data: fetcher.data,
    paceMs: BULK_ACTION_PACING_MS,
    submit: (squareItemId) => {
      if (!run) return;
      fetcher.submit({ intent: run.intent, squareItemId }, { method: "post" });
    },
    onResult: (_squareItemId, data) => {
      if (!run) return "abort";
      if (data && "writePermissionRequired" in data) {
        abortedRef.current = true;
        return "abort";
      }
      if (
        data &&
        ("itemArchived" in data ||
          "itemUnarchived" in data ||
          "itemDeleted" in data ||
          ("itemNotFound" in data && run.intent === "delete-item"))
      ) {
        successCountRef.current += 1;
      } else {
        failCountRef.current += 1;
      }
      return "continue";
    },
    onSettled: () => {
      if (!run) return;
      const success = successCountRef.current;
      const failed = failCountRef.current;
      const verb = BULK_ACTION_VERBS[run.intent].done;
      if (abortedRef.current) {
        shopify.toast.show(RECONNECT_BEFORE_MANAGING_ITEMS, {
          isError: true,
        });
      } else {
        shopify.toast.show(
          failed === 0
            ? `${success} item${success === 1 ? "" : "s"} ${verb}`
            : `${success} ${verb} · ${failed} failed`,
          { isError: success === 0 && failed > 0 },
        );
      }
      // One revalidation at the end (not per item): the loader refetch
      // prunes deleted rows and refreshes statuses without churning the
      // selection mid-run.
      revalidator.revalidate();
      onSettled();
      setRun(null);
    },
  });

  return { run, completedCount: queue.completedCount, start };
}

function ItemTableRow({
  item,
  locationNameById,
  columns,
  selected,
  onSelectedChange,
}: {
  item: LibraryItem;
  locationNameById: Map<string, string>;
  columns: ColumnToggles;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
}) {
  const detailHref = `/app/square/items/${encodeURIComponent(item.squareItemId)}`;
  const tooltipId = `refresh-error-${item.id}`;
  const multiVariation = item.variations.length > 1;
  const singleVariation = multiVariation ? null : (item.variations[0] ?? null);

  return (
    // Clicking the row's dead space follows the name link (the admin's
    // index-table pattern); interactive cells claim their clicks first.
    <s-table-row clickDelegate={`square-item-link-${item.id}`}>
      <s-table-cell>
        {/* Fixed tracks (checkbox 20px · image 40px · name 1fr with this
            page's 160px floor), matching the Catalog's lead: the gaps are
            ours instead of the table's cell padding, images land on one x
            in every row, fixed tracks cannot wrap, and surplus width is
            absorbed by the name track. The floor keeps the column from
            collapsing under squeeze (neighbors would overlay the lead);
            TruncatedName's caps keep the title on its width budget. */}
        <s-grid
          gridTemplateColumns="20px 40px minmax(160px, 1fr)"
          gap="small"
          alignItems="center"
        >
          {/* checked/indeterminate are spread only when true: passing
              checked={false} server-renders a checked="false" attribute,
              which a custom element reads as checked — every box would
              flash checked on page load before hydration corrects it. */}
          <s-checkbox
            label={`Select ${item.name}`}
            labelAccessibilityVisibility="exclusive"
            {...(selected ? { checked: true } : {})}
            onChange={(event) => onSelectedChange(event.currentTarget.checked)}
          />
          <Thumbnail imageUrl={item.imageUrl} name={item.name} />
          <s-grid
            gridTemplateColumns="minmax(0, 1fr) auto"
            gap="small-200"
            alignItems="center"
          >
            {/* Tighter than the Inventory page's 340: auto layout hands
                each column slack proportional to its content, and with
                seven columns the product column was hoarding it. */}
            <TruncatedName maxWidth={240} wrap>
              <s-link
                id={`square-item-link-${item.id}`}
                href={detailHref}
                tone="neutral"
              >
                {item.name}
              </s-link>
            </TruncatedName>
            {item.refreshError ? (
              <>
                <s-icon
                  type="alert-circle"
                  tone="critical"
                  interestFor={tooltipId}
                />
                <s-tooltip id={tooltipId}>{item.refreshError}</s-tooltip>
              </>
            ) : null}
          </s-grid>
        </s-grid>
      </s-table-cell>
      {columns.sku && (
        <s-table-cell>
          {/* One reserved wrapper for every state (rollup, SKU,
              placeholder), so the column measures the same on every row.
              Inert text: the Variants cell beside it lists every variant. */}
          <TruncatedName maxWidth={120} reserve>
            {multiVariation
              ? skuRollupCell(item.variations)
              : (singleVariation?.sku ?? (
                  <s-text color="subdued">No SKU</s-text>
                ))}
          </TruncatedName>
        </s-table-cell>
      )}
      {columns.variants && (
        <s-table-cell {...disclosureCellProps(true)}>
          <VariantsCell
            popoverId={`square-variants-popover-${item.id}`}
            productName={item.name}
            entries={item.variations.map((variation) => ({
              key: variation.id,
              name: variation.name,
              sku: variation.sku,
              priceLabel: variationPriceLabel(variation),
              status: stockBadge(variation.stock),
            }))}
          />
        </s-table-cell>
      )}
      {columns.category && (
        <s-table-cell>{item.categoryName ?? "—"}</s-table-cell>
      )}
      {columns.locations && (
        <s-table-cell>
          {renderLocationsCell(item, locationNameById)}
        </s-table-cell>
      )}
      {columns.status && (
        <s-table-cell id={`square-inventory-cell-${item.id}`}>
          {stockBadge(item.stock)}
        </s-table-cell>
      )}
      {columns.price && (
        <s-table-cell id={`square-price-cell-${item.id}`}>
          {formatPriceRange(item)}
        </s-table-cell>
      )}
      {columns.action && (
        <s-table-cell id={`square-actions-cell-${item.id}`}>
          <QuickImportAction item={item} />
        </s-table-cell>
      )}
    </s-table-row>
  );
}

function EmptyLibraryHero({
  refreshLog,
  busy,
  onRefresh,
}: {
  refreshLog: RefreshLogSummary;
  busy: boolean;
  onRefresh: () => void;
}) {
  // There is deliberately no "run your first refresh" state: connecting Square
  // pulls the catalog, and webhooks keep it current. A connected shop with no
  // refresh log at all means the connect-time refresh never started, which
  // reads to the merchant the same way an empty catalog does — offer the same
  // "Check again" out below rather than a first-run chore.
  if (refreshLog?.status === "ERROR") {
    return (
      <s-stack direction="block" gap="base">
        <s-paragraph>
          {refreshLog.errorMessage ?? "The last refresh failed."}
        </s-paragraph>
        <s-button
          variant="primary"
          disabled={busy}
          loading={busy}
          onClick={onRefresh}
        >
          Try again
        </s-button>
      </s-stack>
    );
  }

  return (
    <s-stack direction="block" gap="base">
      <s-paragraph>
        Your Square catalog doesn&rsquo;t have any items yet.
      </s-paragraph>
      <s-button
        variant="secondary"
        disabled={busy}
        loading={busy}
        onClick={onRefresh}
      >
        Check again
      </s-button>
    </s-stack>
  );
}

/** Every column except Product, which carries the row's identity and its
 *  checkbox. Key order is table order, and every list below repeats it: the
 *  dirty check compares configs as JSON strings, so a stray key order would
 *  read as a change. */
interface ColumnToggles {
  sku: boolean;
  variants: boolean;
  category: boolean;
  locations: boolean;
  status: boolean;
  price: boolean;
  action: boolean;
}

const COLUMN_TOGGLES: Array<{ key: keyof ColumnToggles; label: string }> = [
  { key: "sku", label: "SKU" },
  { key: "variants", label: "Variants" },
  { key: "category", label: "Category" },
  { key: "locations", label: "Locations" },
  { key: "status", label: "Status" },
  { key: "price", label: "Price" },
  { key: "action", label: "Action" },
];

const ALL_COLUMNS_VISIBLE: ColumnToggles = {
  sku: true,
  variants: true,
  category: true,
  locations: true,
  status: true,
  price: true,
  action: true,
};

/** What the built-in "All" view means: no filters, default sort, every
 *  column on. */
const DEFAULT_VIEW_CONFIG: SavedViewConfig = {
  status: null,
  category: null,
  location: null,
  sort: DEFAULT_LIBRARY_SORT,
  columns: ALL_COLUMNS_VISIBLE,
};

/** One constructor for every config this file compares, so JSON.stringify
 *  equality can't be defeated by key order. */
function normalizedViewConfig(config: SavedViewConfig): SavedViewConfig {
  return {
    status: config.status,
    category: config.category,
    location: config.location,
    sort: config.sort,
    columns: {
      sku: config.columns.sku,
      variants: config.columns.variants,
      category: config.columns.category,
      locations: config.columns.locations,
      status: config.columns.status,
      price: config.columns.price,
      action: config.columns.action,
    },
  };
}

// Column visibility rides in the URL like the admin's own selectedColumns
// param (verified on /orders): the param lists the VISIBLE columns, appears
// only while the setup differs from the active view's saved config, and its
// absence means "the view's own columns". Refresh persistence and
// shareability come free with the URL.
function serializeColumns(columns: ColumnToggles): string {
  return COLUMN_TOGGLES.filter(({ key }) => columns[key])
    .map(({ key }) => key)
    .join(",");
}

function parseColumnsParam(value: string): ColumnToggles {
  const visible = new Set(value.split(","));
  return {
    sku: visible.has("sku"),
    variants: visible.has("variants"),
    category: visible.has("category"),
    locations: visible.has("locations"),
    status: visible.has("status"),
    price: visible.has("price"),
    action: visible.has("action"),
  };
}

/** Clears every keyset pagination marker so a filter/sort/view change lands
 *  back on the first page. `page` is swept too, in case a pre-keyset URL is
 *  still bookmarked. */
function clearPagination(params: URLSearchParams): void {
  params.delete("after");
  params.delete("before");
  params.delete("page");
}

const VIEWS_POPOVER_ID = "square-views-popover";
const SAVE_VIEW_MENU_ID = "square-view-save-menu";
const SAVE_VIEW_MODAL_ID = "square-view-save-modal";
const RENAME_VIEW_MODAL_ID = "square-view-rename-modal";
const DELETE_VIEW_MODAL_ID = "square-view-delete-modal";
// Mirrors SAVED_VIEW_NAME_MAX in app/.server/saved-views.ts — restated here
// because a value import from a .server module can't reach the client.
const VIEW_NAME_MAX = 40;

type SortField =
  "name" | "sku" | "price" | "added" | "updated" | "category" | "location";
type SortDirection = "asc" | "desc";

const SORT_FIELDS: Array<{
  field: SortField;
  label: string;
  // Direction wording adapts to the field: alphabetical fields read A–Z,
  // numeric fields read lowest/highest, dates read oldest/newest.
  directionLabels: Record<SortDirection, string>;
}> = [
  {
    field: "name",
    label: "Product",
    directionLabels: { asc: "A–Z", desc: "Z–A" },
  },
  {
    field: "sku",
    label: "SKU",
    directionLabels: { asc: "A–Z", desc: "Z–A" },
  },
  {
    field: "price",
    label: "Price",
    directionLabels: { asc: "Lowest first", desc: "Highest first" },
  },
  {
    field: "added",
    label: "Date added",
    directionLabels: { asc: "Oldest first", desc: "Newest first" },
  },
  {
    field: "updated",
    label: "Last updated",
    directionLabels: { asc: "Oldest first", desc: "Newest first" },
  },
  {
    field: "category",
    label: "Category",
    directionLabels: { asc: "A–Z", desc: "Z–A" },
  },
  {
    field: "location",
    label: "Location",
    directionLabels: { asc: "A–Z", desc: "Z–A" },
  },
];

function ItemLibrarySection({
  items,
  total,
  params,
  pageInfo,
  views,
  categories,
  locations,
  locationNameById,
  canWriteCatalog,
}: {
  items: LibraryItem[];
  total: number;
  params: LibraryParams;
  pageInfo: PageData["pageInfo"];
  views: SavedViewSummary[];
  categories: PageData["categories"];
  locations: PageData["locations"];
  locationNameById: Map<string, string>;
  canWriteCatalog: boolean;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const shopify = useAppBridge();
  const tableVariant = useTableVariant();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Collapsed by default like the admin's index tables; stays open while a
  // query is active so the filter being applied is never invisible.
  const [searchOpen, setSearchOpen] = useState(Boolean(params.q));

  // Saved views, admin-style: ?view= names the active one; "All" is the
  // built-in default. Filters and sort live in the URL, so a view switch is
  // a params rewrite; columns are component state seeded from the view.
  const activeViewId = searchParams.get("view");
  const activeView = views.find((view) => view.id === activeViewId) ?? null;
  const activeViewKey = activeView?.id ?? null;
  // Without a saved view, the baseline absorbs the status preset: sitting
  // on All/Active/Archived is a place, not a change — like the admin's
  // built-in tabs, only real tweaks (filters, sort, columns) read as dirty.
  const baselineConfig = activeView?.config ?? {
    ...DEFAULT_VIEW_CONFIG,
    status: params.status ?? null,
  };

  // Column visibility derives straight from the URL (?columns= lists the
  // visible ones); absent means the active view's saved columns. Product
  // stays always-on: it is the row's identity and its checkbox. The stock
  // badges ("Sold out" / "N available") are this page's status column —
  // active/archived visibility already lives in the status filter pill, so
  // a second Status column would just double the name.
  const columnsParam = searchParams.get("columns");
  const visibleColumns =
    columnsParam === null
      ? baselineConfig.columns
      : parseColumnsParam(columnsParam);

  const updateColumns = (mutate: (current: ColumnToggles) => ColumnToggles) => {
    const next = mutate(visibleColumns);
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        if (JSON.stringify(next) === JSON.stringify(baselineConfig.columns)) {
          params.delete("columns");
        } else {
          params.set("columns", serializeColumns(next));
        }
        return params;
      },
      { replace: true },
    );
  };

  const currentConfig = normalizedViewConfig({
    status: params.status,
    category: params.category,
    location: params.location,
    sort: params.sort,
    columns: visibleColumns,
  });
  const viewDirty =
    JSON.stringify(currentConfig) !==
    JSON.stringify(normalizedViewConfig(baselineConfig));

  /** The pill's built-in presets (All / Active / Archived) act like the old
   *  status filter: they leave the current category/location/columns alone
   *  and only clear the active view and set the status — tweak-then-save
   *  keeps working from any preset. */
  const selectStatusPreset = (status: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("view");
        if (status) next.set("status", status);
        else next.delete("status");
        clearPagination(next);
        return next;
      },
      { replace: true },
    );
  };

  /** Rewrites the URL to a view's config. Dropping the columns param means
   *  "the view's own columns" — switching or resetting discards uncommitted
   *  tweaks, exactly like the admin's own views. */
  const applyViewConfig = (viewId: string | null, config: SavedViewConfig) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        const setOrDelete = (key: string, value: string | null) => {
          if (value) next.set(key, value);
          else next.delete(key);
        };
        setOrDelete("view", viewId);
        setOrDelete("status", config.status);
        setOrDelete("category", config.category);
        setOrDelete("location", config.location);
        setOrDelete(
          "sort",
          config.sort === DEFAULT_LIBRARY_SORT ? null : config.sort,
        );
        next.delete("columns");
        clearPagination(next);
        return next;
      },
      { replace: true },
    );
  };

  // View CRUD. One fetcher: the operations are modal- or menu-driven and
  // never overlap.
  const viewsFetcher = useFetcher<typeof action>();
  const viewsBusy = viewsFetcher.state !== "idle";
  const [viewNameDraft, setViewNameDraft] = useState("");
  const [viewMenuTarget, setViewMenuTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);

  useEffect(() => {
    const data = viewsFetcher.data;
    if (!data) return;
    const closeModal = (id: string) =>
      (
        document.getElementById(id) as
          (HTMLElement & { hideOverlay?: () => void }) | null
      )?.hideOverlay?.();
    if ("viewError" in data && data.viewError) {
      shopify.toast.show(data.viewError, { isError: true });
      return;
    }
    if ("viewCreated" in data && data.viewCreated) {
      const created = data.viewCreated;
      shopify.toast.show(`View "${created.name}" saved`);
      closeModal(SAVE_VIEW_MODAL_ID);
      // The current setup just became this view's saved state, so the
      // columns override is redundant the moment the view activates.
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("view", created.id);
          next.delete("columns");
          return next;
        },
        { replace: true },
      );
    } else if ("viewUpdated" in data) {
      shopify.toast.show("View updated");
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete("columns");
          return next;
        },
        { replace: true },
      );
    } else if ("viewRenamed" in data) {
      shopify.toast.show("View renamed");
      closeModal(RENAME_VIEW_MODAL_ID);
      setViewMenuTarget(null);
    } else if ("viewDeleted" in data) {
      shopify.toast.show("View deleted");
      closeModal(DELETE_VIEW_MODAL_ID);
      if (viewMenuTarget?.id === activeViewKey) {
        applyViewConfig(null, DEFAULT_VIEW_CONFIG);
      }
      setViewMenuTarget(null);
    }
    // Reacting to the fetcher result only — the handlers close over the
    // freshest state on the render where the data lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewsFetcher.data]);
  useEffect(() => {
    const visibleIds = new Set(items.map((item) => item.id));
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  // Built from every item on the page (not just the current selection) so
  // the bulk import modal can still show a name once the run clears
  // selection out from under it.
  const itemNameById = useMemo(
    () => new Map(items.map((item) => [item.squareItemId, item.name])),
    [items],
  );
  const bulkImportModalId = "square-bulk-import-modal";
  const bulkImport = useSquareBulkImport({
    onSettled: () => setSelectedIds(new Set()),
  });
  const bulkDeleteModalId = "square-bulk-delete-modal";
  const bulkActions = useBulkRowActions(() => setSelectedIds(new Set()));
  const bulkActionsBusy = bulkActions.run !== null;

  const hasFilters = Boolean(
    params.q ||
    params.category ||
    params.location ||
    params.status ||
    params.type,
  );

  const updateParam = (key: string, value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) {
          next.set(key, value);
        } else {
          next.delete(key);
        }
        clearPagination(next);
        return next;
      },
      { replace: true },
    );
  };

  // Keyset navigation: Next carries the last row's cursor as ?after=, Previous
  // the first row's as ?before=. The two are mutually exclusive, and any legacy
  // ?page= is swept out. A missing token (an empty page edge) is a no-op.
  const goToCursor = (token: string | null, param: "after" | "before") => {
    if (!token) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("after");
        next.delete("before");
        next.delete("page");
        next.set(param, token);
        return next;
      },
      { replace: true },
    );
  };

  const allSelected =
    items.length > 0 && items.every((item) => selectedIds.has(item.id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  // Page-scoped, matching the checkboxes themselves: selection never spans
  // pages, so this is always exactly the rows the merchant checked.
  const selectedBulkImportItems: SquareBulkImportItem[] = items
    .filter((item) => selectedIds.has(item.id))
    .map((item) => ({ squareItemId: item.squareItemId, name: item.name }));
  const selectedSquareItemIds = selectedBulkImportItems.map(
    (item) => item.squareItemId,
  );
  // Import and Archive only earn their menu slots while something selected
  // still needs them; a mixed selection keeps them (the import run reports
  // already-imported items as skipped, and re-archiving is a no-op).
  const anySelectedNotImported = items.some(
    (item) => selectedIds.has(item.id) && !item.inShopify,
  );
  const anySelectedActive = items.some(
    (item) => selectedIds.has(item.id) && item.status !== "ARCHIVED",
  );
  const anySelectedArchived = items.some(
    (item) => selectedIds.has(item.id) && item.status === "ARCHIVED",
  );

  const toggleAll = (selected: boolean) =>
    setSelectedIds(
      selected ? new Set(items.map((item) => item.id)) : new Set(),
    );

  const toggleItem = (id: string, selected: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });

  const [sortField, sortDirection] = params.sort.split("-") as [
    SortField,
    SortDirection,
  ];
  const applySort = (field: SortField, direction: SortDirection) => {
    const next = `${field}-${direction}` as LibrarySort;
    updateParam("sort", next === DEFAULT_LIBRARY_SORT ? "" : next);
  };
  const sortDirectionLabels =
    SORT_FIELDS.find((option) => option.field === sortField)?.directionLabels ??
    SORT_FIELDS[0].directionLabels;
  const sortFieldLabel =
    SORT_FIELDS.find((option) => option.field === sortField)?.label ??
    SORT_FIELDS[0].label;

  // Current filter values named for the display popover's Category and
  // Location rows ("All" when unfiltered).
  const categoryValueLabel =
    params.category === UNCATEGORIZED
      ? "Uncategorized"
      : (categories.find((category) => category.id === params.category)?.name ??
        "All");
  const locationValueLabel =
    locations.find((location) => location.id === params.location)?.name ??
    "All";

  // Filter pills on the left; search and sort icons on the right. Phones use
  // a second row for search and sort so the three filter labels never crowd
  // or cover those controls.
  const renderFilters = (slot?: "filters") => (
    <s-stack slot={slot} direction="block" gap="small-200">
      {/* s-query-container makes the responsive grid value live. Phones stack
          filters above the search/sort row; wider containers keep one row. */}
      <s-query-container>
        <s-grid
          gridTemplateColumns="@container (inline-size <= 489px) 1fr, auto 1fr"
          gap="small-200"
          alignItems="center"
          minBlockSize="32px"
        >
          {/* max-content columns: s-clickable is full-width by default, which
              wraps a flex stack to one pill per line. Overflow remains
              scrollable on exceptionally narrow phones. */}
          <s-scroll-box accessibilityLabel="Square product filters">
            <s-grid
              gridTemplateColumns="max-content"
              gap="small-200"
              alignItems="center"
            >
              {/* One pill, admin-tabs style: the built-in status presets
                  (All / Active / Archived) and the shop's saved views share
                  a single list. Presets touch only the status param; a
                  saved view applies its whole config. */}
              <s-clickable
                commandFor={VIEWS_POPOVER_ID}
                command="--toggle"
                accessibilityLabel="Views"
                paddingInline="small-300"
                paddingBlock="small-400"
                borderRadius="base"
              >
                <s-stack direction="inline" gap="small-500" alignItems="center">
                  <span style={{ fontWeight: 550, whiteSpace: "nowrap" }}>
                    {activeView?.name ??
                      (params.status === "ACTIVE"
                        ? "Active"
                        : params.status === "ARCHIVED"
                          ? "Archived"
                          : "All")}
                  </span>
                  <s-icon type="select" size="small" />
                </s-stack>
              </s-clickable>
              <s-popover id={VIEWS_POPOVER_ID}>
                <s-box padding="small-400" minInlineSize="220px">
                  <s-stack direction="block" gap="small-500">
                    {[
                      { value: "", label: "All" },
                      { value: "ACTIVE", label: "Active" },
                      { value: "ARCHIVED", label: "Archived" },
                    ].map((preset) => (
                      <PopoverOption
                        key={preset.value || "all"}
                        popoverId={VIEWS_POPOVER_ID}
                        option={preset}
                        selected={
                          !activeView && (params.status ?? "") === preset.value
                        }
                        onChange={(value) => selectStatusPreset(value)}
                      />
                    ))}
                    {views.map((view) => (
                      <s-grid
                        key={view.id}
                        gridTemplateColumns="minmax(0, 1fr) auto"
                        gap="small-200"
                        alignItems="center"
                      >
                        <PopoverOption
                          popoverId={VIEWS_POPOVER_ID}
                          option={{ value: view.id, label: view.name }}
                          selected={view.id === activeViewKey}
                          onChange={() => applyViewConfig(view.id, view.config)}
                        />
                        <s-button
                          icon="menu-horizontal"
                          variant="tertiary"
                          accessibilityLabel={`Manage the ${view.name} view`}
                          commandFor={`square-view-menu-${view.id}`}
                          command="--toggle"
                        />
                        <s-menu
                          id={`square-view-menu-${view.id}`}
                          accessibilityLabel={`Manage the ${view.name} view`}
                        >
                          <s-button
                            icon="edit"
                            commandFor={RENAME_VIEW_MODAL_ID}
                            command="--show"
                            onClick={() => {
                              setViewMenuTarget(view);
                              setViewNameDraft(view.name);
                            }}
                          >
                            Rename view
                          </s-button>
                          <s-button
                            icon="duplicate"
                            disabled={viewsBusy}
                            onClick={() =>
                              viewsFetcher.submit(
                                { intent: "view-duplicate", viewId: view.id },
                                { method: "post" },
                              )
                            }
                          >
                            Duplicate view
                          </s-button>
                          <s-button
                            icon="delete"
                            tone="critical"
                            commandFor={DELETE_VIEW_MODAL_ID}
                            command="--show"
                            onClick={() => setViewMenuTarget(view)}
                          >
                            Delete view
                          </s-button>
                        </s-menu>
                      </s-grid>
                    ))}
                  </s-stack>
                </s-box>
              </s-popover>
            </s-grid>
          </s-scroll-box>

          <s-grid
            gridTemplateColumns="minmax(0, 1fr) auto"
            gap="small-200"
            alignItems="center"
            minBlockSize="32px"
          >
            {searchOpen ? (
              <DebouncedSearchField
                label="Search items"
                placeholder="Search items"
                initialValue={params.q ?? ""}
                onCommit={(value) => updateParam("q", value)}
              />
            ) : (
              <s-box />
            )}

            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-button
                icon="search"
                variant="tertiary"
                accessibilityLabel={searchOpen ? "Close search" : "Search"}
                onClick={() => {
                  if (searchOpen && params.q) updateParam("q", "");
                  setSearchOpen(!searchOpen);
                }}
              />
              <s-button
                icon="layout-columns-3"
                variant="tertiary"
                accessibilityLabel="Display options"
                commandFor="square-products-display-popover"
              />
              <s-popover id="square-products-display-popover">
                <s-stack direction="block" gap="none" minInlineSize="276px">
                  <s-box padding="small-200">
                    <s-stack direction="block" gap="small-500">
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
                          commandFor="square-products-sort-popover"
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
                        <s-popover id="square-products-sort-popover">
                          <s-stack direction="block" gap="none">
                            <s-box padding="small-400">
                              <s-stack direction="block" gap="small-500">
                                {SORT_FIELDS.map((option) => (
                                  <PopoverOption
                                    key={option.field}
                                    popoverId="square-products-sort-popover"
                                    option={{
                                      value: option.field,
                                      label: option.label,
                                    }}
                                    selected={sortField === option.field}
                                    onChange={(value) =>
                                      applySort(
                                        value as SortField,
                                        sortDirection,
                                      )
                                    }
                                  />
                                ))}
                              </s-stack>
                            </s-box>
                            <s-divider />
                            <s-box padding="small-400">
                              <s-stack direction="block" gap="small-500">
                                <PopoverOption
                                  popoverId="square-products-sort-popover"
                                  option={{
                                    value: "asc",
                                    label: sortDirectionLabels.asc,
                                  }}
                                  selected={sortDirection === "asc"}
                                  onChange={() => applySort(sortField, "asc")}
                                />
                                <PopoverOption
                                  popoverId="square-products-sort-popover"
                                  option={{
                                    value: "desc",
                                    label: sortDirectionLabels.desc,
                                  }}
                                  selected={sortDirection === "desc"}
                                  onChange={() => applySort(sortField, "desc")}
                                />
                              </s-stack>
                            </s-box>
                          </s-stack>
                        </s-popover>
                      </s-grid>

                      {/* Category and Location follow the Sort by row's shape
                        — the Orders popover's arrangement of secondary
                        controls under the sort. */}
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
                          <s-icon type="categories" />
                          <s-text>Category</s-text>
                        </s-stack>
                        <s-clickable
                          commandFor="square-products-category-popover"
                          accessibilityLabel="Filter by category"
                          paddingInline="small-300"
                          paddingBlock="small-400"
                          borderRadius="base"
                        >
                          <s-stack
                            direction="inline"
                            gap="small-500"
                            alignItems="center"
                          >
                            <s-text>{categoryValueLabel}</s-text>
                            <s-icon type="select" />
                          </s-stack>
                        </s-clickable>
                        <s-popover id="square-products-category-popover">
                          <s-box padding="small-400">
                            <s-stack direction="block" gap="small-500">
                              {[
                                { value: "", label: "All" },
                                {
                                  value: UNCATEGORIZED,
                                  label: "Uncategorized",
                                },
                                ...categories.map((category) => ({
                                  value: category.id,
                                  label: category.name,
                                })),
                              ].map((option) => (
                                <PopoverOption
                                  key={option.value}
                                  popoverId="square-products-category-popover"
                                  option={option}
                                  selected={
                                    (params.category ?? "") === option.value
                                  }
                                  onChange={(value) =>
                                    updateParam("category", value)
                                  }
                                />
                              ))}
                            </s-stack>
                          </s-box>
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
                          <s-icon type="location" />
                          <s-text>Location</s-text>
                        </s-stack>
                        <s-clickable
                          commandFor="square-products-location-popover"
                          accessibilityLabel="Filter by location"
                          paddingInline="small-300"
                          paddingBlock="small-400"
                          borderRadius="base"
                        >
                          <s-stack
                            direction="inline"
                            gap="small-500"
                            alignItems="center"
                          >
                            <s-text>{locationValueLabel}</s-text>
                            <s-icon type="select" />
                          </s-stack>
                        </s-clickable>
                        <s-popover id="square-products-location-popover">
                          <s-box padding="small-400">
                            <s-stack direction="block" gap="small-500">
                              {[
                                { value: "", label: "All" },
                                ...locations.map((location) => ({
                                  value: location.id,
                                  label: location.name,
                                })),
                              ].map((option) => (
                                <PopoverOption
                                  key={option.value}
                                  popoverId="square-products-location-popover"
                                  option={option}
                                  selected={
                                    (params.location ?? "") === option.value
                                  }
                                  onChange={(value) =>
                                    updateParam("location", value)
                                  }
                                />
                              ))}
                            </s-stack>
                          </s-box>
                        </s-popover>
                      </s-grid>

                      {/* The Catalog's Hide archived toggle, wired to the same
                        status param saved views already carry: on = only
                        ACTIVE items, off = everything. It replaced the
                        toolbar's status pill (whose "All" doubled the views
                        pill's). */}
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
                          {...(params.status === "ACTIVE"
                            ? { checked: true }
                            : {})}
                          onChange={(event) =>
                            updateParam(
                              "status",
                              event.currentTarget.checked ? "ACTIVE" : "",
                            )
                          }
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
                        {COLUMN_TOGGLES.map(({ key, label }) => (
                          <Fragment key={key}>
                            <s-text
                              color={
                                visibleColumns[key] ? undefined : "subdued"
                              }
                            >
                              {label}
                            </s-text>
                            <s-button
                              variant="tertiary"
                              icon={visibleColumns[key] ? "view" : "hide"}
                              accessibilityLabel={
                                visibleColumns[key]
                                  ? `Hide ${label} column`
                                  : `Show ${label} column`
                              }
                              onClick={() =>
                                updateColumns((current) => ({
                                  ...current,
                                  [key]: !current[key],
                                }))
                              }
                            />
                          </Fragment>
                        ))}
                      </s-grid>
                    </s-stack>
                  </s-box>
                </s-stack>
              </s-popover>
              {/* Unsaved view changes surface the admin's pair, in the
                  admin's order — reset, then Save at the toolbar's far
                  right (verified on /orders). */}
              {viewDirty && (
                <>
                  <s-button
                    icon="exchange"
                    variant="tertiary"
                    accessibilityLabel="Reset view changes"
                    onClick={() =>
                      applyViewConfig(activeViewKey, baselineConfig)
                    }
                  />
                  <s-button
                    variant="secondary"
                    commandFor={SAVE_VIEW_MENU_ID}
                    command="--toggle"
                    disabled={viewsBusy}
                    loading={viewsBusy}
                  >
                    Save
                  </s-button>
                  <s-menu id={SAVE_VIEW_MENU_ID} accessibilityLabel="Save view">
                    {activeView && (
                      <s-button
                        icon="exchange"
                        disabled={viewsBusy}
                        onClick={() =>
                          viewsFetcher.submit(
                            {
                              intent: "view-update",
                              viewId: activeView.id,
                              config: JSON.stringify(currentConfig),
                            },
                            { method: "post" },
                          )
                        }
                      >
                        Update view
                      </s-button>
                    )}
                    <s-button
                      icon="plus-circle"
                      commandFor={SAVE_VIEW_MODAL_ID}
                      command="--show"
                      onClick={() => setViewNameDraft("")}
                    >
                      Save as new view
                    </s-button>
                  </s-menu>
                </>
              )}
            </s-stack>
          </s-grid>
        </s-grid>
      </s-query-container>

      {/* Full-bleed rule at the toolbar's bottom edge: the negative margins
        cancel the surrounding 0.5rem padding so the line sits flush against
        the table header with no white gap. */}
      <div style={{ marginInline: -8, marginBlockEnd: -8 }}>
        <s-divider />
      </div>
    </s-stack>
  );

  // No wrapper element: s-page spaces its direct children, and an extra
  // s-stack around the section makes the footer gap differ from other pages.
  return (
    <>
      {total === 0 ? (
        <s-section padding="none" accessibilityLabel="Square products">
          {hasFilters && (
            /* Mirrors the 0.5rem padding s-table gives its filters slot so
               the bar doesn't shift between the empty and table states; the
               toolbar carries its own full-bleed divider. */
            <s-box padding="small-200">{renderFilters()}</s-box>
          )}
          <s-stack
            direction="block"
            gap="small-200"
            alignItems="center"
            paddingBlock="large-400"
            paddingInline="base"
          >
            <s-heading>No products found</s-heading>
            <s-paragraph color="subdued">
              {hasFilters
                ? "Try changing the filters or search term"
                : "Refresh from Square to load your items"}
            </s-paragraph>
          </s-stack>
        </s-section>
      ) : (
        <s-section padding="none" accessibilityLabel="Square products">
          <style>{SKU_VARIANTS_BUTTON_STYLES}</style>
          <TableRowHoverWash />
          <PolarisPaginatedTable
            id="square-products-table"
            variant={tableVariant}
            hasPreviousPage={pageInfo.hasPreviousPage}
            hasNextPage={pageInfo.hasNextPage}
            onPreviousPage={() => goToCursor(pageInfo.startCursor, "before")}
            onNextPage={() => goToCursor(pageInfo.endCursor, "after")}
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
                    commandFor="square-selection-menu"
                  >
                    {selectedIds.size} selected
                  </s-button>
                  <s-menu
                    id="square-selection-menu"
                    accessibilityLabel="Selection actions"
                  >
                    {!allSelected ? (
                      <s-button onClick={() => toggleAll(true)}>
                        Select all {items.length} on page
                      </s-button>
                    ) : null}
                    <s-button onClick={() => setSelectedIds(new Set())}>
                      Unselect all
                    </s-button>
                  </s-menu>
                  {/* Bulk edit stands beside the count — the classes app's
                      "Mark as" arrangement — and the remaining bulk actions
                      collapse into the trailing ⋯ menu, like the admin's
                      own index tables. */}
                  {canWriteCatalog && (
                    <s-button
                      variant="secondary"
                      onClick={() => {
                        // The URL speaks Square ids (the bulk editor loads by
                        // them); selection holds Prisma row ids.
                        const ids = items
                          .filter((item) => selectedIds.has(item.id))
                          .map((item) => encodeURIComponent(item.squareItemId))
                          .join(",");
                        navigate(`/app/square/bulk-edit?ids=${ids}`);
                      }}
                    >
                      Bulk edit
                    </s-button>
                  )}
                  <s-button
                    variant="secondary"
                    icon="menu-horizontal"
                    accessibilityLabel="More bulk actions"
                    commandFor="square-bulk-actions-menu"
                    disabled={bulkActionsBusy}
                    loading={bulkActionsBusy}
                  />
                  {/* No counts and no "to Shopify": the "N selected" button
                      already says how many, and this page is nothing but
                      Square products. */}
                  <s-menu
                    id="square-bulk-actions-menu"
                    accessibilityLabel="More bulk actions"
                  >
                    {anySelectedNotImported && (
                      <s-button
                        icon="import"
                        commandFor={bulkImportModalId}
                        command="--show"
                      >
                        Import {selectedIds.size === 1 ? "product" : "products"}
                      </s-button>
                    )}
                    {/* Only a single selection names one item to open; the
                        menu-order convention slots the external link between
                        the app's own actions and the destructive pair. */}
                    {selectedIds.size === 1 && selectedBulkImportItems[0] && (
                      <s-button
                        icon="external"
                        href={`https://squareup.com/dashboard/items/library/${encodeURIComponent(selectedBulkImportItems[0].squareItemId)}`}
                        target="_blank"
                        accessibilityLabel="Open this item in Square Dashboard"
                      >
                        Open in Square
                      </s-button>
                    )}
                    {anySelectedActive && (
                      <s-button
                        icon="archive"
                        disabled={!canWriteCatalog || bulkActionsBusy}
                        onClick={() =>
                          bulkActions.start(
                            "archive-item",
                            selectedSquareItemIds,
                          )
                        }
                      >
                        Archive{" "}
                        {selectedIds.size === 1 ? "product" : "products"}
                      </s-button>
                    )}
                    {/* The archive glyph serves both directions — Polaris
                        has no unarchive icon and the label disambiguates. */}
                    {anySelectedArchived && (
                      <s-button
                        icon="archive"
                        disabled={!canWriteCatalog || bulkActionsBusy}
                        onClick={() =>
                          bulkActions.start(
                            "unarchive-item",
                            selectedSquareItemIds,
                          )
                        }
                      >
                        Unarchive{" "}
                        {selectedIds.size === 1 ? "product" : "products"}
                      </s-button>
                    )}
                    <s-button
                      icon="delete"
                      tone="critical"
                      disabled={!canWriteCatalog || bulkActionsBusy}
                      commandFor={bulkDeleteModalId}
                      command="--show"
                    >
                      Delete {selectedIds.size === 1 ? "product" : "products"}
                    </s-button>
                  </s-menu>
                  {bulkActions.run && (
                    <s-text color="subdued">
                      {`${BULK_ACTION_VERBS[bulkActions.run.intent].progress} ${Math.min(bulkActions.completedCount + 1, bulkActions.run.total)} of ${bulkActions.run.total}…`}
                    </s-text>
                  )}
                </s-stack>
              </s-box>
            ) : (
              renderFilters("filters")
            )}

            <s-table-header-row>
              <s-table-header listSlot="primary">
                {/* Same fixed tracks as the row cells, so the select-all
                    checkbox sits over the row checkboxes and "Product"
                    sits flush over the names. */}
                <s-grid
                  gridTemplateColumns="20px 40px minmax(160px, 1fr)"
                  gap="small"
                  alignItems="center"
                >
                  <s-checkbox
                    label="Select all Square items on this page"
                    labelAccessibilityVisibility="exclusive"
                    {...(allSelected ? { checked: true } : {})}
                    {...(someSelected ? { indeterminate: true } : {})}
                    onChange={(event) => toggleAll(event.currentTarget.checked)}
                  />
                  <s-box></s-box>
                  <s-text>Product</s-text>
                </s-grid>
              </s-table-header>
              {/* labeled, not secondary: the phone list pins secondary
                  content beside the product name where long SKUs clip;
                  labeled gives it its own "SKU — value" row. */}
              {visibleColumns.sku && (
                <s-table-header listSlot="labeled">SKU</s-table-header>
              )}
              {/* Same reason as the SKU header: labeled gives the variant
                  count a row of its own in the phone list. numeric
                  right-aligns the header over its right-aligned counts. */}
              {visibleColumns.variants && (
                <s-table-header listSlot="labeled" format="numeric">
                  Variants
                </s-table-header>
              )}
              {visibleColumns.category && (
                <s-table-header listSlot="labeled">Category</s-table-header>
              )}
              {visibleColumns.locations && (
                <s-table-header listSlot="labeled">Locations</s-table-header>
              )}
              {visibleColumns.status && (
                <s-table-header id="square-inventory-header" listSlot="inline">
                  Status
                </s-table-header>
              )}
              {visibleColumns.price && (
                <s-table-header
                  id="square-price-header"
                  listSlot="labeled"
                  format="currency"
                >
                  Price
                </s-table-header>
              )}
              {/* Visible header text: the phone list variant renders a
                  labeled column as a heading-content pair, so the import
                  icon / imported check gets its title instead of sitting
                  unlabeled. "Action" matches the Catalog's column. */}
              {visibleColumns.action && (
                <s-table-header id="square-actions-header" listSlot="labeled">
                  Action
                </s-table-header>
              )}
            </s-table-header-row>
            <s-table-body>
              {items.map((item) => (
                <ItemTableRow
                  key={item.id}
                  item={item}
                  locationNameById={locationNameById}
                  columns={visibleColumns}
                  selected={selectedIds.has(item.id)}
                  onSelectedChange={(selected) => toggleItem(item.id, selected)}
                />
              ))}
            </s-table-body>
          </PolarisPaginatedTable>
          {/* Rendered outside the selection bar so it stays mounted (and
              showing) through onSettled clearing the selection that opened
              it. */}
          <SquareBulkImportModal
            modalId={bulkImportModalId}
            selectedItems={selectedBulkImportItems}
            itemNameById={itemNameById}
            controller={bulkImport}
          />
          <s-modal
            id={bulkDeleteModalId}
            heading={`Delete ${selectedIds.size} item${selectedIds.size === 1 ? "" : "s"}?`}
          >
            <s-paragraph>
              This permanently deletes the selected items and their variations
              from Square. This action cannot be undone.
            </s-paragraph>
            <s-button
              slot="primary-action"
              variant="primary"
              tone="critical"
              commandFor={bulkDeleteModalId}
              command="--hide"
              onClick={() =>
                bulkActions.start("delete-item", selectedSquareItemIds)
              }
            >
              Delete items
            </s-button>
            <s-button
              slot="secondary-actions"
              commandFor={bulkDeleteModalId}
              command="--hide"
            >
              Cancel
            </s-button>
          </s-modal>
        </s-section>
      )}

      {/* View modals live outside the empty/table branch so they work from
          both states. */}
      <s-modal id={SAVE_VIEW_MODAL_ID} heading="Save view as">
        <s-text-field
          label="View name"
          value={viewNameDraft}
          maxLength={VIEW_NAME_MAX}
          onInput={(event) => setViewNameDraft(event.currentTarget.value)}
        />
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={!viewNameDraft.trim() || viewsBusy}
          loading={viewsBusy}
          onClick={() =>
            viewsFetcher.submit(
              {
                intent: "view-create",
                name: viewNameDraft,
                config: JSON.stringify(currentConfig),
              },
              { method: "post" },
            )
          }
        >
          Save
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={SAVE_VIEW_MODAL_ID}
          command="--hide"
        >
          Discard
        </s-button>
      </s-modal>

      <s-modal id={RENAME_VIEW_MODAL_ID} heading="Rename view">
        <s-text-field
          label="View name"
          value={viewNameDraft}
          maxLength={VIEW_NAME_MAX}
          onInput={(event) => setViewNameDraft(event.currentTarget.value)}
        />
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={!viewNameDraft.trim() || viewsBusy || !viewMenuTarget}
          loading={viewsBusy}
          onClick={() =>
            viewMenuTarget &&
            viewsFetcher.submit(
              {
                intent: "view-rename",
                viewId: viewMenuTarget.id,
                name: viewNameDraft,
              },
              { method: "post" },
            )
          }
        >
          Save
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={RENAME_VIEW_MODAL_ID}
          command="--hide"
        >
          Cancel
        </s-button>
      </s-modal>

      <s-modal
        id={DELETE_VIEW_MODAL_ID}
        heading={`Delete ${viewMenuTarget?.name ?? "view"}?`}
      >
        <s-paragraph>
          This deletes the saved view, not any products. This action cannot be
          undone.
        </s-paragraph>
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          disabled={viewsBusy || !viewMenuTarget}
          loading={viewsBusy}
          onClick={() =>
            viewMenuTarget &&
            viewsFetcher.submit(
              { intent: "view-delete", viewId: viewMenuTarget.id },
              { method: "post" },
            )
          }
        >
          Delete view
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor={DELETE_VIEW_MODAL_ID}
          command="--hide"
        >
          Cancel
        </s-button>
      </s-modal>
    </>
  );
}

export default function SquareProducts() {
  const data = useLoaderData<typeof loader>();

  const connectFetcher = useFetcher<typeof homeAction>();
  const connectBusy = connectFetcher.state !== "idle";
  useTopLevelAuthorizationRedirect(connectFetcher.data);

  if (!data.connected) {
    return (
      <s-page heading="Square products" inlineSize="large">
        <s-section>
          <s-box paddingBlock="large-300">
            <s-stack direction="block" alignItems="center" gap="small-200">
              <s-heading>Your Square items will show here</s-heading>
              <s-paragraph color="subdued">
                Connect your Square account to browse your Item Library with
                search, filters, and item details.
              </s-paragraph>
              <s-box paddingBlockStart="small-200">
                <s-button
                  variant="primary"
                  disabled={connectBusy}
                  loading={connectBusy}
                  onClick={() =>
                    connectFetcher.submit(
                      { intent: "connect" },
                      { method: "post", action: "/app?index" },
                    )
                  }
                >
                  Connect Square
                </s-button>
              </s-box>
            </s-stack>
          </s-box>
        </s-section>
        <FooterHelp />
      </s-page>
    );
  }

  return <ConnectedSquareProducts data={data} />;
}

function ConnectedSquareProducts({ data }: { data: PageData }) {
  const refreshFetcher = useFetcher<typeof action>();
  const { isRunning } = useRefreshStatusPolling(data.refreshLog);

  const locationNameById = useMemo(
    () =>
      new Map(data.locations.map((location) => [location.id, location.name])),
    [data.locations],
  );

  const refreshBusy = refreshFetcher.state !== "idle";
  const refreshAlreadyRunning =
    refreshFetcher.data && "refreshAlreadyRunning" in refreshFetcher.data
      ? refreshFetcher.data.refreshAlreadyRunning
      : false;

  const submitRefreshFull = () =>
    refreshFetcher.submit({ intent: "refresh-full" }, { method: "post" });

  const {
    deleted,
    canWriteCatalog,
    itemCountAll,
    categories,
    locations,
    refreshLog,
    params,
    total,
    pageInfo,
    items,
    views,
  } = data;

  return (
    <s-page heading="Square products" inlineSize="large">
      {/* Same header pattern as the item detail page: a More actions menu.
          Its "Open in Square" is the page-level counterpart of the row
          menu's — the whole item library in the Square Dashboard. */}
      <s-button
        slot="secondary-actions"
        variant="secondary"
        commandFor="square-products-more-actions"
      >
        More actions
      </s-button>
      <s-menu
        id="square-products-more-actions"
        accessibilityLabel="More actions"
      >
        <s-button
          icon="external"
          href="https://squareup.com/dashboard/items/library"
          target="_blank"
          accessibilityLabel="Open the item library in Square Dashboard"
        >
          Open in Square
        </s-button>
      </s-menu>

      {deleted && (
        <s-banner tone="info">
          That item no longer exists in Square and was removed.
        </s-banner>
      )}

      {!canWriteCatalog && (
        <s-banner tone="critical" heading="Reconnect Square to manage items">
          Archive and delete need updated Square permissions.
          <s-button slot="secondary-actions" href="/app">
            Go to connection
          </s-button>
        </s-banner>
      )}

      {refreshAlreadyRunning && (
        <s-banner tone="info">A refresh is already running.</s-banner>
      )}

      {/* Refresh status and the manual Refresh button live on Home; this
          page only keeps the empty-state escape hatch below. Polling stays
          so the table fills itself the moment a running refresh finishes. */}
      {itemCountAll === 0 ? (
        <s-section>
          {itemCountAll === 0 && !isRunning ? (
            <EmptyLibraryHero
              refreshLog={refreshLog}
              busy={refreshBusy}
              onRefresh={submitRefreshFull}
            />
          ) : (
            <s-paragraph color="subdued">
              Items will appear here once the refresh finishes.
            </s-paragraph>
          )}
        </s-section>
      ) : (
        <ItemLibrarySection
          items={items}
          total={total}
          params={params}
          pageInfo={pageInfo}
          views={views}
          categories={categories}
          locations={locations}
          locationNameById={locationNameById}
          canWriteCatalog={canWriteCatalog}
        />
      )}

      <FooterHelp />
    </s-page>
  );
}
