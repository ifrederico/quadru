import { useEffect, useMemo, useState, type ComponentProps } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useRouteError } from "react-router";
import { SaveBar, useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { clearComparisonContextCache } from "../.server/catalog-compare";
import { findProductLinkBySquareItem } from "../.server/catalog-links";
import { handleSquareImportIntent } from "../.server/square-item-actions";
import {
  SquareCatalogWritePermissionError,
  SquareItemChangedError,
  SquareItemValidationError,
  parseSquareItemUpdateInput,
  updateSquareItem,
  type SquareItemCustomAttributeUpdateInput,
  type SquareItemUpdateInput,
} from "../.server/square/catalog-mutations";
import { INTERACTIVE_SQUARE_CALL } from "../.server/square/call";
import {
  listSquareCatalogObjects,
  type CatalogObject,
} from "../.server/square/catalog";
import {
  SquareApiError,
  getSquareConnection,
  hasSquareScopes,
  squareApiErrorMessage,
} from "../.server/square/client";
import { fetchInventoryBalancesByLocation } from "../.server/square/inventory";
import { SQUARE_CATALOG_WRITE_SCOPES } from "../.server/square/oauth";
import {
  ItemNotFoundError,
  refreshSingleItem,
} from "../.server/square/refresh";
import prisma from "../db.server";
import { formatAbsoluteTime, priceInputValue } from "../lib/format";
import { RECONNECT_BEFORE_EDITING_ITEMS } from "../lib/constants";
import { SQUARE_ITEM_TYPE_OPTIONS } from "../lib/square-item-types";
import { ChipPickerField } from "../components/ChipPickerField";
import { RelativeTime } from "../components/RelativeTime";
import { SelectPopoverField } from "../components/SelectPopoverField";
import {
  SquareItemImportModal,
  useSquareItemImport,
} from "../components/SquareItemImport";
import { authenticate } from "../shopify.server";

type ItemRaw = CatalogObject;
type AttributeType = "STRING" | "NUMBER" | "BOOLEAN" | "SELECTION";

interface CustomAttributeField {
  key: string;
  name: string;
  description: string | null;
  type: AttributeType;
  value: string | boolean | string[];
  options: Array<{ value: string; label: string }>;
  multiple: boolean;
}

interface EditorVariation {
  id: string;
  name: string;
  sku: string;
  gtin: string;
  price: string;
  currency: string;
  unitName: string;
  pricingType: string | null;
  trackInventory: boolean;
  stockable: boolean;
  /** Non-editable name: it is derived from a Square option set. */
  fromOptionSet: boolean;
  optionSetLabel: string | null;
}

interface EditorForm {
  version: string;
  status: "ACTIVE" | "ARCHIVED";
  name: string;
  buyerFacingName: string;
  description: string;
  taxIds: string[];
  categoryIds: string[];
  modifierListIds: string[];
  presentAtAllLocations: boolean;
  locationIds: string[];
  variations: EditorVariation[];
  customAttributes: CustomAttributeField[];
}

function catalogObject(value: unknown): ItemRaw {
  return value as ItemRaw;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [
    ...new Set(values.filter((value): value is string => Boolean(value))),
  ];
}

function rawCustomAttributes(
  raw: ItemRaw,
): Record<string, NonNullable<ItemRaw["custom_attribute_values"]>[string]> {
  return raw.custom_attribute_values ?? {};
}

function customAttributeFields(
  raw: ItemRaw,
  definitions: CatalogObject[],
): CustomAttributeField[] {
  const values = rawCustomAttributes(raw);
  const fields: CustomAttributeField[] = [];
  const includedKeys = new Set<string>();

  for (const definition of definitions) {
    const data = definition.custom_attribute_definition_data;
    if (
      definition.type !== "CUSTOM_ATTRIBUTE_DEFINITION" ||
      !data?.key ||
      !data.name ||
      !data.allowed_object_types?.includes("ITEM") ||
      !(["STRING", "NUMBER", "BOOLEAN", "SELECTION"] as string[]).includes(
        data.type ?? "",
      )
    ) {
      continue;
    }
    const type = data.type as AttributeType;
    const valueEntry = Object.entries(values).find(
      ([key, value]) =>
        key === data.key ||
        value.custom_attribute_definition_id === definition.id,
    );
    const key = valueEntry?.[0] ?? data.key;
    const value = valueEntry?.[1];
    includedKeys.add(key);
    const options = (data.selection_config?.allowed_selections ?? [])
      .filter((option) => option.uid && option.name)
      .map((option) => ({ value: option.uid!, label: option.name! }));

    fields.push({
      key,
      name: data.name,
      description: data.description ?? null,
      type,
      value:
        type === "BOOLEAN"
          ? (value?.boolean_value ?? false)
          : type === "SELECTION"
            ? (value?.selection_uid_values ?? [])
            : type === "NUMBER"
              ? (value?.number_value ?? "")
              : (value?.string_value ?? ""),
      options,
      multiple: (data.selection_config?.max_allowed_selections ?? 1) > 1,
    });
  }

  // Preserve seller-visible values whose definition was not included in the
  // list response. Square embeds enough metadata to render the common types.
  for (const [key, value] of Object.entries(values)) {
    if (includedKeys.has(key)) continue;
    if (
      !(["STRING", "NUMBER", "BOOLEAN", "SELECTION"] as string[]).includes(
        value.type ?? "",
      )
    ) {
      continue;
    }
    const type = value.type as AttributeType;
    fields.push({
      key,
      name: value.name ?? key,
      description: null,
      type,
      value:
        type === "BOOLEAN"
          ? (value.boolean_value ?? false)
          : type === "SELECTION"
            ? (value.selection_uid_values ?? [])
            : type === "NUMBER"
              ? (value.number_value ?? "")
              : (value.string_value ?? ""),
      options: [],
      multiple: true,
    });
  }

  return fields.sort((a, b) => a.name.localeCompare(b.name));
}

function selectedModifierIds(
  itemData: NonNullable<ItemRaw["item_data"]>,
): string[] {
  return unique(
    (itemData.modifier_list_info ?? [])
      .filter((info) => info.enabled !== false)
      .map((info) => info.modifier_list_id),
  );
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const squareItemId = params.itemId;
  if (!squareItemId) throw new Response("Item not found", { status: 404 });

  const [item, locationRows, categoryRows, connection, productLink] =
    await Promise.all([
      prisma.squareItem.findUnique({
        where: { shop_squareItemId: { shop, squareItemId } },
        include: { variations: { orderBy: { ordinal: "asc" } } },
      }),
      prisma.squareLocation.findMany({
        where: { shop },
        orderBy: { name: "asc" },
      }),
      prisma.squareCategory.findMany({
        where: { shop },
        orderBy: { name: "asc" },
      }),
      getSquareConnection(shop),
      findProductLinkBySquareItem(shop, squareItemId),
    ]);
  if (!item) throw new Response("Item not found", { status: 404 });

  const raw = catalogObject(item.rawJson);
  const itemData = raw.item_data ?? {};
  const variationRawById = new Map(
    item.variations.map((variation) => [
      variation.squareVariationId,
      catalogObject(variation.rawJson),
    ]),
  );

  let relatedObjects: CatalogObject[] = [];
  let relatedDataError = false;
  try {
    relatedObjects = await listSquareCatalogObjects(
      shop,
      "TAX,MODIFIER_LIST,CUSTOM_ATTRIBUTE_DEFINITION,ITEM_OPTION",
      // No lease renewal on this merchant-facing read (no onPage); a merchant is
      // waiting on this loader, so the interactive budget, which refuses to sit
      // through a long Square backoff (P2-9.2).
      undefined,
      INTERACTIVE_SQUARE_CALL,
    );
  } catch (error) {
    relatedDataError = true;
    console.error(
      `Failed to load Square editor options for ${squareItemId}`,
      error,
    );
  }

  const optionNameById = new Map(
    relatedObjects
      .filter((object) => object.type === "ITEM_OPTION")
      .map((object) => [
        object.id,
        object.item_option_data?.display_name ??
          object.item_option_data?.name ??
          null,
      ]),
  );

  const variations: EditorVariation[] = item.variations.map((variation) => {
    const variationRaw = variationRawById.get(variation.squareVariationId);
    const data = variationRaw?.item_variation_data ?? {};
    const currency = variation.currency ?? item.currency ?? "USD";
    const optionValues = data.item_option_values ?? [];
    const optionSetNames = unique(
      optionValues.map((value) =>
        value.item_option_id
          ? optionNameById.get(value.item_option_id)
          : null,
      ),
    );
    return {
      fromOptionSet: optionValues.length > 0,
      optionSetLabel:
        optionSetNames.length > 0 ? optionSetNames.join(", ") : null,
      id: variation.squareVariationId,
      name: variation.name ?? "",
      sku: variation.sku ?? "",
      gtin: data.upc ?? "",
      price:
        variation.pricingType === "VARIABLE_PRICING"
          ? ""
          : priceInputValue(variation.priceCents, currency),
      currency,
      unitName: variation.unitName ?? "ea",
      pricingType: variation.pricingType,
      trackInventory:
        data.track_inventory === true ||
        data.location_overrides?.some(
          (override) => override.track_inventory === true,
        ) === true,
      stockable: variation.stockable,
    };
  });

  const trackedVariationIds = variations
    .filter((variation) => variation.trackInventory && variation.stockable)
    .map((variation) => variation.id);
  let inventoryBalances = new Map<
    string,
    Map<string, { available: number; committed: number; onHand: number }>
  >();
  let inventoryError = false;
  if (trackedVariationIds.length > 0) {
    try {
      inventoryBalances = await fetchInventoryBalancesByLocation(
        shop,
        trackedVariationIds,
      );
    } catch (error) {
      inventoryError = true;
      console.error(
        `Failed to load Square inventory balances for ${squareItemId}`,
        error,
      );
    }
  }

  const locationNameById = new Map(
    locationRows.map((location) => [location.squareLocationId, location.name]),
  );
  const inventoryLocationIds = item.presentAtAllLocations
    ? locationRows.map((location) => location.squareLocationId)
    : item.locationIds;
  const inventoryRows = unique(inventoryLocationIds).map((locationId) => {
    let available = 0;
    let committed = 0;
    let onHand = 0;
    for (const variationId of trackedVariationIds) {
      const balance = inventoryBalances.get(variationId)?.get(locationId);
      available += balance?.available ?? 0;
      committed += balance?.committed ?? 0;
      onHand += balance?.onHand ?? 0;
    }
    return {
      id: locationId,
      name: locationNameById.get(locationId) ?? locationId,
      tracked: trackedVariationIds.length > 0,
      available: inventoryError ? null : available,
      committed: inventoryError ? null : committed,
      onHand: inventoryError ? null : onHand,
    };
  });

  // Per-variation totals over the same locations as the Inventory section,
  // so the two tables never disagree. null renders as an em dash: untracked
  // variations and fetch failures both read as "no live count".
  const variationAvailable = Object.fromEntries(
    variations.map((variation) => {
      if (inventoryError || !trackedVariationIds.includes(variation.id)) {
        return [variation.id, null];
      }
      let total = 0;
      for (const locationId of unique(inventoryLocationIds)) {
        total +=
          inventoryBalances.get(variation.id)?.get(locationId)?.available ?? 0;
      }
      return [variation.id, total];
    }),
  ) as Record<string, number | null>;

  const taxes = relatedObjects
    .filter((object) => object.type === "TAX" && object.tax_data?.name)
    .map((object) => ({
      id: object.id,
      label: object.tax_data?.percentage
        ? `${object.tax_data.name} (${object.tax_data.percentage}%)`
        : object.tax_data!.name!,
      enabled: object.tax_data?.enabled !== false,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  for (const taxId of itemData.tax_ids ?? []) {
    if (!taxes.some((tax) => tax.id === taxId)) {
      taxes.push({ id: taxId, label: `Square tax ${taxId}`, enabled: false });
    }
  }

  const modifierLists = relatedObjects
    .filter(
      (object) =>
        object.type === "MODIFIER_LIST" && object.modifier_list_data?.name,
    )
    .map((object) => ({
      id: object.id,
      name: object.modifier_list_data!.name!,
      type: object.modifier_list_data?.modifier_type ?? "LIST",
      options: (object.modifier_list_data?.modifiers ?? [])
        .map((modifier) => modifier.modifier_data?.name)
        .filter((name): name is string => Boolean(name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const modifierListId of selectedModifierIds(itemData)) {
    if (!modifierLists.some((list) => list.id === modifierListId)) {
      modifierLists.push({
        id: modifierListId,
        name: `Square modifier list ${modifierListId}`,
        type: "LIST",
        options: [],
      });
    }
  }

  const selectedCategoryIds = unique([
    ...(itemData.categories ?? []).map((category) => category.id),
    itemData.reporting_category?.id,
  ]);
  const categories = categoryRows.map((category) => ({
    id: category.squareCategoryId,
    name: category.name,
  }));
  for (const categoryId of selectedCategoryIds) {
    if (!categories.some((category) => category.id === categoryId)) {
      categories.push({ id: categoryId, name: categoryId });
    }
  }

  const form: EditorForm = {
    version: item.version?.toString() ?? "",
    status: item.status === "ARCHIVED" ? "ARCHIVED" : "ACTIVE",
    name: item.name,
    buyerFacingName: itemData.buyer_facing_name ?? "",
    description: item.description ?? "",
    taxIds: itemData.tax_ids ?? [],
    categoryIds: selectedCategoryIds,
    modifierListIds: selectedModifierIds(itemData),
    presentAtAllLocations: item.presentAtAllLocations,
    locationIds: item.locationIds,
    variations,
    customAttributes: customAttributeFields(
      raw,
      relatedObjects.filter(
        (object) => object.type === "CUSTOM_ATTRIBUTE_DEFINITION",
      ),
    ),
  };

  return {
    item: {
      squareItemId: item.squareItemId,
      productType: item.itemType ?? "REGULAR",
      status: item.status,
      imageUrl: item.imageUrl,
      channels: itemData.channels ?? [],
      refreshError: item.refreshError,
      lastRefreshedAt: item.lastRefreshedAt.toISOString(),
      inShopify: Boolean(productLink),
    },
    form,
    locations: locationRows.map((location) => ({
      id: location.squareLocationId,
      name: location.name,
    })),
    categories,
    taxes,
    modifierLists,
    inventoryRows,
    inventoryError,
    variationAvailable,
    relatedDataError,
    canWriteCatalog: connection
      ? hasSquareScopes(connection.scopes, SQUARE_CATALOG_WRITE_SCOPES)
      : false,
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const squareItemId = params.itemId;
  if (!squareItemId) throw new Response("Item not found", { status: 404 });
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (intent === "import-preview" || intent === "import-item") {
    return handleSquareImportIntent(intent, {
      admin,
      shop: session.shop,
      squareItemId,
      uploadImage: formData.get("uploadImage") === "true",
    });
  }

  if (intent !== "save-item") return { error: "Unknown item action." };

  try {
    const rawEditor = formData.get("editor");
    if (typeof rawEditor !== "string") {
      throw new SquareItemValidationError("The item form is invalid.");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawEditor);
    } catch {
      throw new SquareItemValidationError("The item form is invalid.");
    }
    const editor = parseSquareItemUpdateInput(decoded);
    await updateSquareItem(session.shop, squareItemId, editor);
    clearComparisonContextCache(session.shop);

    let refreshWarning: string | null = null;
    try {
      await refreshSingleItem(session.shop, squareItemId);
    } catch (error) {
      refreshWarning =
        "Saved to Square, but the local cache could not be refreshed yet.";
      console.error(
        `Saved but failed to refresh Square item ${squareItemId}`,
        error,
      );
    }
    return { saved: true as const, refreshWarning };
  } catch (error) {
    if (
      error instanceof SquareItemValidationError ||
      error instanceof SquareItemChangedError
    ) {
      return { error: error.message };
    }
    if (error instanceof SquareCatalogWritePermissionError) {
      return { error: RECONNECT_BEFORE_EDITING_ITEMS };
    }
    if (error instanceof ItemNotFoundError) {
      throw new Response("Item not found", { status: 404 });
    }
    if (error instanceof SquareApiError) {
      return { error: squareApiErrorMessage(error) };
    }
    console.error(`Failed to save Square item ${squareItemId}`, error);
    return { error: "Could not save this item to Square. Try again." };
  }
};

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

function attributeInput(
  attribute: CustomAttributeField,
): SquareItemCustomAttributeUpdateInput {
  if (attribute.type === "BOOLEAN") {
    return {
      key: attribute.key,
      type: "BOOLEAN",
      value: Boolean(attribute.value),
    };
  }
  if (attribute.type === "SELECTION") {
    return {
      key: attribute.key,
      type: "SELECTION",
      value: Array.isArray(attribute.value) ? attribute.value : [],
    };
  }
  return {
    key: attribute.key,
    type: attribute.type,
    value: typeof attribute.value === "string" ? attribute.value : "",
  };
}

function editorInput(form: EditorForm): SquareItemUpdateInput {
  return {
    version: form.version,
    status: form.status,
    name: form.name,
    buyerFacingName: form.buyerFacingName,
    description: form.description,
    taxIds: form.taxIds,
    categoryIds: form.categoryIds,
    modifierListIds: form.modifierListIds,
    presentAtAllLocations: form.presentAtAllLocations,
    locationIds: form.locationIds,
    variations: form.variations.map((variation) => ({
      id: variation.id,
      name: variation.name,
      sku: variation.sku,
      gtin: variation.gtin,
      price: variation.price,
      currency: variation.currency,
    })),
    customAttributes: form.customAttributes.map(attributeInput),
  };
}

function quantity(value: number | null): string {
  if (value === null) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 5 }).format(
    value,
  );
}

// Hand-rolled inventory table mirroring the admin product page's: s-table
// owns its header band and cell typography, so it can't produce the white
// 12px-medium header, 13px body matching the footer link, or the grey
// rounded footer row the admin renders.
const INVENTORY_TABLE_STYLES = `
.inventory-card {
  border: var(--p-border-width-025, 1px) solid var(--p-color-border, rgba(227, 227, 227, 1));
  border-radius: var(--p-border-radius-300, 0.75rem);
  overflow: clip;
  margin-block-start: var(--p-space-300, 0.75rem);
}
.inventory-card table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--p-font-size-325, 0.8125rem);
}
.inventory-card th,
.inventory-card td {
  padding: var(--p-space-200, 0.5rem) var(--p-space-300, 0.75rem);
  text-align: start;
}
.inventory-card th {
  font-size: var(--p-font-size-300, 0.75rem);
  font-weight: var(--p-font-weight-medium, 550);
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
}
.inventory-card td {
  border-block-start: var(--p-border-width-025, 1px) solid var(--p-color-border, rgba(227, 227, 227, 1));
}
.inventory-card.scroll-x {
  overflow-x: auto;
}
.inventory-card th.price-col {
  width: 9.5rem;
}
.inventory-card .numeric {
  text-align: end;
  font-variant-numeric: tabular-nums;
}
.inventory-card tfoot td {
  background: var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1));
}
.inventory-card tfoot a {
  display: inline-flex;
  align-items: center;
  gap: var(--p-space-100, 0.25rem);
  color: var(--p-color-text-secondary, rgba(97, 97, 97, 1));
  --s-icon-color-26021: currentColor;
  text-decoration: underline;
}
.inventory-card tfoot a:hover {
  color: var(--p-color-text, rgba(48, 48, 48, 1));
}
`;

type MoneyCurrencyCode = NonNullable<
  ComponentProps<"s-money-field">["currencyCode"]
>;

function VariationPriceField({
  variation,
  onChange,
  label = "Price",
  labelHidden = false,
}: {
  variation: EditorVariation;
  onChange: (price: string) => void;
  label?: string;
  labelHidden?: boolean;
}) {
  const field = (
    <s-money-field
      label={label}
      {...(labelHidden
        ? { labelAccessibilityVisibility: "exclusive" as const }
        : {})}
      value={variation.price}
      min={0}
      currencyCode={variation.currency as MoneyCurrencyCode}
      placeholder="Variable"
      onInput={(event) => onChange(event.currentTarget.value)}
    />
  );
  // The unit only earns space when it isn't "each" — the common case
  // stays quiet instead of repeating "/ ea" on every row.
  if (!variation.unitName || variation.unitName === "ea") return field;
  return (
    <s-stack direction="inline" gap="small-400" alignItems="center">
      {field}
      <s-text color="subdued">/ {variation.unitName}</s-text>
    </s-stack>
  );
}

function VariationsSection({
  variations,
  availableById,
  onChange,
}: {
  variations: EditorVariation[];
  availableById: Record<string, number | null>;
  onChange: (id: string, patch: Partial<EditorVariation>) => void;
}) {
  if (variations.length === 1) {
    const variation = variations[0];
    return (
      <s-section heading="Variations">
        <s-stack direction="block" gap="base">
          {variation.fromOptionSet ? (
            <s-stack direction="inline" gap="small-400" alignItems="center">
              <s-text>{variation.name || "Regular"}</s-text>
              <s-icon
                type="info"
                color="subdued"
                size="small"
                interestFor="single-variation-option-set"
              />
              <s-tooltip id="single-variation-option-set">
                {variation.optionSetLabel
                  ? `Name comes from the ${variation.optionSetLabel} option set. Edit options in Square.`
                  : "Name comes from a Square option set. Edit options in Square."}
              </s-tooltip>
            </s-stack>
          ) : (
            <s-text-field
              label="Variation name"
              value={variation.name}
              placeholder="Regular"
              onInput={(event) =>
                onChange(variation.id, { name: event.currentTarget.value })
              }
            />
          )}
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-badge tone={variation.trackInventory ? "success" : "neutral"}>
              {variation.trackInventory
                ? "Inventory tracked"
                : "Inventory not tracked"}
            </s-badge>
            <s-text color="subdued">
              Sold by {variation.unitName || "each"}
            </s-text>
          </s-stack>
        </s-stack>
      </s-section>
    );
  }

  return (
    <s-section heading="Variations">
      <style>{INVENTORY_TABLE_STYLES}</style>
      <div className="inventory-card scroll-x">
        <table>
          <thead>
            <tr>
              <th scope="col">Variation</th>
              <th scope="col" className="price-col">
                Price
              </th>
              <th scope="col" className="numeric">
                Available
              </th>
              <th scope="col" className="numeric">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {variations.map((variation) => (
              <tr key={variation.id}>
                <td>
                  <s-stack direction="block" gap="small-500">
                    {variation.fromOptionSet ? (
                      <s-stack
                        direction="inline"
                        gap="small-400"
                        alignItems="center"
                      >
                        <s-text>{variation.name}</s-text>
                        <s-icon
                          type="info"
                          color="subdued"
                          size="small"
                          interestFor={`variation-option-set-${variation.id}`}
                        />
                        <s-tooltip id={`variation-option-set-${variation.id}`}>
                          {variation.optionSetLabel
                            ? `Name comes from the ${variation.optionSetLabel} option set. Edit options in Square.`
                            : "Name comes from a Square option set. Edit options in Square."}
                        </s-tooltip>
                      </s-stack>
                    ) : (
                      <s-text>{variation.name || "Regular"}</s-text>
                    )}
                    {variation.sku && (
                      <s-text color="subdued">{variation.sku}</s-text>
                    )}
                  </s-stack>
                </td>
                <td>
                  <VariationPriceField
                    label={`Price for ${variation.name || "variation"}`}
                    labelHidden
                    variation={variation}
                    onChange={(price) => onChange(variation.id, { price })}
                  />
                </td>
                <td className="numeric">
                  {quantity(availableById[variation.id] ?? null)}
                </td>
                <td className="numeric">
                  <s-button
                    icon="edit"
                    variant="tertiary"
                    accessibilityLabel={`Edit ${variation.name || "variation"}`}
                    commandFor={`variation-edit-${variation.id}`}
                    command="--toggle"
                  />
                  <s-popover id={`variation-edit-${variation.id}`}>
                    <s-box padding="small">
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "nowrap",
                          alignItems: "center",
                          gap: "0.5rem",
                        }}
                      >
                        {!variation.fromOptionSet && (
                          <div style={{ width: "10rem", flexShrink: 0 }}>
                            <s-text-field
                              label="Variation name"
                              labelAccessibilityVisibility="exclusive"
                              value={variation.name}
                              placeholder="Name"
                              onInput={(event) =>
                                onChange(variation.id, {
                                  name: event.currentTarget.value,
                                })
                              }
                            />
                          </div>
                        )}
                        <div style={{ width: "9rem", flexShrink: 0 }}>
                          <s-text-field
                            label="SKU"
                            labelAccessibilityVisibility="exclusive"
                            value={variation.sku}
                            placeholder="SKU"
                            onInput={(event) =>
                              onChange(variation.id, {
                                sku: event.currentTarget.value,
                              })
                            }
                          />
                        </div>
                        <div style={{ width: "9rem", flexShrink: 0 }}>
                          <s-text-field
                            label="GTIN"
                            labelAccessibilityVisibility="exclusive"
                            value={variation.gtin}
                            placeholder="GTIN"
                            onInput={(event) =>
                              onChange(variation.id, {
                                gtin: event.currentTarget.value,
                              })
                            }
                          />
                        </div>
                        <s-button
                          icon="check"
                          accessibilityLabel="Done"
                          commandFor={`variation-edit-${variation.id}`}
                          command="--hide"
                        />
                      </div>
                    </s-box>
                  </s-popover>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </s-section>
  );
}

function CustomAttributesSection({
  attributes,
  onChange,
}: {
  attributes: CustomAttributeField[];
  onChange: (key: string, value: string | boolean | string[]) => void;
}) {
  return (
    <s-section heading="Custom attributes">
      {attributes.length === 0 ? (
        <s-paragraph color="subdued">
          No item-level custom attributes are configured in Square.
        </s-paragraph>
      ) : (
        <s-stack direction="block" gap="base">
          {attributes.map((attribute) => {
            if (attribute.type === "BOOLEAN") {
              return (
                <s-checkbox
                  key={attribute.key}
                  label={attribute.name}
                  {...(attribute.value === true ? { checked: true } : {})}
                  onChange={(event) =>
                    onChange(attribute.key, event.currentTarget.checked)
                  }
                />
              );
            }
            if (
              attribute.type === "SELECTION" &&
              attribute.options.length > 0
            ) {
              return (
                <s-choice-list
                  key={attribute.key}
                  label={attribute.name}
                  name={`custom-${attribute.key}`}
                  multiple={attribute.multiple}
                  values={Array.isArray(attribute.value) ? attribute.value : []}
                  onChange={(event) =>
                    onChange(attribute.key, event.currentTarget.values)
                  }
                >
                  {attribute.options.map((option) => (
                    <s-choice key={option.value} value={option.value}>
                      {option.label}
                    </s-choice>
                  ))}
                </s-choice-list>
              );
            }
            if (attribute.type === "SELECTION") {
              return (
                <s-stack key={attribute.key} direction="block" gap="small-200">
                  <s-text>{attribute.name}</s-text>
                  <s-text color="subdued">
                    Selection options are unavailable right now. Existing values
                    will be preserved.
                  </s-text>
                </s-stack>
              );
            }
            return (
              <s-text-field
                key={attribute.key}
                label={attribute.name}
                value={
                  typeof attribute.value === "string" ? attribute.value : ""
                }
                onInput={(event) =>
                  onChange(attribute.key, event.currentTarget.value)
                }
              />
            );
          })}
        </s-stack>
      )}
    </s-section>
  );
}

export default function ItemDetail() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const [form, setForm] = useState<EditorForm>(data.form);

  useEffect(() => setForm(data.form), [data.form]);

  const actionError =
    fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const refreshWarning =
    fetcher.data && "refreshWarning" in fetcher.data
      ? fetcher.data.refreshWarning
      : null;
  useEffect(() => {
    if (fetcher.data && "saved" in fetcher.data) {
      shopify.toast.show("Item saved to Square");
    }
  }, [fetcher.data, shopify]);

  const initialSerialized = useMemo(
    () => JSON.stringify(data.form),
    [data.form],
  );
  const dirty = JSON.stringify(form) !== initialSerialized;
  const busy = fetcher.state !== "idle";
  const saving = busy && fetcher.formData?.get("intent") === "save-item";

  const updateVariation = (id: string, patch: Partial<EditorVariation>) =>
    setForm((current) => ({
      ...current,
      variations: current.variations.map((variation) =>
        variation.id === id ? { ...variation, ...patch } : variation,
      ),
    }));
  const updateAttribute = (key: string, value: string | boolean | string[]) =>
    setForm((current) => ({
      ...current,
      customAttributes: current.customAttributes.map((attribute) =>
        attribute.key === key ? { ...attribute, value } : attribute,
      ),
    }));

  const save = () =>
    fetcher.submit(
      { intent: "save-item", editor: JSON.stringify(editorInput(form)) },
      { method: "post" },
    );
  const discard = () => setForm(data.form);
  const squareDashboardUrl = `https://squareup.com/dashboard/items/library/${encodeURIComponent(data.item.squareItemId)}`;
  const importModalId = `square-item-import-${data.item.squareItemId}`;
  const importController = useSquareItemImport(
    { squareItemId: data.item.squareItemId, name: data.form.name },
    importModalId,
  );

  const singleVariation =
    form.variations.length === 1 ? form.variations[0] : null;
  const productTypeOptions = SQUARE_ITEM_TYPE_OPTIONS.some(
    (option) => option.value === data.item.productType,
  )
    ? SQUARE_ITEM_TYPE_OPTIONS
    : [
        ...SQUARE_ITEM_TYPE_OPTIONS,
        {
          value: data.item.productType,
          label: data.item.productType.replaceAll("_", " "),
        },
      ];

  const statusBadge =
    data.item.status === "ARCHIVED"
      ? { label: "Archived", tone: "neutral" as const }
      : { label: "Active", tone: "success" as const };
  const aside = (
    <>
      <s-section slot="aside" heading="Status">
        <SelectPopoverField
          popoverId="square-item-status"
          accessibilityLabel="Status"
          value={form.status}
          disabled={busy || !data.canWriteCatalog}
          options={[
            {
              value: "ACTIVE",
              label: "Active",
              description:
                "Visible in Square's item library and point of sale.",
            },
            {
              value: "ARCHIVED",
              label: "Archived",
              description:
                "Hidden from Square's item library and point of sale.",
            },
          ]}
          onChange={(status) => {
            if (status !== "ACTIVE" && status !== "ARCHIVED") {
              return;
            }
            setForm((current) => ({ ...current, status }));
          }}
        />
      </s-section>

      <s-section slot="aside" heading="Product organization">
        <s-stack direction="block" gap="base">
          <s-stack direction="block" gap="small-400">
            <s-stack direction="inline" gap="small-400" alignItems="center">
              <s-text>Item type</s-text>
              <s-icon
                type="info"
                color="subdued"
                size="small"
                interestFor="item-type-locked"
              />
              <s-tooltip id="item-type-locked">
                Square locks the item type after the item is created.
              </s-tooltip>
            </s-stack>
            <s-select
              label="Item type"
              labelAccessibilityVisibility="exclusive"
              value={data.item.productType}
              disabled
            >
              {productTypeOptions.map((option) => (
                <s-option key={option.value} value={option.value}>
                  {option.label}
                </s-option>
              ))}
            </s-select>
          </s-stack>
          {data.categories.length === 0 ? (
            <s-paragraph color="subdued">
              No categories are configured in Square.
            </s-paragraph>
          ) : (
            <ChipPickerField
              popoverId="item-categories-picker"
              label="Categories"
              addAccessibilityLabel="Add categories"
              emptyAddLabel="Add categories"
              values={form.categoryIds}
              options={data.categories.map((category) => ({
                value: category.id,
                label: category.name,
              }))}
              onChange={(categoryIds) =>
                setForm((current) => ({ ...current, categoryIds }))
              }
            />
          )}
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Locations and channels">
        <s-stack direction="block" gap="base">
          <s-choice-list
            label="Locations"
            name="location-mode"
            values={[form.presentAtAllLocations ? "all" : "selected"]}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                presentAtAllLocations: event.currentTarget.values[0] === "all",
              }))
            }
          >
            <s-choice value="all">All locations</s-choice>
            <s-choice value="selected">Selected locations</s-choice>
          </s-choice-list>
          {!form.presentAtAllLocations && data.locations.length > 0 && (
            <s-choice-list
              label="Available at"
              name="item-locations"
              multiple
              values={form.locationIds}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  locationIds: event.currentTarget.values,
                }))
              }
            >
              {data.locations.map((location) => (
                <s-choice key={location.id} value={location.id}>
                  {location.name}
                </s-choice>
              ))}
            </s-choice-list>
          )}
          <s-divider />
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text>Square channels</s-text>
            <s-badge tone="neutral">
              {data.item.channels.length === 0
                ? "None"
                : `${data.item.channels.length} connected`}
            </s-badge>
          </s-stack>
          <s-text color="subdued">
            Channel visibility is read-only in Square&rsquo;s API.
          </s-text>
        </s-stack>
      </s-section>
    </>
  );

  return (
    <s-page heading={form.name || "Edit Square item"}>
      <s-badge slot="accessory" tone={statusBadge.tone}>
        {statusBadge.label}
      </s-badge>
      <SaveBar open={dirty} discardConfirmation>
        <button
          variant="primary"
          disabled={busy || !form.name.trim() || !data.canWriteCatalog}
          loading={saving}
          onClick={save}
        >
          Save
        </button>
        <button disabled={busy} onClick={discard}>
          Discard
        </button>
      </SaveBar>
      <s-link slot="breadcrumb-actions" href="/app/square">
        Square Products
      </s-link>
      <s-button
        slot="secondary-actions"
        variant="secondary"
        commandFor="square-item-more-actions"
      >
        More actions
      </s-button>
      <s-menu id="square-item-more-actions" accessibilityLabel="More actions">
        {!data.item.inShopify && (
          <s-button
            icon="import"
            {...(busy || dirty ? { disabled: true } : {})}
            commandFor={importModalId}
            command="--show"
            onClick={importController.loadPreview}
          >
            Import to Shopify
          </s-button>
        )}
        <s-button
          icon="external"
          href={squareDashboardUrl}
          target="_blank"
          accessibilityLabel="Open this item in Square Dashboard"
        >
          Open in Square
        </s-button>
      </s-menu>

      {!data.item.inShopify && (
        <SquareItemImportModal
          item={{
            squareItemId: data.item.squareItemId,
            name: data.form.name,
          }}
          modalId={importModalId}
          controller={importController}
        />
      )}

      {aside}

      {!data.canWriteCatalog && (
        <s-banner tone="critical" heading="Reconnect Square to edit this item">
          This connection does not have catalog write access.
          <s-button slot="secondary-actions" href="/app">
            Go to connection
          </s-button>
        </s-banner>
      )}
      {actionError && <s-banner tone="critical">{actionError}</s-banner>}
      {refreshWarning && <s-banner tone="warning">{refreshWarning}</s-banner>}
      {data.item.refreshError && (
        <s-banner tone="critical">{data.item.refreshError}</s-banner>
      )}
      {data.relatedDataError && (
        <s-banner tone="warning">
          Taxes, modifiers, or custom attributes could not be refreshed.
          Existing selections are preserved.
        </s-banner>
      )}

      <s-section>
        {/* The s-query-container makes the field grids' @container values
            live — without it they silently never apply. */}
        <s-query-container>
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small-400" alignItems="center">
              <s-heading>Item details</s-heading>
              {!singleVariation && (
                <>
                  <s-icon
                    type="info"
                    color="subdued"
                    interestFor="item-details-variations"
                  />
                  <s-tooltip id="item-details-variations">
                    Prices, SKUs, and GTINs are managed per variation below.
                  </s-tooltip>
                </>
              )}
            </s-stack>
            <s-grid
              gridTemplateColumns="@container (inline-size <= 640px) 1fr, 1fr 1fr"
              gap="base"
            >
              <s-text-field
                label="Name"
                required
                value={form.name}
                onInput={(event) =>
                  setForm((current) => ({
                    ...current,
                    name: event.currentTarget.value,
                  }))
                }
              />
              <s-text-field
                label="Customer-facing name"
                value={form.buyerFacingName}
                placeholder={form.name}
                onInput={(event) =>
                  setForm((current) => ({
                    ...current,
                    buyerFacingName: event.currentTarget.value,
                  }))
                }
              />
            </s-grid>
            {singleVariation && (
              <s-grid
                gridTemplateColumns="@container (inline-size <= 640px) 1fr, 1fr 1fr 1fr"
                gap="base"
              >
                <VariationPriceField
                  variation={singleVariation}
                  onChange={(price) =>
                    updateVariation(singleVariation.id, { price })
                  }
                />
                <s-text-field
                  label="SKU"
                  value={singleVariation.sku}
                  onInput={(event) =>
                    updateVariation(singleVariation.id, {
                      sku: event.currentTarget.value,
                    })
                  }
                />
                <s-text-field
                  label="GTIN"
                  value={singleVariation.gtin}
                  placeholder="UPC, EAN or ISBN"
                  onInput={(event) =>
                    updateVariation(singleVariation.id, {
                      gtin: event.currentTarget.value,
                    })
                  }
                />
              </s-grid>
            )}
            <s-text-area
              label="Customer-facing description"
              rows={5}
              value={form.description}
              onInput={(event) =>
                setForm((current) => ({
                  ...current,
                  description: event.currentTarget.value,
                }))
              }
            />
            {data.item.imageUrl && (
              <s-stack direction="block" gap="small-400">
                <s-text>Media</s-text>
                <s-box
                  border="base"
                  borderRadius="base"
                  overflow="hidden"
                  inlineSize="140px"
                  blockSize="140px"
                  background="subdued"
                >
                  <s-image
                    objectFit="cover"
                    src={data.item.imageUrl}
                    alt={form.name || "Square item"}
                  />
                </s-box>
              </s-stack>
            )}
          </s-stack>
        </s-query-container>
      </s-section>

      <s-section heading="Taxes">
        {data.taxes.length === 0 ? (
          <s-paragraph color="subdued">
            No taxes are configured in Square. This item will remain
            non-taxable.
          </s-paragraph>
        ) : (
          <s-choice-list
            label="Apply taxes"
            name="item-taxes"
            multiple
            values={form.taxIds}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                taxIds: event.currentTarget.values,
              }))
            }
          >
            {data.taxes.map((tax) => (
              <s-choice key={tax.id} value={tax.id}>
                {tax.enabled ? tax.label : `${tax.label} · unavailable`}
              </s-choice>
            ))}
          </s-choice-list>
        )}
      </s-section>

      <s-section heading="Inventory">
        {data.inventoryError && (
          <s-banner tone="warning">
            Live committed and on-hand quantities could not be loaded.
          </s-banner>
        )}
        {data.inventoryRows.length === 0 ? (
          <>
            <s-paragraph color="subdued">
              This item is not assigned to a Square location.
            </s-paragraph>
            <s-link href={squareDashboardUrl} target="_blank">
              Manage inventory in Square
            </s-link>
          </>
        ) : (
          <>
            <style>{INVENTORY_TABLE_STYLES}</style>
            <div className="inventory-card">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Location</th>
                    <th scope="col" className="numeric">
                      Committed
                    </th>
                    <th scope="col" className="numeric">
                      Available
                    </th>
                    <th scope="col" className="numeric">
                      On hand
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.inventoryRows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.name}</td>
                      <td className="numeric">
                        {row.tracked ? quantity(row.committed) : "Not tracked"}
                      </td>
                      <td className="numeric">
                        {row.tracked ? quantity(row.available) : "—"}
                      </td>
                      <td className="numeric">
                        {row.tracked ? quantity(row.onHand) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={4}>
                      <a
                        href={squareDashboardUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Manage inventory in Square
                        <s-icon type="external" size="small" />
                      </a>
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </>
        )}
      </s-section>

      <VariationsSection
        variations={form.variations}
        availableById={data.variationAvailable}
        onChange={updateVariation}
      />

      <s-section heading="Modifiers">
        {data.modifierLists.length === 0 ? (
          <s-paragraph color="subdued">
            No modifier lists are configured in Square.
          </s-paragraph>
        ) : (
          <s-choice-list
            label="Modifier lists"
            name="item-modifiers"
            multiple
            values={form.modifierListIds}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                modifierListIds: event.currentTarget.values,
              }))
            }
          >
            {data.modifierLists.map((list) => (
              <s-choice key={list.id} value={list.id}>
                {list.options.length > 0
                  ? `${list.name} · ${list.options.slice(0, 3).join(", ")}${
                      list.options.length > 3
                        ? ` +${list.options.length - 3}`
                        : ""
                    }`
                  : list.name}
              </s-choice>
            ))}
          </s-choice-list>
        )}
      </s-section>

      <CustomAttributesSection
        attributes={form.customAttributes}
        onChange={updateAttribute}
      />

      <s-box paddingBlockStart="small-200">
        <s-text color="subdued">
          Last refreshed <RelativeTime iso={data.item.lastRefreshedAt} /> (
          {formatAbsoluteTime(data.item.lastRefreshedAt)})
        </s-text>
      </s-box>
    </s-page>
  );
}
