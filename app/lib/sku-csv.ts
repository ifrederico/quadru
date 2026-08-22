import type { SkuRow, SkuRowStatus } from "../.server/sku-rows";
import type { CompareView } from "../.server/shopify-products";

// Row-field helpers the SKUs table shares with its CSV export.
// Client-safe: runs in the browser on the already-loaded rows.

function rowSku(row: SkuRow): string {
  return row.sku ?? "";
}

export function rowName(row: SkuRow): string {
  return row.shopify?.productTitle ?? row.square?.itemName ?? "";
}

/** The variant's own name, collapsing the channels' default placeholders
 *  ("Default Title" in Shopify, "Regular" in Square) to nothing. */
export function rowVariant(row: SkuRow): string {
  if (row.shopify) {
    const title = row.shopify.variantTitle;
    return title && title !== "Default Title" ? title : "";
  }
  if (row.square) {
    const name = row.square.variationName;
    return name && name !== "Regular" ? name : "";
  }
  return "";
}

export function rowChannel(row: SkuRow): string {
  if (row.shopify && row.square) return "Both";
  return row.shopify ? "Shopify" : "Square";
}

// Same words the Catalog page uses on screen: rows are matched, never
// "synced" — sync is reserved for the inventory engine's writes.
const SKU_STATUS_LABELS: Record<SkuRowStatus, string> = {
  matched: "Matched",
  price_differs: "Price differs",
  shopify_only: "Shopify only",
  square_only: "Square only",
  duplicate: "Duplicate",
  missing_sku: "No SKU",
};

function centsToDecimal(cents: number | null): string {
  return cents === null ? "" : (cents / 100).toFixed(2);
}

// Spreadsheet programs can ignore leading whitespace/control characters before
// interpreting =, +, -, or @ as a formula. Prefix only merchant-controlled
// text fields with an apostrophe; numeric price and inventory cells remain
// numbers so sorting and calculations continue to work.
function firstSpreadsheetSignificantCharacter(value: string): string {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl =
      codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
    if (!isControl && character.trim() !== "") return character;
  }
  return "";
}

function spreadsheetText(value: string): string {
  const first = firstSpreadsheetSignificantCharacter(value);
  return first !== "" && "=+-@".includes(first) ? `'${value}` : value;
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

// Rows are written in SKU order regardless of the on-screen sort: numeric
// SKU schemes cluster a family's sizes and its cross-channel twins, which
// is the point of the sheet.
export function buildSkuCsv(
  rows: SkuRow[],
  { bom = true }: { bom?: boolean } = {},
): string {
  const sorted = [...rows].sort(
    (a, b) =>
      rowSku(a).localeCompare(rowSku(b)) ||
      rowName(a).localeCompare(rowName(b)) ||
      a.key.localeCompare(b.key),
  );
  const lines = [
    [
      "SKU",
      "Product",
      "Variant",
      "Channel",
      "Status",
      "Shopify price",
      "Square price",
      "Shopify inventory",
      "Square inventory",
    ],
    ...sorted.map((row) => [
      spreadsheetText(rowSku(row)),
      spreadsheetText(rowName(row)),
      spreadsheetText(rowVariant(row)),
      rowChannel(row),
      SKU_STATUS_LABELS[row.status],
      centsToDecimal(row.shopify?.priceCents ?? null),
      row.square?.pricingType === "VARIABLE_PRICING"
        ? "Variable"
        : centsToDecimal(row.square?.priceCents ?? null),
      row.shopify?.inventoryQuantity?.toString() ?? "",
      row.square?.inventoryTotal?.toString() ?? "",
    ]),
  ];
  const body = lines.map((line) => line.map(csvField).join(",")).join("\r\n");
  // BOM so Excel decodes non-ASCII names as UTF-8; CRLF per RFC 4180.
  // The plain variant skips the BOM for byte-clean UTF-8.
  return bom ? `\uFEFF${body}\r\n` : `${body}\r\n`;
}

export type SkuCsvExportScope = "all" | "view" | "search" | "selected";

/** Variant-grain projection of the Catalog page's product-level tabs, for
 *  the CSV export. Review maps to the SKU-health problems that break
 *  matching, since a variant row carries no product-level conflict state. */
const VIEW_FILTERS: Record<CompareView, (row: SkuRow) => boolean> = {
  all: () => true,
  matched: (row) => row.shopify !== null && row.square !== null,
  differences: (row) =>
    row.status === "duplicate" ||
    row.status === "missing_sku" ||
    row.status === "price_differs",
  only_shopify: (row) => row.shopify !== null && row.square === null,
  only_square: (row) => row.square !== null && row.shopify === null,
};

/** The fields a merchant's search on the page matches against, so
 *  "matching your search" exports exactly what they were looking at. */
function matchesQuery(row: SkuRow, q: string): boolean {
  return [
    rowName(row),
    rowVariant(row),
    rowSku(row),
    row.square?.itemName ?? "",
  ].some((value) => value.toLowerCase().includes(q));
}

/** An empty query downgrades "search" to the plain view filter, mirroring
 *  the modal's own fallback when the search box is cleared. */
export function filterSkuRowsForExport(
  rows: SkuRow[],
  scope: SkuCsvExportScope,
  view: CompareView,
  query: string,
  selectedIds: string[] = [],
): SkuRow[] {
  if (scope === "all") return rows;
  if (scope === "selected") {
    // Catalog selections carry Shopify product gids and, on Square-only
    // rows, Square item Prisma row ids. The gid tail is the legacy product
    // id; a row id has no slashes so it passes through unchanged, and the
    // two id spaces cannot collide (numeric vs cuid). An empty selection
    // exports nothing — silently widening to everything would be worse.
    const selected = new Set(
      selectedIds.map((id) => id.split("/").pop() ?? id),
    );
    return rows.filter(
      (row) =>
        (row.shopify !== null && selected.has(row.shopify.legacyProductId)) ||
        (row.square !== null && selected.has(row.square.itemRowId)),
    );
  }
  const inView = rows.filter(VIEW_FILTERS[view]);
  const q = query.trim().toLowerCase();
  if (scope === "search" && q) {
    return inView.filter((row) => matchesQuery(row, q));
  }
  return inView;
}
