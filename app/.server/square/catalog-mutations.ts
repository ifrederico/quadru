import crypto from "node:crypto";
import { Prisma } from "@prisma/client";

import prisma from "../../db.server";
import { tombstoneDeletedObjects } from "../catalog-links";
// Every mutation here runs inside a merchant's route action, so they all take
// the tight, non-resumable interactive budget (to-do.md P2-9.2).
import { INTERACTIVE_SQUARE_CALL } from "./call";
import {
  SquareApiError,
  getSquareConnection,
  hasSquareScopes,
  squareFetch,
} from "./client";
import type { CatalogObject } from "./catalog";
import { SQUARE_CATALOG_WRITE_SCOPES } from "./oauth";
import { ItemNotFoundError } from "./refresh";
import { notNewerThan, sourceRevisionOf } from "./source-revision";

export class SquareCatalogWritePermissionError extends Error {
  constructor() {
    super("Reconnect Square to grant catalog write access");
    this.name = "SquareCatalogWritePermissionError";
  }
}

export class SquareItemValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SquareItemValidationError";
  }
}

export class SquareItemChangedError extends Error {
  constructor() {
    super("This item changed in Square. Refresh it before saving again.");
    this.name = "SquareItemChangedError";
  }
}

interface SquareItemVariationUpdateInput {
  id: string;
  name: string;
  sku: string;
  gtin: string;
  price: string;
  currency: string;
}

export type SquareItemCustomAttributeUpdateInput =
  | { key: string; type: "STRING" | "NUMBER"; value: string }
  | { key: string; type: "BOOLEAN"; value: boolean }
  | { key: string; type: "SELECTION"; value: string[] };

export interface SquareItemUpdateInput {
  version: string;
  status: "ACTIVE" | "ARCHIVED";
  name: string;
  buyerFacingName: string;
  /** null leaves Square's description_html untouched. The cache only holds
   *  the plaintext rendering, so re-encoding it would flatten any rich
   *  formatting — flows that never showed the description (bulk edit) must
   *  not rewrite it as a side effect. */
  description: string | null;
  taxIds: string[];
  categoryIds: string[];
  modifierListIds: string[];
  presentAtAllLocations: boolean;
  locationIds: string[];
  variations: SquareItemVariationUpdateInput[];
  customAttributes: SquareItemCustomAttributeUpdateInput[];
}

function stringArray(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new SquareItemValidationError(`${label} are invalid.`);
  }
  return [...new Set(value.map((entry) => entry.trim()).filter(Boolean))];
}

function limitedString(
  value: unknown,
  label: string,
  maximum: number,
  required = false,
): string {
  if (typeof value !== "string") {
    throw new SquareItemValidationError(`${label} is invalid.`);
  }
  const normalized = value.trim();
  if (required && !normalized) {
    throw new SquareItemValidationError(`${label} is required.`);
  }
  if ([...normalized].length > maximum) {
    throw new SquareItemValidationError(
      `${label} must be ${maximum} characters or fewer.`,
    );
  }
  return normalized;
}

export function parseSquareItemUpdateInput(
  value: unknown,
): SquareItemUpdateInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SquareItemValidationError("The item form is invalid.");
  }
  const raw = value as Record<string, unknown>;
  if (raw.status !== "ACTIVE" && raw.status !== "ARCHIVED") {
    throw new SquareItemValidationError("Item status is invalid.");
  }
  if (typeof raw.presentAtAllLocations !== "boolean") {
    throw new SquareItemValidationError("Location availability is invalid.");
  }
  if (!Array.isArray(raw.variations) || raw.variations.length === 0) {
    throw new SquareItemValidationError("At least one variation is required.");
  }

  const seenVariationIds = new Set<string>();
  const variations = raw.variations.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new SquareItemValidationError(`Variation ${index + 1} is invalid.`);
    }
    const variation = entry as Record<string, unknown>;
    const id = limitedString(variation.id, `Variation ${index + 1}`, 100, true);
    if (seenVariationIds.has(id)) {
      throw new SquareItemValidationError(
        "The same variation was submitted twice.",
      );
    }
    seenVariationIds.add(id);
    const currency = limitedString(
      variation.currency,
      "Currency",
      3,
      true,
    ).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new SquareItemValidationError("Currency is invalid.");
    }
    const gtin = limitedString(variation.gtin, "GTIN", 14);
    if (gtin && !/^\d{12,14}$/.test(gtin)) {
      throw new SquareItemValidationError("GTIN must contain 12 to 14 digits.");
    }

    return {
      id,
      name: limitedString(variation.name, "Variation name", 255),
      sku: limitedString(variation.sku, "SKU", 255),
      gtin,
      price: limitedString(variation.price, "Price", 40),
      currency,
    };
  });

  if (!Array.isArray(raw.customAttributes)) {
    throw new SquareItemValidationError("Custom attributes are invalid.");
  }
  const customAttributes = raw.customAttributes.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new SquareItemValidationError("A custom attribute is invalid.");
    }
    const attribute = entry as Record<string, unknown>;
    const key = limitedString(attribute.key, "Custom attribute key", 200, true);
    if (attribute.type === "STRING") {
      return {
        key,
        type: "STRING" as const,
        value: limitedString(attribute.value, "Custom attribute", 255),
      };
    }
    if (attribute.type === "NUMBER") {
      const numberValue = limitedString(
        attribute.value,
        "Custom attribute number",
        80,
      );
      if (numberValue && !/^-?(?:\d+|\d*\.\d+)$/.test(numberValue)) {
        throw new SquareItemValidationError(
          "A custom attribute number is invalid.",
        );
      }
      return { key, type: "NUMBER" as const, value: numberValue };
    }
    if (attribute.type === "BOOLEAN") {
      if (typeof attribute.value !== "boolean") {
        throw new SquareItemValidationError(
          "A custom attribute toggle is invalid.",
        );
      }
      return { key, type: "BOOLEAN" as const, value: attribute.value };
    }
    if (attribute.type === "SELECTION") {
      return {
        key,
        type: "SELECTION" as const,
        value: stringArray(attribute.value, "Custom attribute selections"),
      };
    }
    throw new SquareItemValidationError(
      "A custom attribute type is unsupported.",
    );
  });

  return {
    version: limitedString(raw.version, "Item version", 30, true),
    status: raw.status,
    name: limitedString(raw.name, "Name", 512, true),
    buyerFacingName: limitedString(
      raw.buyerFacingName,
      "Customer-facing name",
      512,
    ),
    description:
      raw.description === null
        ? null
        : limitedString(raw.description, "Customer-facing description", 65_535),
    taxIds: stringArray(raw.taxIds, "Taxes"),
    categoryIds: stringArray(raw.categoryIds, "Categories"),
    modifierListIds: stringArray(raw.modifierListIds, "Modifiers"),
    presentAtAllLocations: raw.presentAtAllLocations,
    locationIds: stringArray(raw.locationIds, "Locations"),
    variations,
    customAttributes,
  };
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

async function requireWritableCachedItem(shop: string, squareItemId: string) {
  const [connection, item] = await Promise.all([
    getSquareConnection(shop),
    prisma.squareItem.findUnique({
      where: { shop_squareItemId: { shop, squareItemId } },
    }),
  ]);

  // Never let a client-submitted Square ID reach the API unless it belongs to
  // this shop's cache.
  if (!item) throw new ItemNotFoundError(squareItemId);
  if (
    !connection ||
    !hasSquareScopes(connection.scopes, SQUARE_CATALOG_WRITE_SCOPES)
  ) {
    throw new SquareCatalogWritePermissionError();
  }

  return item;
}

type CustomAttributeValues = NonNullable<
  CatalogObject["custom_attribute_values"]
>;

function writableCustomAttributeValues(
  values: CatalogObject["custom_attribute_values"],
): CustomAttributeValues {
  const writable: CustomAttributeValues = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    writable[key] = {
      ...(value.string_value !== undefined
        ? { string_value: value.string_value }
        : {}),
      ...(value.number_value !== undefined
        ? { number_value: value.number_value }
        : {}),
      ...(value.boolean_value !== undefined
        ? { boolean_value: value.boolean_value }
        : {}),
      ...(value.selection_uid_values !== undefined
        ? { selection_uid_values: value.selection_uid_values }
        : {}),
    };
  }
  return writable;
}

function writableVariation(variation: CatalogObject): CatalogObject {
  const variationData = variation.item_variation_data
    ? { ...variation.item_variation_data }
    : undefined;
  if (variationData) {
    delete variationData.ordinal;
    delete variationData.channels;
    if (variationData.location_overrides) {
      variationData.location_overrides = variationData.location_overrides.map(
        (override) => {
          const writableOverride = { ...override };
          delete writableOverride.sold_out;
          delete writableOverride.sold_out_valid_until;
          return writableOverride;
        },
      );
    }
  }
  return {
    type: variation.type,
    id: variation.id,
    ...(variation.version !== undefined ? { version: variation.version } : {}),
    ...(variation.present_at_all_locations !== undefined
      ? { present_at_all_locations: variation.present_at_all_locations }
      : {}),
    ...(variation.present_at_location_ids
      ? { present_at_location_ids: variation.present_at_location_ids }
      : {}),
    ...(variation.absent_at_location_ids
      ? { absent_at_location_ids: variation.absent_at_location_ids }
      : {}),
    ...(variation.custom_attribute_values
      ? {
          custom_attribute_values: writableCustomAttributeValues(
            variation.custom_attribute_values,
          ),
        }
      : {}),
    ...(variationData ? { item_variation_data: variationData } : {}),
  };
}

// Square's upsert is a full object update. Preserve every writable item field
// and nested variation while omitting response-only timestamps/deletion state.
function writableCatalogObject(object: CatalogObject): CatalogObject {
  if (object.type !== "ITEM" || !object.item_data) {
    throw new Error("Square returned a non-item catalog object");
  }

  const itemData = { ...object.item_data };
  delete itemData.description_plaintext;
  delete itemData.channels;
  if (itemData.variations) {
    itemData.variations = itemData.variations.map(writableVariation);
  }

  return {
    type: object.type,
    id: object.id,
    ...(object.version !== undefined ? { version: object.version } : {}),
    ...(object.present_at_all_locations !== undefined
      ? { present_at_all_locations: object.present_at_all_locations }
      : {}),
    ...(object.present_at_location_ids
      ? { present_at_location_ids: object.present_at_location_ids }
      : {}),
    ...(object.absent_at_location_ids
      ? { absent_at_location_ids: object.absent_at_location_ids }
      : {}),
    ...(object.custom_attribute_values
      ? {
          custom_attribute_values: writableCustomAttributeValues(
            object.custom_attribute_values,
          ),
        }
      : {}),
    item_data: itemData,
  };
}

function withArchivedFlag(
  object: CatalogObject,
  archived: boolean,
): CatalogObject {
  const writable = writableCatalogObject(object);
  return {
    ...writable,
    item_data: { ...writable.item_data!, is_archived: archived },
  };
}

function currencyFractionDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    throw new SquareItemValidationError("Currency is invalid.");
  }
}

export function moneyToMinorUnits(value: string, currency: string): number {
  const normalized = value.trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(normalized)) {
    throw new SquareItemValidationError("Price must be a positive number.");
  }
  const fractionDigits = currencyFractionDigits(currency);
  const [whole = "0", fraction = ""] = normalized.split(".");
  if (fraction.length > fractionDigits) {
    throw new SquareItemValidationError(
      `Price can have at most ${fractionDigits} decimal places for ${currency}.`,
    );
  }
  const minor =
    BigInt(whole || "0") * 10n ** BigInt(fractionDigits) +
    BigInt(fraction.padEnd(fractionDigits, "0") || "0");
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SquareItemValidationError("Price is too large.");
  }
  return Number(minor);
}

function descriptionHtml(plainText: string): string {
  if (!plainText) return "";
  const escaped = plainText
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return escaped
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br>")}</p>`)
    .join("");
}

function updatedCatalogObject(
  object: CatalogObject,
  input: SquareItemUpdateInput,
): CatalogObject {
  const writable = writableCatalogObject(object);
  const itemData = writable.item_data!;
  itemData.is_archived = input.status === "ARCHIVED";
  itemData.name = input.name;
  if (input.description !== null) {
    itemData.description_html = descriptionHtml(input.description);
  }
  itemData.tax_ids = input.taxIds;
  itemData.is_taxable = input.taxIds.length > 0;

  if (input.buyerFacingName) itemData.buyer_facing_name = input.buyerFacingName;
  else delete itemData.buyer_facing_name;

  itemData.categories = input.categoryIds.map((id) => ({ id }));
  if (input.categoryIds.length > 0) {
    const currentReportingId = itemData.reporting_category?.id;
    itemData.reporting_category = {
      id:
        currentReportingId && input.categoryIds.includes(currentReportingId)
          ? currentReportingId
          : input.categoryIds[0],
    };
  } else {
    delete itemData.reporting_category;
  }

  const modifierInfo = new Map(
    (itemData.modifier_list_info ?? []).map((info) => [
      info.modifier_list_id,
      info,
    ]),
  );
  itemData.modifier_list_info = input.modifierListIds.map((id) => ({
    ...(modifierInfo.get(id) ?? { modifier_list_id: id }),
    modifier_list_id: id,
    enabled: true,
  }));

  writable.present_at_all_locations = input.presentAtAllLocations;
  if (input.presentAtAllLocations) {
    delete writable.present_at_location_ids;
    delete writable.absent_at_location_ids;
  } else {
    writable.present_at_location_ids = input.locationIds;
    delete writable.absent_at_location_ids;
  }

  const submittedVariations = new Map(
    input.variations.map((variation) => [variation.id, variation]),
  );
  const currentVariations = itemData.variations ?? [];
  const currentIds = new Set(
    currentVariations.map((variation) => variation.id),
  );
  if (input.variations.some((variation) => !currentIds.has(variation.id))) {
    throw new SquareItemChangedError();
  }

  itemData.variations = currentVariations.map((variation) => {
    const submitted = submittedVariations.get(variation.id);
    if (!submitted) return variation;
    const variationData = { ...(variation.item_variation_data ?? {}) };

    // Option-set variations derive their name from the option values;
    // Square rejects (or worse, ignores) direct renames, so keep whatever
    // the catalog currently has.
    const fromOptionSet =
      (variationData.item_option_values ?? []).length > 0;
    if (!fromOptionSet) {
      if (submitted.name) variationData.name = submitted.name;
      else delete variationData.name;
    }
    if (submitted.sku) variationData.sku = submitted.sku;
    else delete variationData.sku;
    if (submitted.gtin) variationData.upc = submitted.gtin;
    else delete variationData.upc;

    if (submitted.price) {
      variationData.pricing_type = "FIXED_PRICING";
      variationData.price_money = {
        amount: moneyToMinorUnits(submitted.price, submitted.currency),
        currency: submitted.currency,
      };
    } else {
      variationData.pricing_type = "VARIABLE_PRICING";
      delete variationData.price_money;
    }

    return { ...variation, item_variation_data: variationData };
  });

  const attributes = writableCustomAttributeValues(
    writable.custom_attribute_values,
  );
  for (const attribute of input.customAttributes) {
    if (attribute.type === "BOOLEAN") {
      attributes[attribute.key] = { boolean_value: attribute.value };
    } else if (attribute.type === "SELECTION") {
      if (attribute.value.length > 0) {
        attributes[attribute.key] = { selection_uid_values: attribute.value };
      } else {
        delete attributes[attribute.key];
      }
    } else if (attribute.value) {
      attributes[attribute.key] =
        attribute.type === "STRING"
          ? { string_value: attribute.value }
          : { number_value: attribute.value };
    } else {
      delete attributes[attribute.key];
    }
  }
  if (Object.keys(attributes).length > 0)
    writable.custom_attribute_values = attributes;
  else delete writable.custom_attribute_values;

  return writable;
}

export async function updateSquareItem(
  shop: string,
  squareItemId: string,
  input: SquareItemUpdateInput,
): Promise<CatalogObject> {
  await requireWritableCachedItem(shop, squareItemId);
  const retrieved = await squareFetch<{ object?: CatalogObject }>(
    shop,
    `/v2/catalog/object/${encodeURIComponent(squareItemId)}`,
    {},
    INTERACTIVE_SQUARE_CALL,
  );
  if (!retrieved.object || retrieved.object.is_deleted) {
    throw new SquareApiError(404, { message: "Catalog item not found" });
  }
  if (String(retrieved.object.version ?? "") !== input.version) {
    throw new SquareItemChangedError();
  }

  const result = await squareFetch<{ catalog_object?: CatalogObject }>(
    shop,
    "/v2/catalog/object",
    {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: crypto.randomUUID(),
        object: updatedCatalogObject(retrieved.object, input),
      }),
    },
    // The body carries a Square idempotency key minted once per call, so a
    // resend after an ambiguous failure cannot apply the edit twice.
    { ...INTERACTIVE_SQUARE_CALL, idempotency: "IDEMPOTENT" },
  );
  if (!result.catalog_object) {
    throw new Error("Square did not return the updated catalog item");
  }
  return result.catalog_object;
}

async function setSquareItemArchived(
  shop: string,
  squareItemId: string,
  archived: boolean,
): Promise<void> {
  await requireWritableCachedItem(shop, squareItemId);

  const retrieved = await squareFetch<{ object?: CatalogObject }>(
    shop,
    `/v2/catalog/object/${encodeURIComponent(squareItemId)}`,
    {},
    INTERACTIVE_SQUARE_CALL,
  );
  if (!retrieved.object || retrieved.object.is_deleted) {
    throw new SquareApiError(404, { message: "Catalog item not found" });
  }

  const result = await squareFetch<{ catalog_object?: CatalogObject }>(
    shop,
    "/v2/catalog/object",
    {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: crypto.randomUUID(),
        object: withArchivedFlag(retrieved.object, archived),
      }),
    },
    { ...INTERACTIVE_SQUARE_CALL, idempotency: "IDEMPOTENT" },
  );
  const updated = result.catalog_object;
  if (!updated) {
    throw new Error("Square did not return the updated catalog item");
  }

  // Revision-guarded like every other writer of this cached row (to-do.md
  // P2-6.1): apply only while the cache is at or behind the revision Square
  // just returned. updateMany, not update, so a refresh that raced ahead of us
  // leaves a no-op rather than a P2025 — and so the comparison happens inside
  // the statement instead of as a read-then-write.
  const revision = sourceRevisionOf(updated);
  await prisma.squareItem.updateMany({
    where: { shop, squareItemId, ...notNewerThan(revision) },
    data: {
      status: archived ? "ARCHIVED" : "ACTIVE",
      version: revision.version,
      sourceUpdatedAt: revision.sourceUpdatedAt,
      rawJson: toJson(updated),
      refreshError: null,
      lastRefreshedAt: new Date(),
    },
  });
}

export function archiveSquareItem(
  shop: string,
  squareItemId: string,
): Promise<void> {
  return setSquareItemArchived(shop, squareItemId, true);
}

export function unarchiveSquareItem(
  shop: string,
  squareItemId: string,
): Promise<void> {
  return setSquareItemArchived(shop, squareItemId, false);
}

export async function deleteSquareItem(
  shop: string,
  squareItemId: string,
): Promise<void> {
  await requireWritableCachedItem(shop, squareItemId);

  try {
    await squareFetch<{ deleted_object_ids?: string[] }>(
      shop,
      `/v2/catalog/object/${encodeURIComponent(squareItemId)}`,
      { method: "DELETE" },
      // Deleting an already-deleted object 404s, which the catch below
      // treats as done — so a resend cannot double-apply.
      { ...INTERACTIVE_SQUARE_CALL, idempotency: "IDEMPOTENT" },
    );
  } catch (error) {
    // If Square already removed it, finish reconciling our cache instead of
    // making the merchant repeat an operation that cannot succeed differently.
    if (!(error instanceof SquareApiError && error.status === 404)) throw error;
  }

  // The item no longer exists in Square, so this is a "platform object
  // disappeared" path like the full sweep and the delta: it goes through the
  // ONE idempotent tombstone transaction (P1-4.2). Previously the cache delete
  // and the link delete were two independent statements, so a crash between
  // them left a dangling ACTIVE ProductLink pointing at a Square item that no
  // longer exists — exactly the orphan P1-4.3 exists to prevent. Tombstoning
  // rather than deleting also keeps the audit trail, and does not block a
  // re-export: every "already linked" check filters ACTIVE, and
  // recordProductLink clears whatever row holds the unique slot.
  await tombstoneDeletedObjects({
    shop,
    platform: "SQUARE",
    objectIds: [squareItemId],
    reason: "Square item deleted from Quadru",
  });
}
