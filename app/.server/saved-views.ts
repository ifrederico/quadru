import { Prisma } from "@prisma/client";

import prisma from "../db.server";
import {
  DEFAULT_LIBRARY_SORT,
  LIBRARY_SORTS,
  type LibrarySort,
} from "../lib/library";

export class SavedViewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SavedViewError";
  }
}

/** What a view captures: the filters and sort the table URL carries, plus
 *  the display popover's column visibility. Search deliberately excluded —
 *  a query is a moment, not a view. */
export interface SavedViewConfig {
  status: string | null;
  category: string | null;
  location: string | null;
  sort: LibrarySort;
  columns: {
    sku: boolean;
    variants: boolean;
    category: boolean;
    locations: boolean;
    status: boolean;
    price: boolean;
    action: boolean;
  };
}

export interface SavedViewSummary {
  id: string;
  name: string;
  config: SavedViewConfig;
}

const SAVED_VIEW_NAME_MAX = 40;

// Table order, matching the page's own list. A view saved before a column
// became toggleable has no key for it, and the loop below reads a missing
// key as visible, so an older view keeps showing the whole table.
const COLUMN_KEYS = [
  "sku",
  "variants",
  "category",
  "locations",
  "status",
  "price",
  "action",
] as const;

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Structural validation with per-field fallbacks rather than rejection: a
 *  config written by an older build should degrade to defaults, not brick
 *  the view. */
export function parseSavedViewConfig(value: unknown): SavedViewConfig {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const rawColumns =
    raw.columns &&
    typeof raw.columns === "object" &&
    !Array.isArray(raw.columns)
      ? (raw.columns as Record<string, unknown>)
      : {};
  const columns = {} as SavedViewConfig["columns"];
  for (const key of COLUMN_KEYS) {
    columns[key] = rawColumns[key] !== false;
  }
  return {
    status: nullableString(raw.status),
    category: nullableString(raw.category),
    location: nullableString(raw.location),
    sort: LIBRARY_SORTS.includes(raw.sort as LibrarySort)
      ? (raw.sort as LibrarySort)
      : DEFAULT_LIBRARY_SORT,
    columns,
  };
}

function parseViewName(value: unknown): string {
  if (typeof value !== "string") {
    throw new SavedViewError("The view name is invalid.");
  }
  const name = value.trim();
  if (!name) throw new SavedViewError("The view needs a name.");
  if ([...name].length > SAVED_VIEW_NAME_MAX) {
    throw new SavedViewError(
      `View names must be ${SAVED_VIEW_NAME_MAX} characters or fewer.`,
    );
  }
  return name;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function toJson(config: SavedViewConfig): Prisma.InputJsonValue {
  return config as unknown as Prisma.InputJsonValue;
}

export async function listSavedViews(
  shop: string,
  page: string,
): Promise<SavedViewSummary[]> {
  const rows = await prisma.savedView.findMany({
    where: { shop, page },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    config: parseSavedViewConfig(row.config),
  }));
}

export async function createSavedView(
  shop: string,
  page: string,
  name: unknown,
  config: unknown,
): Promise<SavedViewSummary> {
  const parsedName = parseViewName(name);
  const parsedConfig = parseSavedViewConfig(config);
  const last = await prisma.savedView.findFirst({
    where: { shop, page },
    orderBy: { position: "desc" },
    select: { position: true },
  });
  try {
    const row = await prisma.savedView.create({
      data: {
        shop,
        page,
        name: parsedName,
        position: (last?.position ?? -1) + 1,
        config: toJson(parsedConfig),
      },
    });
    return { id: row.id, name: row.name, config: parsedConfig };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SavedViewError("A view with this name already exists.");
    }
    throw error;
  }
}

/** Never trusts a client-submitted id beyond this shop+page's own rows. */
async function requireOwnView(shop: string, page: string, id: string) {
  const row = await prisma.savedView.findFirst({ where: { id, shop, page } });
  if (!row) throw new SavedViewError("This view no longer exists.");
  return row;
}

export async function updateSavedViewConfig(
  shop: string,
  page: string,
  id: string,
  config: unknown,
): Promise<void> {
  await requireOwnView(shop, page, id);
  await prisma.savedView.update({
    where: { id },
    data: { config: toJson(parseSavedViewConfig(config)) },
  });
}

export async function renameSavedView(
  shop: string,
  page: string,
  id: string,
  name: unknown,
): Promise<void> {
  await requireOwnView(shop, page, id);
  try {
    await prisma.savedView.update({
      where: { id },
      data: { name: parseViewName(name) },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new SavedViewError("A view with this name already exists.");
    }
    throw error;
  }
}

export async function duplicateSavedView(
  shop: string,
  page: string,
  id: string,
): Promise<SavedViewSummary> {
  const source = await requireOwnView(shop, page, id);
  // "name copy", "name copy 2", … — the admin's own suffix pattern, bounded
  // so a pathological list can't loop forever.
  const base = source.name;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate =
      attempt === 0 ? `${base} copy` : `${base} copy ${attempt + 1}`;
    if ([...candidate].length > SAVED_VIEW_NAME_MAX) break;
    try {
      return await createSavedView(shop, page, candidate, source.config);
    } catch (error) {
      if (error instanceof SavedViewError) continue;
      throw error;
    }
  }
  throw new SavedViewError("Could not find a free name for the copy.");
}

export async function deleteSavedView(
  shop: string,
  page: string,
  id: string,
): Promise<void> {
  await requireOwnView(shop, page, id);
  await prisma.savedView.delete({ where: { id } });
}
