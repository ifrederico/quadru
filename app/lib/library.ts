// Shared library-list constants/types (safe for client + server).
// Server-only Prisma where-clause builders live in app/.server/library-query.ts.

export const PAGE_SIZE = 50;

// Sentinel category value for items with no Square category. Square category
// ids are base32-ish uppercase strings, so this can't collide with a real id.
export const UNCATEGORIZED = "uncategorized";

export const LIBRARY_SORTS = [
  "name-asc",
  "name-desc",
  "sku-asc",
  "sku-desc",
  "price-asc",
  "price-desc",
  "added-asc",
  "added-desc",
  "updated-asc",
  "updated-desc",
  "category-asc",
  "category-desc",
  "location-asc",
  "location-desc",
] as const;
export type LibrarySort = (typeof LIBRARY_SORTS)[number];
// Most recently changed in Square first: the usual reason to open the table
// is "I just edited something — did it come through?", and that item should
// be at the top. "Added" only distinguishes items on the day they arrive;
// after the first sync the whole catalog shares one added-moment.
export const DEFAULT_LIBRARY_SORT: LibrarySort = "updated-desc";

export interface LibraryParams {
  q: string | null;
  category: string | null;
  location: string | null;
  status: string | null;
  type: string | null;
  sort: LibrarySort;
}

// Keyset (cursor) pagination replaces page-number OFFSET (to-do.md P2-10.3).
// A page boundary is a stable (sortValue, id) pair — the row's value for the
// active sort column plus its primary key as the unique final tie-breaker — so
// inserts/deletes between requests can't shift, skip, or duplicate rows the way
// OFFSET does, and every page is served by an index range scan instead of a
// growing "skip N rows" scan.
export type CursorDirection = "forward" | "backward";

// The active sort's value for the boundary row. `string` for the text columns,
// `number` for priceMinCents, an ISO string for createdAt, and `null` for the
// nullable sort columns' null group.
export type CursorValue = string | number | null;

export interface LibraryCursor {
  value: CursorValue;
  id: string;
}

export interface CursorRequest {
  direction: CursorDirection;
  cursor: LibraryCursor | null;
}

export interface LibraryPageInfo {
  hasPreviousPage: boolean;
  hasNextPage: boolean;
  // Opaque tokens the client hands straight back as ?before= / ?after=; it
  // never decodes them.
  startCursor: string | null;
  endCursor: string | null;
}

export type LibraryFilterParams = Pick<
  LibraryParams,
  "q" | "category" | "location" | "status" | "type"
>;
