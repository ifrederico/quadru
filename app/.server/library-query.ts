import type { Prisma } from "@prisma/client";

import {
  DEFAULT_LIBRARY_SORT,
  LIBRARY_SORTS,
  PAGE_SIZE,
  UNCATEGORIZED,
  type CursorDirection,
  type CursorRequest,
  type CursorValue,
  type LibraryCursor,
  type LibraryFilterParams,
  type LibraryParams,
  type LibrarySort,
} from "../lib/library";

export {
  PAGE_SIZE,
  type CursorDirection,
  type CursorRequest,
  type LibraryCursor,
  type LibraryFilterParams,
  type LibraryParams,
  type LibrarySort,
};

// Server-side query builder for the Item Library (app/routes/app.square.tsx).
// Kept in its own module, separate from the route, so the
// URL-params -> Prisma where-clause mapping is unit-testable without a full
// loader/route harness.

function trimmedOrNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseLibraryParams(
  searchParams: URLSearchParams,
): LibraryParams {
  const sortParam = searchParams.get("sort");
  const sort = (LIBRARY_SORTS as readonly string[]).includes(sortParam ?? "")
    ? (sortParam as LibrarySort)
    : DEFAULT_LIBRARY_SORT;

  return {
    q: trimmedOrNull(searchParams.get("q")),
    category: trimmedOrNull(searchParams.get("category")),
    location: trimmedOrNull(searchParams.get("location")),
    status: trimmedOrNull(searchParams.get("status")),
    type: trimmedOrNull(searchParams.get("type")),
    sort,
  };
}

// The physical column each sort orders by, its natural direction, and whether
// that column is nullable. `name` and `createdAt` are NOT NULL; the others
// are nullable and order NULLS LAST in both directions (see buildItemOrderBy).
// This single descriptor drives the order-by, the cursor encoding, and the
// keyset predicate so they can never drift apart.
type SortColumn =
  | "name"
  | "skuMin"
  | "priceMinCents"
  | "createdAt"
  | "sourceUpdatedAt"
  | "categoryName"
  | "locationsLabel";

interface SortSpec {
  column: SortColumn;
  direction: "asc" | "desc";
  nullable: boolean;
}

function sortSpec(sort: LibrarySort): SortSpec {
  switch (sort) {
    case "name-desc":
      return { column: "name", direction: "desc", nullable: false };
    // The lowest normalized SKU across the item's variations (see skuMin in
    // schema.prisma). Nullable: an item with no SKU on any variation sorts
    // last, like category and location.
    case "sku-asc":
      return { column: "skuMin", direction: "asc", nullable: true };
    case "sku-desc":
      return { column: "skuMin", direction: "desc", nullable: true };
    case "price-asc":
      return { column: "priceMinCents", direction: "asc", nullable: true };
    case "price-desc":
      return { column: "priceMinCents", direction: "desc", nullable: true };
    case "added-asc":
      return { column: "createdAt", direction: "asc", nullable: false };
    case "added-desc":
      return { column: "createdAt", direction: "desc", nullable: false };
    // Square's own CatalogObject.updated_at — when the item last changed at
    // the source (including changes Quadru itself pushed), not when Quadru's
    // row was touched. Nullable: rows synced before source revisions were
    // recorded have no stamp until their next refresh, and sort last.
    case "updated-asc":
      return { column: "sourceUpdatedAt", direction: "asc", nullable: true };
    case "updated-desc":
      return { column: "sourceUpdatedAt", direction: "desc", nullable: true };
    case "category-asc":
      return { column: "categoryName", direction: "asc", nullable: true };
    case "category-desc":
      return { column: "categoryName", direction: "desc", nullable: true };
    case "location-asc":
      return { column: "locationsLabel", direction: "asc", nullable: true };
    case "location-desc":
      return { column: "locationsLabel", direction: "desc", nullable: true };
    case "name-asc":
    default:
      return { column: "name", direction: "asc", nullable: false };
  }
}

// The row shape the cursor encoder reads. The loader's findMany must select
// every column a sort can key off so the boundary tokens can be built.
export interface CursorRow {
  id: string;
  name: string;
  skuMin: string | null;
  priceMinCents: number | null;
  categoryName: string | null;
  locationsLabel: string | null;
  createdAt: Date;
  sourceUpdatedAt: Date | null;
}

function cursorValueForRow(row: CursorRow, column: SortColumn): CursorValue {
  switch (column) {
    case "name":
      return row.name;
    case "skuMin":
      return row.skuMin;
    case "priceMinCents":
      return row.priceMinCents;
    case "createdAt":
      // ISO string so the token round-trips through JSON; coerced back to a
      // Date in the keyset predicate.
      return row.createdAt.toISOString();
    case "sourceUpdatedAt":
      return row.sourceUpdatedAt ? row.sourceUpdatedAt.toISOString() : null;
    case "categoryName":
      return row.categoryName;
    case "locationsLabel":
      return row.locationsLabel;
  }
}

// base64url so the token is URL-safe with no padding to percent-encode.
function toBase64Url(json: string): string {
  return Buffer.from(json, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(token: string): string | null {
  try {
    return Buffer.from(
      token.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
  } catch {
    return null;
  }
}

// Encodes a page-boundary row into the opaque token the client stores in the
// URL. The token carries only the active sort's value plus the row id, so it is
// meaningful ONLY for the sort it was minted under — decodeCursor validates the
// value's type against the current sort and rejects a mismatch, and the UI
// drops any stale cursor whenever the sort or filters change.
export function encodeCursor(row: CursorRow, sort: LibrarySort): string {
  const { column } = sortSpec(sort);
  const value = cursorValueForRow(row, column);
  return toBase64Url(JSON.stringify({ v: value, id: row.id }));
}

export function decodeCursor(
  token: string,
  sort: LibrarySort,
): LibraryCursor | null {
  const json = fromBase64Url(token);
  if (json === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;

  const id = record.id;
  if (typeof id !== "string" || id.length === 0) return null;

  const value = record.v;
  const { column, nullable } = sortSpec(sort);

  if (value === null) {
    // Only the nullable columns have a null group; a null cursor under a
    // NOT NULL sort is impossible and therefore corrupt.
    return nullable ? { value: null, id } : null;
  }

  switch (column) {
    case "priceMinCents":
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      return { value, id };
    case "createdAt":
    case "sourceUpdatedAt":
      if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
        return null;
      }
      return { value, id };
    // Text columns (name, skuMin, categoryName, locationsLabel).
    default:
      if (typeof value !== "string") return null;
      return { value, id };
  }
}

// Reads ?after= / ?before= into a keyset request. `before` (a Previous-page
// click) wins if somehow both are present. A missing/undecodable token means
// the first page, requested forward.
export function parseCursorRequest(
  searchParams: URLSearchParams,
  sort: LibrarySort,
): CursorRequest {
  const before = searchParams.get("before");
  if (before !== null) {
    const cursor = decodeCursor(before, sort);
    if (cursor) return { direction: "backward", cursor };
  }
  const after = searchParams.get("after");
  if (after !== null) {
    const cursor = decodeCursor(after, sort);
    if (cursor) return { direction: "forward", cursor };
  }
  return { direction: "forward", cursor: null };
}

// One extra row past the page tells the loader whether another page exists in
// the direction of travel without a second count query.
export const KEYSET_FETCH_LIMIT = PAGE_SIZE + 1;

// Builds the SquareItem where-clause for the Item Library. `q` matches the
// item name or any of its variations' SKUs; `location` matches items present
// at all locations, or explicitly listed at the given one. Both of those are
// themselves `OR` groups, so when *both* are active they're combined with an
// explicit `AND` — two top-level `OR` keys on the same plain object would
// collide (the second would silently clobber the first) rather than both
// applying.
export function buildItemWhere(
  shop: string,
  params: LibraryFilterParams,
): Prisma.SquareItemWhereInput {
  const where: Prisma.SquareItemWhereInput = { shop };

  if (params.category === UNCATEGORIZED) {
    where.categorySquareId = null;
  } else if (params.category) {
    where.categorySquareId = params.category;
  }
  if (params.status) where.status = params.status;
  if (params.type) where.itemType = params.type;

  const orGroups: Prisma.SquareItemWhereInput[] = [];

  if (params.q) {
    orGroups.push({
      OR: [
        { name: { contains: params.q, mode: "insensitive" } },
        {
          variations: {
            some: { sku: { contains: params.q, mode: "insensitive" } },
          },
        },
      ],
    });
  }

  if (params.location) {
    orGroups.push({
      OR: [
        { presentAtAllLocations: true },
        { locationIds: { has: params.location } },
      ],
    });
  }

  if (orGroups.length === 1) {
    Object.assign(where, orGroups[0]);
  } else if (orGroups.length > 1) {
    where.AND = orGroups;
  }

  return where;
}

// Price sorts key off priceMinCents (nulls last so unpriced items don't lead
// the list) with the row id as the stable, UNIQUE tie-breaker — keyset
// pagination needs a total order, and name (not unique) cannot provide one.
// "Added" sorts on the row's createdAt — when Quadru first saw the item (initial
// sync stamps the whole catalog at once; anything newer arrived via webhook or
// refresh). Category and location sort on their denormalized name columns
// (locationsLabel is maintained by syncLocationsLabels after every refresh),
// nulls last so uncategorized/location-less items trail in both directions.
// SKU sorts on skuMin, the item's lowest normalized SKU across its variations
// (recomputed by buildItemRow on every refresh write); nulls last, same as
// category and location, for an item with no SKU at all.
//
// The id tie-breaker's direction follows the primary column's so the whole
// order is a single monotonic (column, id) tuple, which keeps the keyset
// predicate a clean lexicographic comparison and lets the [shop, <col>, id]
// btree return the page already ordered.
//
// `direction: "backward"` (a Previous-page fetch) inverts the whole order —
// column direction, id direction, and the NULLS position (last <-> first) — so
// the page immediately before the cursor can be read with the same LIMIT; the
// loader reverses the rows back into natural order.
//
// INDEX DEPENDENCY (to-do.md P2-10.2/P2-10.3): the natural-direction ASC
// variants and both createdAt directions are backed by the [shop, <col>, id]
// composites in 20260726120000_keyset_pagination_indexes, (for
// sourceUpdatedAt) 20260802002810_square_item_source_updated_index, and (for
// skuMin) 20260806000000_square_item_sku_min, so the paginated list is an
// index range scan, not a per-tenant seqscan + top-N sort. A btree ASC index
// is NULLS LAST, matching the `nulls: "last"` natural sorts. The
// price/sku/category/location/sourceUpdatedAt DESC natural sorts request DESC
// NULLS LAST, which a plain ASC btree cannot serve backward (backward = DESC
// NULLS FIRST) and Prisma cannot express as an index, so those five —
// INCLUDING updated-desc, the default sort — still top-N sort. Acceptable at
// catalog scale (small per-tenant row counts, and the [shop, ...] prefix
// keeps the scan per-tenant); revisit with a raw DESC NULLS LAST index if
// measured hot.
export function buildItemOrderBy(
  sort: LibrarySort,
  direction: CursorDirection = "forward",
): Prisma.SquareItemOrderByWithRelationInput[] {
  const spec = sortSpec(sort);
  const forward = direction === "forward";
  const effectiveAsc = forward
    ? spec.direction === "asc"
    : spec.direction !== "asc";
  const dir: "asc" | "desc" = effectiveAsc ? "asc" : "desc";

  const primary: Prisma.SquareItemOrderByWithRelationInput = spec.nullable
    ? {
        [spec.column]: {
          sort: dir,
          // Natural order is NULLS LAST; a backward (reversed) fetch flips it.
          nulls: forward ? "last" : "first",
        },
      }
    : { [spec.column]: dir };

  return [primary, { id: dir }];
}

// The keyset WHERE clause: "every row strictly after `cursor` in the FETCH
// order" (natural order for a forward/Next fetch, reversed order for a
// backward/Previous fetch). Combined with the filter where-clause via AND by
// the loader. Returns null when there is no cursor (the first page).
//
// The predicate is the OR-expansion of a (column, id) tuple comparison, with an
// explicit branch for the nullable columns' NULL group so null ordering is
// deterministic in both directions.
export function buildKeysetWhere(
  sort: LibrarySort,
  cursor: LibraryCursor | null,
  direction: CursorDirection,
): Prisma.SquareItemWhereInput | null {
  if (!cursor) return null;

  const spec = sortSpec(sort);
  const col = spec.column;
  const id0 = cursor.id;

  // Effective (fetch) direction: a backward fetch reverses the natural order.
  const effectiveAsc =
    direction === "forward"
      ? spec.direction === "asc"
      : spec.direction !== "asc";
  const nullsLast = direction === "forward"; // natural is NULLS LAST
  const cmp = effectiveAsc ? "gt" : "lt";

  // Coerce the stored value back into the type Prisma compares against.
  const rawValue = cursor.value;
  const value =
    (col === "createdAt" || col === "sourceUpdatedAt") &&
    typeof rawValue === "string"
      ? new Date(rawValue)
      : (rawValue as string | number | Date | null);

  // Tie on the sort column, ordered by the unique id.
  const idTie: Prisma.SquareItemWhereInput = {
    [col]: value as never,
    id: { [cmp]: id0 },
  };

  if (value === null) {
    // Cursor sits in the NULL group (nullable columns only).
    const nullTail: Prisma.SquareItemWhereInput = {
      [col]: null,
      id: { [cmp]: id0 },
    };
    if (nullsLast) {
      // NULLs are the last group; only further NULLs come after.
      return nullTail;
    }
    // NULLs are the first group; after them come every non-null row.
    return { OR: [nullTail, { [col]: { not: null } }] };
  }

  const terms: Prisma.SquareItemWhereInput[] = [
    { [col]: { [cmp]: value } },
    idTie,
  ];

  // A non-null cursor with the NULL group still ahead of it must also sweep in
  // those NULLs (they sort after every non-null value).
  if (spec.nullable && nullsLast) {
    terms.push({ [col]: null });
  }

  return { OR: terms };
}
