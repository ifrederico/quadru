// Catalog (Compare) page sort vocabulary, shared by the client toolbar and
// the server-side param parser. Unlike the library page's combined
// "field-direction" sort values, this page keeps field and direction as
// separate URL params, so the default direction has to be derived per field.

export const CATALOG_SORT_FIELDS = [
  "name",
  "sku",
  "stock",
  "price",
  "added",
  "updated",
] as const;
export type CatalogSortField = (typeof CATALOG_SORT_FIELDS)[number];
export type CatalogSortDir = "asc" | "desc";

// Most recently changed first (on either platform): the usual reason to open
// the table is "I just edited something — did it sync?", and that row should
// be at the top.
export const DEFAULT_CATALOG_SORT: CatalogSortField = "updated";

/** Each field's natural direction — what an unset `dir` param means, and what
 *  picking the field in the toolbar starts from: dates read newest first,
 *  everything else ascending. */
export function naturalCatalogSortDir(sort: CatalogSortField): CatalogSortDir {
  return sort === "added" || sort === "updated" ? "desc" : "asc";
}

/** The minimum across a product's variant SKUs, under localeCompare — the
 *  SAME ordering compareCatalogSku sorts rows with, so the SKU a cell shows
 *  is always the value its position was decided by. (Code-unit `<` would
 *  disagree with localeCompare on punctuation: "A_1" < "AA" under ICU but
 *  not under code units.) Nulls are variants with no SKU and are ignored;
 *  the result is null only when no variant has one. */
export function minSku(skus: Array<string | null>): string | null {
  let min: string | null = null;
  for (const sku of skus) {
    if (sku === null) continue;
    if (min === null || sku.localeCompare(min) < 0) min = sku;
  }
  return min;
}

/** Compares two products by their minimum SKU. Mirrors the null handling the
 *  numeric fields use: a product with no SKU at all sorts last, regardless
 *  of direction, instead of clustering at the top of a descending sort. */
export function compareCatalogSku(
  a: string | null,
  b: string | null,
  dir: CatalogSortDir,
): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a.localeCompare(b) * (dir === "desc" ? -1 : 1);
}
