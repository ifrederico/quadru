import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useRouteError } from "react-router";
import { SaveBar, useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { clearComparisonContextCache } from "../.server/catalog-compare";
import {
  buildBulkUpdateInput,
  parseBulkItemEdit,
  type BulkItemEdit,
} from "../.server/square/bulk-edit";
import { useSequentialFetcherQueue } from "../hooks/useSequentialFetcherQueue";
import type { CatalogObject } from "../.server/square/catalog";
import {
  SquareCatalogWritePermissionError,
  SquareItemChangedError,
  SquareItemValidationError,
  parseSquareItemUpdateInput,
  updateSquareItem,
} from "../.server/square/catalog-mutations";
import {
  SquareApiError,
  getSquareConnection,
  hasSquareScopes,
  squareApiErrorMessage,
} from "../.server/square/client";
import { SQUARE_CATALOG_WRITE_SCOPES } from "../.server/square/oauth";
import {
  ItemNotFoundError,
  refreshSingleItem,
} from "../.server/square/refresh";
import { PAGE_SIZE } from "../lib/library";
import { priceInputValue } from "../lib/format";
import { RECONNECT_BEFORE_EDITING_ITEMS } from "../lib/constants";
import {
  classifyBulkSaveResult,
  type BulkSaveErrorCode,
  type BulkSaveOutcome,
} from "../lib/bulk-save-result";

function unique(values: Array<string | null | undefined>): string[] {
  return [
    ...new Set(values.filter((value): value is string => Boolean(value))),
  ];
}

// Like the Square Products page, GET reads only the local DB — the Square
// API is touched exclusively by the per-item save action below.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const connection = await getSquareConnection(shop);
  if (!connection) {
    return { connected: false as const };
  }

  const url = new URL(request.url);
  // Selection is page-scoped on the Square Products table, so PAGE_SIZE is
  // the natural ceiling; the slice only defends against a hand-built URL.
  const ids = unique(
    (url.searchParams.get("ids") ?? "").split(",").map((id) => id.trim()),
  ).slice(0, PAGE_SIZE);

  const [items, categoryRows] = await Promise.all([
    prisma.squareItem.findMany({
      where: { shop, squareItemId: { in: ids } },
      include: { variations: { orderBy: { ordinal: "asc" } } },
    }),
    prisma.squareCategory.findMany({
      where: { shop },
      orderBy: { name: "asc" },
    }),
  ]);

  const itemsById = new Map(items.map((item) => [item.squareItemId, item]));
  const rows = ids.flatMap((id) => {
    const item = itemsById.get(id);
    if (!item) return [];
    const itemData = (item.rawJson as unknown as CatalogObject).item_data ?? {};
    const categoryIds = unique([
      ...(itemData.categories ?? []).map((category) => category.id),
      itemData.reporting_category?.id,
    ]);
    return [
      {
        squareItemId: item.squareItemId,
        // BigInt refuses JSON serialization, and the save round-trips it as
        // a string anyway.
        version: item.version?.toString() ?? "",
        name: item.name,
        status: item.status === "ARCHIVED" ? ("ARCHIVED" as const) : ("ACTIVE" as const),
        categoryId: item.categorySquareId ?? "",
        categoryCount: categoryIds.length,
        imageUrl: item.imageUrl,
        variations: item.variations.map((variation) => {
          const currency = variation.currency ?? item.currency ?? "USD";
          return {
            id: variation.squareVariationId,
            name: variation.name ?? "",
            sku: variation.sku ?? "",
            price:
              variation.pricingType === "VARIABLE_PRICING"
                ? ""
                : priceInputValue(variation.priceCents, currency),
            currency,
            unitName: variation.unitName ?? "ea",
          };
        }),
      },
    ];
  });

  // The select must be able to display a category the cache no longer lists
  // (detail-page precedent) — fall back to the id as its label.
  const categories = categoryRows.map((category) => ({
    id: category.squareCategoryId,
    name: category.name,
  }));
  for (const row of rows) {
    if (row.categoryId && !categories.some((c) => c.id === row.categoryId)) {
      categories.push({ id: row.categoryId, name: row.categoryId });
    }
  }

  return {
    connected: true as const,
    canWriteCatalog: hasSquareScopes(
      connection.scopes,
      SQUARE_CATALOG_WRITE_SCOPES,
    ),
    missingCount: ids.length - rows.length,
    categories,
    rows,
  };
};

// The save queue posts one action per item; default revalidation after each
// would refetch the loader and clobber the unsaved edits still sitting in
// every other row.
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionResult) return false;
  return defaultShouldRevalidate;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  if (formData.get("intent") !== "save-item") return { ok: false as const };
  const squareItemId = String(formData.get("squareItemId") ?? "");

  // Every failure returns data instead of throwing: a thrown response would
  // kill the client queue mid-run with the remaining rows unsaved.
  const fail = (error: string, code: BulkSaveErrorCode) => ({
    saved: false as const,
    squareItemId,
    error,
    code,
  });

  try {
    const rawEdit = formData.get("edit");
    if (typeof rawEdit !== "string") {
      throw new SquareItemValidationError("The bulk edit form is invalid.");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawEdit);
    } catch {
      throw new SquareItemValidationError("The bulk edit form is invalid.");
    }
    const edit = parseBulkItemEdit(decoded);

    const item = await prisma.squareItem.findUnique({
      where: { shop_squareItemId: { shop: session.shop, squareItemId: edit.squareItemId } },
      include: { variations: { orderBy: { ordinal: "asc" } } },
    });
    if (!item) throw new ItemNotFoundError(edit.squareItemId);

    // buildBulkUpdateInput merges this edit onto the cached row, so the cache
    // has to BE the version the edit was composed against. One thing can put
    // the client ahead of it: a save whose post-write refreshSingleItem failed
    // still returns Square's live newVersion, and the client promotes the row
    // to it while the cache stays behind. A later save that leaves Category
    // alone would then rebuild categoryIds off that stale base and quietly push
    // the old categories back to Square. Fail closed — the row stays dirty.
    if ((item.version?.toString() ?? "") !== edit.version) {
      throw new SquareItemChangedError();
    }

    const input = parseSquareItemUpdateInput(buildBulkUpdateInput(item, edit));
    const updated = await updateSquareItem(session.shop, edit.squareItemId, input);
    clearComparisonContextCache(session.shop);

    let refreshWarning: string | null = null;
    try {
      await refreshSingleItem(session.shop, edit.squareItemId);
    } catch (error) {
      refreshWarning =
        "Saved to Square, but the local cache could not be refreshed yet.";
      console.error(
        `Saved but failed to refresh Square item ${edit.squareItemId}`,
        error,
      );
    }
    return {
      saved: true as const,
      squareItemId: edit.squareItemId,
      // The row's load-time version is spent the moment the save lands; the
      // client patches this in so a second save doesn't trip the conflict
      // check against its own write.
      newVersion: String(updated.version ?? ""),
      refreshWarning,
    };
  } catch (error) {
    if (error instanceof SquareItemChangedError) {
      // The error's own wording ("Refresh it before saving again") reads as a
      // Square-side chore; in the grid the remedy is to reload this page, which
      // re-reads the cache and re-seeds every row's version.
      return fail(
        "This item changed in Square. Reload this page to get the latest version, then save again.",
        "changed",
      );
    }
    if (error instanceof SquareItemValidationError) {
      return fail(error.message, "validation");
    }
    if (error instanceof SquareCatalogWritePermissionError) {
      return fail(RECONNECT_BEFORE_EDITING_ITEMS, "permission");
    }
    if (error instanceof ItemNotFoundError) {
      return fail("This item no longer exists in the library.", "not-found");
    }
    if (error instanceof SquareApiError) {
      return fail(squareApiErrorMessage(error), "api");
    }
    console.error(`Failed to bulk-save Square item ${squareItemId}`, error);
    return fail("Could not save this item to Square. Try again.", "unknown");
  }
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

type LoaderData = Awaited<ReturnType<typeof loader>>;
type PageData = Extract<LoaderData, { connected: true }>;
type EditorRow = PageData["rows"][number];
type EditorVariation = EditorRow["variations"][number];

// Same inter-item pacing as the bulk import queue: one request at a time so
// a 50-row save doesn't hammer Square.
const SAVE_PACING_MS = 300;

type QueuePhase = "idle" | "running" | "done" | "aborted";

/** Sequential save-item adapter. Deliberately no revalidation on settle — a
 * loader refetch would reset failed rows' unsaved edits. */
function useBulkSaveQueue(
  onResult: (squareItemId: string, outcome: BulkSaveOutcome) => void,
) {
  const fetcher = useFetcher<typeof action>();
  const queue = useSequentialFetcherQueue<
    BulkItemEdit,
    Awaited<ReturnType<typeof action>>
  >({
    idle: fetcher.state === "idle",
    data: fetcher.data,
    paceMs: SAVE_PACING_MS,
    submit: (edit) => {
      fetcher.submit(
        {
          intent: "save-item",
          squareItemId: edit.squareItemId,
          edit: JSON.stringify(edit),
        },
        { method: "post" },
      );
    },
    onResult: (edit, data) => {
      const outcome = classifyBulkSaveResult(data);
      onResult(edit.squareItemId, outcome);
      return !outcome.saved && outcome.code === "permission"
        ? "abort"
        : "continue";
    },
  });

  return {
    phase: queue.phase as QueuePhase,
    total: queue.total,
    completedCount: queue.completedCount,
    currentId: queue.current?.squareItemId ?? null,
    start: queue.start,
  };
}

type RowSaveState = "saved" | { error: string };

// Hand-rolled spreadsheet grid mirroring the admin's own bulk editor —
// dense 32px rows, borderless inputs, cell grid lines — which s-table's
// owned chrome cannot produce. Inline like the item detail page's
// INVENTORY_TABLE_STYLES so the styles ride in the server-rendered HTML.
// Polaris tokens with literal fallbacks.
const BULK_EDITOR_STYLES = `
.bulk-editor-scroll {
  overflow-x: auto;
}
/* border-box throughout, or the paddings escape the widths: a content-box
   input at width:100% pokes its padding past the last cell (the phantom
   scroll gutter), and a th's min-width sits under its padding so every
   column rides ~24px wide. Measured in public-harness isolation. */
.bulk-editor,
.bulk-editor th,
.bulk-editor td,
.bulk-editor input,
.bulk-editor select {
  box-sizing: border-box;
}
.bulk-editor {
  width: 100%;
  border-collapse: separate; /* collapse breaks position:sticky in Safari */
  border-spacing: 0;
  font-size: var(--p-font-size-325, 0.8125rem);
}
.bulk-editor th,
.bulk-editor td {
  height: 32px;
  padding: 0;
  border-block-end: var(--p-border-width-025, 1px) solid var(--p-color-border, rgba(227, 227, 227, 1));
  background: var(--p-color-bg-surface, rgba(255, 255, 255, 1));
}
/* Vertical grid lines between columns, none on the outer edge (the section
   card already draws it). */
.bulk-editor th:not(:last-child),
.bulk-editor td:not(:last-child) {
  border-inline-end: var(--p-border-width-025, 1px) solid var(--p-color-border, rgba(227, 227, 227, 1));
}
/* The card's own bottom edge terminates the table — a final row border
   would double it and leave a white sliver above the rounded corners. */
.bulk-editor tbody tr:last-child td {
  border-block-end: 0;
}
.bulk-editor th {
  position: sticky;
  top: 0;
  z-index: 3;
  text-align: start;
  font-size: var(--p-font-size-300, 0.75rem);
  font-weight: var(--p-font-weight-medium, 550);
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
  padding-inline: var(--p-space-300, 0.75rem);
}
.bulk-editor th .th-flex {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--p-space-200, 0.5rem);
}
.bulk-editor th .th-currency {
  color: var(--p-color-text-disabled, rgba(181, 181, 181, 1));
  font-weight: var(--p-font-weight-regular, 450);
}
/* The product column stays put while the rest scrolls, like the admin's. */
.bulk-editor th:first-child,
.bulk-editor td:first-child {
  position: sticky;
  left: 0;
  z-index: 2;
  min-width: 300px;
}
.bulk-editor th:first-child {
  z-index: 4;
}
/* Focus ring on the cell, not the input — the admin bulk editor's cells
   look flat until focused. */
.bulk-editor td:focus-within {
  outline: var(--p-border-width-050, 2px) solid var(--p-color-border-focus, rgba(0, 91, 211, 1));
  outline-offset: -2px;
}
.bulk-editor td.cell-invalid {
  outline: var(--p-border-width-050, 2px) solid var(--p-color-border-critical, rgba(229, 28, 0, 1));
  outline-offset: -2px;
}
.bulk-editor .cell-input {
  width: 100%;
  height: 100%;
  border: 0;
  background: transparent;
  font: inherit;
  color: var(--p-color-text, rgba(48, 48, 48, 1));
  padding-inline: var(--p-space-300, 0.75rem);
  outline: none;
}
.bulk-editor .cell-input:disabled {
  color: var(--p-color-text-disabled, rgba(181, 181, 181, 1));
}
/* Title cell: 24px thumbnail inside the field area, input, then the save
   indicator and the collapse chevron. */
.bulk-editor .title-cell {
  display: flex;
  align-items: center;
  gap: var(--p-space-200, 0.5rem);
  height: 100%;
  padding-inline: var(--p-space-200, 0.5rem);
}
.bulk-editor .title-cell .cell-input {
  flex: 1;
  padding-inline: 0;
  min-width: 120px;
}
.bulk-editor .cell-thumb {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: var(--p-border-radius-150, 0.375rem);
  border: var(--p-border-width-025, 1px) solid var(--p-color-border, rgba(227, 227, 227, 1));
  object-fit: cover;
  display: grid;
  place-items: center;
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
  overflow: hidden;
}
.bulk-editor .row-chevron {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--p-border-radius-200, 0.5rem);
  background: transparent;
  cursor: pointer;
  padding: 0;
}
.bulk-editor .row-chevron:hover {
  background: var(--p-color-bg-surface-hover, rgba(247, 247, 247, 1));
}
/* Badge-or-text pickers (Status, Category): the visible layer plus a
   transparent native select stretched over it, so the closed state matches
   the admin's badge-with-caret cells while keyboard/screen-reader users get
   a real select. */
.bulk-editor .cell-select {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--p-space-100, 0.25rem);
  height: 100%;
  padding-inline: var(--p-space-300, 0.75rem);
}
.bulk-editor .cell-select select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
}
.bulk-editor .cell-select select:disabled {
  cursor: default;
}
.bulk-editor .cell-select .select-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 160px;
}
/* Price cells: right-aligned tabular numbers, like the admin's. */
.bulk-editor .price-cell {
  display: flex;
  align-items: center;
  height: 100%;
}
.bulk-editor .price-cell .cell-input {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.bulk-editor .price-cell .price-unit {
  flex: none;
  padding-inline-end: var(--p-space-300, 0.75rem);
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  font-size: var(--p-font-size-300, 0.75rem);
  white-space: nowrap;
}
/* Cells that don't apply to a row show the admin's small grey dash. */
.bulk-editor .void-cell {
  display: flex;
  align-items: center;
  height: 100%;
  padding-inline: var(--p-space-300, 0.75rem);
}
.bulk-editor .void-cell.numeric {
  justify-content: flex-end;
}
.bulk-editor .void-pill {
  display: inline-block;
  width: 28px;
  height: 6px;
  border-radius: 3px;
  background: var(--p-color-bg-fill-tertiary, rgba(227, 227, 227, 1));
}
/* Variation sub-rows: grey, indented name cell; the rest stays white. */
.bulk-editor .variant-name-cell {
  height: 100%;
  display: flex;
  align-items: center;
  padding-inline-start: var(--p-space-1600, 4rem);
  padding-inline-end: var(--p-space-300, 0.75rem);
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  overflow: hidden;
}
.bulk-editor tr.variant-row td:first-child {
  background: var(--p-color-bg-surface-hover, rgba(250, 250, 250, 1));
}
.bulk-editor .variant-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bulk-editor .title-indicator {
  flex: none;
  display: inline-flex;
  align-items: center;
}
`;

function toBulkItemEdit(row: EditorRow, baseline: EditorRow): BulkItemEdit {
  return {
    squareItemId: row.squareItemId,
    version: row.version,
    name: row.name,
    status: row.status,
    // Only a touched select travels: an absent key tells the server to
    // round-trip the item's full category list (including multi-category
    // setups this single select cannot represent).
    ...(row.categoryId !== baseline.categoryId
      ? { categoryId: row.categoryId }
      : {}),
    variations: row.variations.map((variation) => ({
      id: variation.id,
      sku: variation.sku,
      price: variation.price,
    })),
  };
}

/** The title cell's trailing indicator: what happened (or is happening) to
 *  this row's save. */
function RowSaveIndicator({
  row,
  state,
  saving,
}: {
  row: EditorRow;
  state: RowSaveState | undefined;
  saving: boolean;
}) {
  if (saving) return <s-spinner size="base" accessibilityLabel="Saving" />;
  // No "Saved" indicator: the end-of-run toast already says it, and a badge
  // per row reads as clutter (user-rejected).
  if (state && typeof state === "object") {
    const tooltipId = `bulk-save-error-${row.squareItemId}`;
    return (
      <>
        <s-icon type="alert-circle" tone="critical" interestFor={tooltipId} />
        <s-tooltip id={tooltipId}>{state.error}</s-tooltip>
      </>
    );
  }
  return null;
}

function RowThumb({ row }: { row: EditorRow }) {
  if (row.imageUrl) {
    return (
      <img className="cell-thumb" src={row.imageUrl} alt="" loading="lazy" />
    );
  }
  return (
    <span className="cell-thumb" aria-hidden="true">
      <s-icon type="image" size="small" />
    </span>
  );
}

function VoidCell({ numeric }: { numeric?: boolean }) {
  return (
    <td>
      <div className={numeric ? "void-cell numeric" : "void-cell"}>
        <span className="void-pill" />
      </div>
    </td>
  );
}

function PriceTd({
  variation,
  label,
  disabled,
  onChange,
}: {
  variation: EditorVariation;
  label: string;
  disabled: boolean;
  onChange: (price: string) => void;
}) {
  return (
    <td style={{ minWidth: 120 }}>
      <div className="price-cell">
        <input
          className="cell-input"
          inputMode="decimal"
          maxLength={24}
          // size=1 keeps the input's intrinsic width out of the column
          // minimums — without it every column rides ~180px wide.
          size={1}
          placeholder="Variable"
          value={variation.price}
          aria-label={label}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        {variation.unitName && variation.unitName !== "ea" && (
          <span className="price-unit">/ {variation.unitName}</span>
        )}
      </div>
    </td>
  );
}

function SkuTd({
  value,
  label,
  disabled,
  onChange,
}: {
  value: string;
  label: string;
  disabled: boolean;
  onChange: (sku: string) => void;
}) {
  return (
    <td style={{ minWidth: 140 }}>
      <input
        className="cell-input"
        size={1}
        value={value}
        aria-label={label}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </td>
  );
}

export default function SquareBulkEdit() {
  const data = useLoaderData<typeof loader>();

  if (!data.connected) {
    return (
      <s-page heading="Bulk edit" inlineSize="large">
        <s-link slot="breadcrumb-actions" href="/app/square">
          Square Products
        </s-link>
        <s-section>
          <s-paragraph color="subdued">
            Connect your Square account to edit items.
          </s-paragraph>
        </s-section>
      </s-page>
    );
  }

  return <BulkEditor data={data} />;
}

interface ColumnVisibility {
  status: boolean;
  category: boolean;
  price: boolean;
  sku: boolean;
}

function BulkEditor({ data }: { data: PageData }) {
  const shopify = useAppBridge();

  const [rows, setRows] = useState<EditorRow[]>(data.rows);
  const [baselineById, setBaselineById] = useState<Map<string, EditorRow>>(
    () => new Map(data.rows.map((row) => [row.squareItemId, row])),
  );
  const [saveStatuses, setSaveStatuses] = useState<Map<string, RowSaveState>>(
    new Map(),
  );
  const [refreshWarningCount, setRefreshWarningCount] = useState(0);
  // Expanded by default, like the admin's bulk editor; the chevron tracks
  // collapses instead.
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  // Display preference, matching the admin bulk editor's Columns popover.
  const [columns, setColumns] = useState<ColumnVisibility>({
    status: true,
    category: true,
    price: true,
    sku: true,
  });

  // Loader data only changes on navigation (shouldRevalidate blocks the
  // per-save refetches), so this resync never races a run.
  useEffect(() => {
    setRows(data.rows);
    setBaselineById(new Map(data.rows.map((row) => [row.squareItemId, row])));
    setSaveStatuses(new Map());
    setRefreshWarningCount(0);
  }, [data.rows]);

  const handleResult = (squareItemId: string, outcome: BulkSaveOutcome) => {
    if (outcome.saved) {
      const row = rows.find((entry) => entry.squareItemId === squareItemId);
      if (row) {
        const savedRow = { ...row, version: outcome.newVersion };
        setRows((current) =>
          current.map((entry) =>
            entry.squareItemId === squareItemId ? savedRow : entry,
          ),
        );
        // The saved row's baseline becomes what was just written, so it
        // stops counting as dirty; failed rows keep theirs and stay dirty.
        setBaselineById((current) =>
          new Map(current).set(squareItemId, savedRow),
        );
      }
      if (outcome.refreshWarning) setRefreshWarningCount((count) => count + 1);
      setSaveStatuses((current) =>
        new Map(current).set(squareItemId, "saved"),
      );
      return;
    }
    setSaveStatuses((current) =>
      new Map(current).set(squareItemId, { error: outcome.error }),
    );
  };

  const queue = useBulkSaveQueue(handleResult);
  const running = queue.phase === "running";

  const isRowDirty = (row: EditorRow) =>
    JSON.stringify(row) !==
    JSON.stringify(baselineById.get(row.squareItemId));
  const dirtyRows = rows.filter(isRowDirty);
  const anyDirty = dirtyRows.length > 0;
  const hasEmptyTitle = dirtyRows.some((row) => !row.name.trim());

  const failedCount = [...saveStatuses.values()].filter(
    (state) => typeof state === "object",
  ).length;

  // Toast once per run, the moment it reaches a terminal phase.
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (running) {
      wasRunningRef.current = true;
      return;
    }
    if (!wasRunningRef.current) return;
    wasRunningRef.current = false;
    const saved = [...saveStatuses.values()].filter(
      (state) => state === "saved",
    ).length;
    const failed = [...saveStatuses.values()].filter(
      (state) => typeof state === "object",
    ).length;
    shopify.toast.show(
      failed === 0
        ? saved === 1
          ? "1 item saved to Square"
          : `${saved} items saved to Square`
        : `${saved} saved · ${failed} failed`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  const save = () => {
    const edits = dirtyRows.map((row) =>
      toBulkItemEdit(row, baselineById.get(row.squareItemId)!),
    );
    setSaveStatuses(new Map());
    setRefreshWarningCount(0);
    queue.start(edits);
  };

  const discard = () => {
    setRows((current) =>
      current.map((row) => baselineById.get(row.squareItemId) ?? row),
    );
    setSaveStatuses(new Map());
  };

  const updateRow = (squareItemId: string, patch: Partial<EditorRow>) =>
    setRows((current) =>
      current.map((row) =>
        row.squareItemId === squareItemId ? { ...row, ...patch } : row,
      ),
    );
  const updateVariation = (
    squareItemId: string,
    variationId: string,
    patch: Partial<EditorVariation>,
  ) =>
    setRows((current) =>
      current.map((row) =>
        row.squareItemId === squareItemId
          ? {
              ...row,
              variations: row.variations.map((variation) =>
                variation.id === variationId
                  ? { ...variation, ...patch }
                  : variation,
              ),
            }
          : row,
      ),
    );

  const toggleCollapsed = (squareItemId: string) =>
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(squareItemId)) next.delete(squareItemId);
      else next.add(squareItemId);
      return next;
    });

  const fieldsDisabled = running || !data.canWriteCatalog;

  // The admin shows the store currency beside the price header; only claim
  // one when every variation agrees.
  const currencies = unique(
    rows.flatMap((row) => row.variations.map((variation) => variation.currency)),
  );
  const headerCurrency = currencies.length === 1 ? currencies[0] : null;

  const setColumn = (key: keyof ColumnVisibility) => (visible: boolean) =>
    setColumns((current) => ({ ...current, [key]: visible }));

  return (
    <s-page
      heading={`Editing ${rows.length} product${rows.length === 1 ? "" : "s"}`}
      inlineSize="large"
    >
      <s-link slot="breadcrumb-actions" href="/app/square">
        Square Products
      </s-link>
      <SaveBar open={anyDirty || running} discardConfirmation>
        <button
          variant="primary"
          disabled={running || hasEmptyTitle || !data.canWriteCatalog}
          loading={running}
          onClick={save}
        >
          Save
        </button>
        <button disabled={running} onClick={discard}>
          Discard
        </button>
      </SaveBar>

      {!data.canWriteCatalog && (
        <s-banner tone="critical" heading="Reconnect Square to edit items">
          This connection does not have catalog write access.
          <s-button slot="secondary-actions" href="/app">
            Go to connection
          </s-button>
        </s-banner>
      )}

      {data.missingCount > 0 && (
        <s-banner tone="info">
          {data.missingCount === 1
            ? "1 selected item is no longer in the library."
            : `${data.missingCount} selected items are no longer in the library.`}
        </s-banner>
      )}

      {queue.phase === "aborted" && (
        <s-banner tone="critical" heading="Reconnect Square to edit items">
          Saving stopped because this connection lost catalog write access.
          <s-button slot="secondary-actions" href="/app">
            Go to connection
          </s-button>
        </s-banner>
      )}

      {!running && failedCount > 0 && (
        <s-banner tone="critical">
          {failedCount === 1
            ? "1 item could not be saved. Check the marked row and save again."
            : `${failedCount} items could not be saved. Check the marked rows and save again.`}
        </s-banner>
      )}

      {refreshWarningCount > 0 && (
        <s-banner tone="warning">
          Saved to Square, but some items could not be refreshed locally yet.
        </s-banner>
      )}

      {rows.length === 0 ? (
        <s-section>
          <s-stack direction="block" gap="small-200" alignItems="center">
            <s-heading>No items to edit</s-heading>
            <s-paragraph color="subdued">
              Select items on the Square Products page first.
            </s-paragraph>
          </s-stack>
        </s-section>
      ) : (
        <>
          {/* Outside the table card, right-aligned, with its own base gap
              down to the table (s-page's child spacing alone reads too
              tight). Popovers opened from the lifted secondary-actions slot
              don't position properly, so the picker anchors here instead. */}
          <s-box paddingBlockEnd="base">
            <s-grid
              gridTemplateColumns="max-content 1fr max-content"
              alignItems="center"
            >
              {/* The native bulk editor's top-left Back; the SaveBar's
                  discard confirmation still guards unsaved changes. */}
              <s-button variant="tertiary" icon="exit" href="/app/square">
                Back
              </s-button>
              <s-box></s-box>
              <s-button
                variant="tertiary"
                icon="layout-columns-3"
                commandFor="bulk-edit-columns-popover"
              >
                Columns
              </s-button>
            </s-grid>
          </s-box>
          <s-popover id="bulk-edit-columns-popover">
            <s-box padding="small-200" minInlineSize="200px">
              <s-stack direction="block" gap="small-400">
                <s-checkbox label="Product title" checked disabled />
                <s-checkbox
                  label="Status"
                  {...(columns.status ? { checked: true } : {})}
                  onChange={(event) =>
                    setColumn("status")(event.currentTarget.checked)
                  }
                />
                <s-checkbox
                  label="Category"
                  {...(columns.category ? { checked: true } : {})}
                  onChange={(event) =>
                    setColumn("category")(event.currentTarget.checked)
                  }
                />
                <s-checkbox
                  label="Price"
                  {...(columns.price ? { checked: true } : {})}
                  onChange={(event) =>
                    setColumn("price")(event.currentTarget.checked)
                  }
                />
                <s-checkbox
                  label="SKU"
                  {...(columns.sku ? { checked: true } : {})}
                  onChange={(event) =>
                    setColumn("sku")(event.currentTarget.checked)
                  }
                />
              </s-stack>
            </s-box>
          </s-popover>
          <s-section
            padding="none"
            accessibilityLabel="Bulk edit Square products"
          >
          <style>{BULK_EDITOR_STYLES}</style>
          <div className="bulk-editor-scroll">
            <table
              className="bulk-editor"
              aria-label={`Editing ${rows.length} products`}
            >
              <thead>
                <tr>
                  <th>Product title</th>
                  {columns.status && <th style={{ minWidth: 120 }}>Status</th>}
                  {columns.category && (
                    <th style={{ minWidth: 180 }}>Category</th>
                  )}
                  {columns.price && (
                    <th style={{ minWidth: 120 }}>
                      <div className="th-flex">
                        <span>Price</span>
                        {headerCurrency && (
                          <span className="th-currency">{headerCurrency}</span>
                        )}
                      </div>
                    </th>
                  )}
                  {columns.sku && <th style={{ minWidth: 140 }}>SKU</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <BulkEditRow
                    key={row.squareItemId}
                    row={row}
                    categories={data.categories}
                    columns={columns}
                    disabled={fieldsDisabled}
                    saveState={saveStatuses.get(row.squareItemId)}
                    saving={running && queue.currentId === row.squareItemId}
                    expanded={!collapsedIds.has(row.squareItemId)}
                    onToggleExpanded={() => toggleCollapsed(row.squareItemId)}
                    onRowChange={(patch) => updateRow(row.squareItemId, patch)}
                    onVariationChange={(variationId, patch) =>
                      updateVariation(row.squareItemId, variationId, patch)
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>
          </s-section>
        </>
      )}
    </s-page>
  );
}

function BulkEditRow({
  row,
  categories,
  columns,
  disabled,
  saveState,
  saving,
  expanded,
  onToggleExpanded,
  onRowChange,
  onVariationChange,
}: {
  row: EditorRow;
  categories: PageData["categories"];
  columns: ColumnVisibility;
  disabled: boolean;
  saveState: RowSaveState | undefined;
  saving: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  onRowChange: (patch: Partial<EditorRow>) => void;
  onVariationChange: (
    variationId: string,
    patch: Partial<EditorVariation>,
  ) => void;
}) {
  const multiVariation = row.variations.length > 1;
  const singleVariation = multiVariation ? null : (row.variations[0] ?? null);
  const categoryLabel =
    categories.find((category) => category.id === row.categoryId)?.name ??
    "Uncategorized";

  const itemRow = (
    <tr>
      <td className={row.name.trim() ? undefined : "cell-invalid"}>
        <div className="title-cell">
          <RowThumb row={row} />
          <input
            className="cell-input"
            size={1}
            value={row.name}
            aria-label="Product title"
            disabled={disabled}
            onChange={(event) =>
              onRowChange({ name: event.currentTarget.value })
            }
          />
          <span className="title-indicator">
            <RowSaveIndicator row={row} state={saveState} saving={saving} />
          </span>
          {multiVariation && (
            <button
              type="button"
              className="row-chevron"
              aria-expanded={expanded}
              aria-label={`${expanded ? "Hide" : "Show"} the ${row.variations.length} variations of ${row.name}`}
              onClick={onToggleExpanded}
            >
              <s-icon
                type={expanded ? "chevron-up" : "chevron-down"}
                size="small"
              />
            </button>
          )}
        </div>
      </td>
      {columns.status && (
        <td>
          <div className="cell-select">
            <s-badge tone={row.status === "ACTIVE" ? "success" : "neutral"}>
              {row.status === "ACTIVE" ? "Active" : "Archived"}
            </s-badge>
            <s-icon type="select" size="small" />
            <select
              value={row.status}
              aria-label={`Status for ${row.name || "item"}`}
              disabled={disabled}
              onChange={(event) =>
                onRowChange({
                  status:
                    event.currentTarget.value === "ARCHIVED"
                      ? "ARCHIVED"
                      : "ACTIVE",
                })
              }
            >
              <option value="ACTIVE">Active</option>
              <option value="ARCHIVED">Archived</option>
            </select>
          </div>
        </td>
      )}
      {columns.category && (
        <td>
          <div className="cell-select">
            <span className="select-label">
              {categoryLabel}
              {row.categoryCount > 1 && (
                <s-text color="subdued">{` +${row.categoryCount - 1}`}</s-text>
              )}
            </span>
            <s-icon type="select" size="small" />
            <select
              value={row.categoryId}
              aria-label={`Category for ${row.name || "item"}`}
              disabled={disabled}
              onChange={(event) =>
                onRowChange({ categoryId: event.currentTarget.value })
              }
            >
              <option value="">Uncategorized</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </div>
        </td>
      )}
      {columns.price &&
        (singleVariation ? (
          <PriceTd
            variation={singleVariation}
            label={`Price for ${row.name || "item"}`}
            disabled={disabled}
            onChange={(price) => onVariationChange(singleVariation.id, { price })}
          />
        ) : (
          <VoidCell numeric />
        ))}
      {columns.sku &&
        (singleVariation ? (
          <SkuTd
            value={singleVariation.sku}
            label={`SKU for ${row.name || "item"}`}
            disabled={disabled}
            onChange={(sku) => onVariationChange(singleVariation.id, { sku })}
          />
        ) : (
          <VoidCell />
        ))}
    </tr>
  );

  if (!multiVariation || !expanded) return itemRow;

  return (
    <>
      {itemRow}
      {row.variations.map((variation) => {
        const label = variation.name || "Default";
        return (
          <tr key={variation.id} className="variant-row">
            <td>
              <div className="variant-name-cell">
                <span className="variant-name">{label}</span>
              </div>
            </td>
            {columns.status && <VoidCell />}
            {columns.category && <VoidCell />}
            {columns.price && (
              <PriceTd
                variation={variation}
                label={`Price for ${label}`}
                disabled={disabled}
                onChange={(price) => onVariationChange(variation.id, { price })}
              />
            )}
            {columns.sku && (
              <SkuTd
                value={variation.sku}
                label={`SKU for ${label}`}
                disabled={disabled}
                onChange={(sku) => onVariationChange(variation.id, { sku })}
              />
            )}
          </tr>
        );
      })}
    </>
  );
}
