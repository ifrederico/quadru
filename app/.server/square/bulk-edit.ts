import type { CatalogObject } from "./catalog";
import {
  SquareItemChangedError,
  SquareItemValidationError,
  type SquareItemUpdateInput,
} from "./catalog-mutations";

/** The bulk editor's per-variation payload: only the two fields its grid can
 *  change. Everything else round-trips from the cached catalog object. */
interface BulkVariationEdit {
  id: string;
  sku: string;
  price: string;
}

/** One item's edits from the bulk grid. The client sends only what its grid
 *  can touch plus the load-time version; the server rebuilds the full update
 *  input so untouched fields (taxes, modifiers, description, locations, …)
 *  survive Square's full-object upsert. */
export interface BulkItemEdit {
  squareItemId: string;
  version: string;
  name: string;
  status: "ACTIVE" | "ARCHIVED";
  /** Absent = leave categories exactly as they are; "" = clear them;
   *  an id = replace them with just that category. */
  categoryId?: string;
  variations: BulkVariationEdit[];
}

/** The subset of the cached Prisma rows buildBulkUpdateInput reads —
 *  structural so tests can feed plain fixtures. */
export interface BulkEditableItemRow {
  squareItemId: string;
  presentAtAllLocations: boolean;
  locationIds: string[];
  currency: string | null;
  rawJson: unknown;
  variations: Array<{
    squareVariationId: string;
    name: string | null;
    sku: string | null;
    currency: string | null;
    rawJson: unknown;
  }>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new SquareItemValidationError(`${label} is invalid.`);
  }
  return value;
}

export function parseBulkItemEdit(value: unknown): BulkItemEdit {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SquareItemValidationError("The bulk edit form is invalid.");
  }
  const raw = value as Record<string, unknown>;
  if (raw.status !== "ACTIVE" && raw.status !== "ARCHIVED") {
    throw new SquareItemValidationError("Item status is invalid.");
  }
  if (raw.categoryId !== undefined && typeof raw.categoryId !== "string") {
    throw new SquareItemValidationError("Category is invalid.");
  }
  if (typeof raw.name !== "string") {
    throw new SquareItemValidationError("Name is invalid.");
  }
  if (!Array.isArray(raw.variations)) {
    throw new SquareItemValidationError("Variations are invalid.");
  }
  return {
    squareItemId: requireString(raw.squareItemId, "Item"),
    version: requireString(raw.version, "Item version"),
    name: raw.name,
    status: raw.status,
    ...(raw.categoryId !== undefined ? { categoryId: raw.categoryId } : {}),
    variations: raw.variations.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new SquareItemValidationError("A variation edit is invalid.");
      }
      const variation = entry as Record<string, unknown>;
      if (
        typeof variation.sku !== "string" ||
        typeof variation.price !== "string"
      ) {
        throw new SquareItemValidationError("A variation edit is invalid.");
      }
      return {
        id: requireString(variation.id, "Variation"),
        sku: variation.sku,
        price: variation.price,
      };
    }),
  };
}

function catalogObject(value: unknown): CatalogObject {
  return value as CatalogObject;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [
    ...new Set(values.filter((value): value is string => Boolean(value))),
  ];
}

/** Merges a grid edit onto the item's cached catalog object to produce the
 *  full update input Square's upsert semantics demand. Basing the merge on
 *  the cache is safe because updateSquareItem refuses to write whenever the
 *  edit's load-time version no longer matches Square — a stale base can never
 *  overwrite changes the merchant did not see. */
export function buildBulkUpdateInput(
  item: BulkEditableItemRow,
  edit: BulkItemEdit,
): SquareItemUpdateInput {
  const itemData = catalogObject(item.rawJson).item_data ?? {};

  const cachedVariationIds = new Set(
    item.variations.map((variation) => variation.squareVariationId),
  );
  // An edit naming a variation the cache no longer has means the item changed
  // under the merchant; dropping the edit silently would lose their input.
  if (edit.variations.some((variation) => !cachedVariationIds.has(variation.id))) {
    throw new SquareItemChangedError();
  }
  const editsByVariationId = new Map(
    edit.variations.map((variation) => [variation.id, variation]),
  );

  return {
    version: edit.version,
    status: edit.status,
    name: edit.name,
    buyerFacingName: itemData.buyer_facing_name ?? "",
    // Never rewritten by bulk edit: the cache only holds plaintext, and the
    // grid never shows the description at all.
    description: null,
    taxIds: itemData.tax_ids ?? [],
    categoryIds:
      edit.categoryId === undefined
        ? unique([
            ...(itemData.categories ?? []).map((category) => category.id),
            itemData.reporting_category?.id,
          ])
        : edit.categoryId
          ? [edit.categoryId]
          : [],
    modifierListIds: unique(
      (itemData.modifier_list_info ?? [])
        .filter((info) => info.enabled !== false)
        .map((info) => info.modifier_list_id),
    ),
    presentAtAllLocations: item.presentAtAllLocations,
    locationIds: item.locationIds,
    // Only the variations the grid actually submitted: updatedCatalogObject
    // leaves unsubmitted variations on the live object untouched, which is
    // safer than round-tripping their values through the parser.
    variations: item.variations.flatMap((variation) => {
      const edited = editsByVariationId.get(variation.squareVariationId);
      if (!edited) return [];
      const variationData =
        catalogObject(variation.rawJson).item_variation_data ?? {};
      return [
        {
          id: variation.squareVariationId,
          name: variation.name ?? "",
          sku: edited.sku,
          gtin: variationData.upc ?? "",
          price: edited.price,
          currency: variation.currency ?? item.currency ?? "USD",
        },
      ];
    }),
    // Empty is a no-op in updatedCatalogObject: the live object's values
    // round-trip untouched.
    customAttributes: [],
  };
}
