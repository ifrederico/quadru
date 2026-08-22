import { INTERACTIVE_SQUARE_CALL, type SquareCallOptions } from "./call";
import { squareFetch } from "./client";

interface CatalogListResponse {
  cursor?: string;
  objects?: CatalogObject[];
}

export interface CatalogObject {
  type: string;
  id: string;
  created_at?: string;
  // Square's last-modification timestamp for this object. Persisted as the
  // cached row's source revision alongside `version` (to-do.md P2-6.1) so a
  // payload carrying no version can still be ordered against what is already
  // cached. See app/.server/square/source-revision.ts.
  updated_at?: string;
  present_at_all_locations?: boolean;
  present_at_location_ids?: string[];
  absent_at_location_ids?: string[];
  is_deleted?: boolean;
  version?: number;
  // Dashboard-created custom attributes; each value embeds its display name.
  custom_attribute_values?: Record<
    string,
    {
      key?: string;
      name?: string;
      custom_attribute_definition_id?: string;
      type?: string;
      string_value?: string;
      number_value?: string;
      boolean_value?: boolean;
      selection_uid_values?: string[];
    }
  >;
  item_data?: {
    name?: string;
    buyer_facing_name?: string;
    description_html?: string;
    description_plaintext?: string;
    product_type?: string;
    is_taxable?: boolean;
    is_archived?: boolean;
    tax_ids?: string[];
    image_ids?: string[];
    categories?: Array<{ id: string }>;
    reporting_category?: { id: string };
    modifier_list_info?: Array<{
      modifier_list_id: string;
      enabled?: boolean;
      min_selected_modifiers?: number;
      max_selected_modifiers?: number;
      allow_quantities?: string;
      is_conversational?: string;
      hidden_from_customer_override?: string;
      modifier_overrides?: Array<Record<string, unknown>>;
      ordinal?: number;
    }>;
    channels?: string[];
    variations?: CatalogObject[];
    item_options?: Array<{ item_option_id?: string }>;
  };
  item_variation_data?: {
    item_id?: string;
    name?: string;
    sku?: string;
    upc?: string;
    ordinal?: number;
    pricing_type?: string;
    price_money?: { amount?: number | null; currency?: string }; // smallest currency unit (cents)
    track_inventory?: boolean;
    location_overrides?: Array<{
      location_id?: string;
      track_inventory?: boolean;
      sold_out?: boolean;
      sold_out_valid_until?: string;
    }>;
    sellable?: boolean;
    stockable?: boolean;
    measurement_unit_id?: string;
    channels?: string[];
    item_option_values?: Array<{
      item_option_id?: string;
      item_option_value_id?: string;
    }>;
  };
  image_data?: {
    url?: string;
  };
  category_data?: {
    name?: string;
    category_type?: string;
  };
  tax_data?: {
    name?: string;
    percentage?: string;
    enabled?: boolean;
    calculation_phase?: string;
    inclusion_type?: string;
  };
  modifier_list_data?: {
    name?: string;
    selection_type?: string;
    modifier_type?: string;
    allow_quantities?: boolean;
    min_selected_modifiers?: number;
    max_selected_modifiers?: number;
    text_required?: boolean;
    max_length?: number;
    modifiers?: CatalogObject[];
  };
  modifier_data?: {
    name?: string;
    price_money?: { amount?: number | null; currency?: string };
    on_by_default?: boolean;
    hidden_online?: boolean;
  };
  item_option_data?: {
    name?: string;
    display_name?: string;
    values?: CatalogObject[];
  };
  custom_attribute_definition_data?: {
    type?: string;
    name?: string;
    key?: string;
    description?: string;
    allowed_object_types?: string[];
    seller_visibility?: string;
    app_visibility?: string;
    number_config?: { precision?: number };
    selection_config?: {
      max_allowed_selections?: number;
      allowed_selections?: Array<{ uid?: string; name?: string }>;
    };
  };
  measurement_unit_data?: {
    measurement_unit?: {
      custom_unit?: { name?: string; abbreviation?: string };
      weight_unit?: string;
      volume_unit?: string;
      length_unit?: string;
      area_unit?: string;
      time_unit?: string;
      generic_unit?: string;
      type?: string;
    };
    precision?: number;
  };
}

// `onPage` (optional) runs after each page lands. The refresh engine renews its
// lease there, so pagination over a big catalog keeps proving liveness — and a
// caller that has lost its lease can throw from the callback to stop the walk
// instead of pulling pages nobody may write (to-do.md P2-7.2).
// `options` picks the deadline/retry budget (P2-9.2). Every page of the drain
// is a separate call under its own deadline, so a merchant-facing caller must
// pass its surface rather than inherit the background WORKER default.
export async function listSquareCatalogObjects(
  shop: string,
  types: string,
  onPage?: () => Promise<void>,
  options: SquareCallOptions = {},
): Promise<CatalogObject[]> {
  const objects: CatalogObject[] = [];
  let cursor: string | undefined;

  do {
    const params = new URLSearchParams({ types });
    if (cursor) params.set("cursor", cursor);
    const data = await squareFetch<CatalogListResponse>(
      shop,
      `/v2/catalog/list?${params.toString()}`,
      {},
      options,
    );
    objects.push(...(data.objects ?? []));
    cursor = data.cursor;
    await onPage?.();
  } while (cursor);

  return objects;
}

export interface SquareCategory {
  id: string;
  name: string;
}

export interface SquareTax {
  id: string;
  name: string;
  percentage: string | null;
  enabled: boolean;
}

// Live reads, used by the publish-to-Square flow to populate its category/tax
// pickers — small, uncached lists, unlike the full catalog which is mirrored
// into Postgres by the refresh engine.
export async function listSquareCategories(
  shop: string,
  options: SquareCallOptions = INTERACTIVE_SQUARE_CALL,
): Promise<SquareCategory[]> {
  const objects = await listSquareCatalogObjects(
    shop,
    "CATEGORY",
    undefined,
    options,
  );
  return objects
    .filter(
      (object) => object.type === "CATEGORY" && object.category_data?.name,
    )
    .map((object) => ({
      id: object.id,
      name: object.category_data!.name!,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function listSquareTaxes(
  shop: string,
  options: SquareCallOptions = INTERACTIVE_SQUARE_CALL,
): Promise<SquareTax[]> {
  const objects = await listSquareCatalogObjects(shop, "TAX", undefined, options);
  return objects
    .filter((object) => object.type === "TAX" && object.tax_data?.name)
    .map((object) => ({
      id: object.id,
      name: object.tax_data!.name!,
      percentage: object.tax_data?.percentage ?? null,
      enabled: object.tax_data?.enabled ?? false,
    }))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

// -----------------------------------------------------------------------
// SearchCatalogObjects — the delta-sync read path
// -----------------------------------------------------------------------

interface CatalogSearchResponse {
  cursor?: string;
  objects?: CatalogObject[];
  related_objects?: CatalogObject[];
  latest_time?: string;
}

export interface CatalogSearchResult {
  objects: CatalogObject[];
  // Square's own clock, to be stored and replayed as the next `begin_time`.
  // Null when the response carried none (nothing changed since begin_time),
  // in which case the caller must leave its watermark where it is.
  latestTime: string | null;
}

export interface CatalogSearchOptions {
  // Exclusive: objects whose timestamp equals beginTime are NOT returned.
  beginTime?: string | null;
  objectTypes: string[];
  includeDeleted?: boolean;
}

function searchBody(options: CatalogSearchOptions, cursor?: string) {
  return JSON.stringify({
    object_types: options.objectTypes,
    include_deleted_objects: options.includeDeleted ?? false,
    ...(options.beginTime ? { begin_time: options.beginTime } : {}),
    ...(cursor ? { cursor } : {}),
  });
}

// One request, no pagination: reads Square's catalog clock and nothing else.
//
// Do NOT implement this as searchCatalogObjects({ limit: 1 }) — that helper
// drains every page, and a limit of 1 means one page per catalog object, i.e.
// thousands of sequential requests for a large catalog. `limit` is not a
// "stop after N" knob; it's a page size.
export async function fetchCatalogLatestTime(
  shop: string,
): Promise<string | null> {
  const data = await squareFetch<CatalogSearchResponse>(
    shop,
    "/v2/catalog/search",
    { method: "POST", body: searchBody({ objectTypes: ["ITEM"] }) },
  );
  return data.latest_time ?? null;
}

// Unlike /v2/catalog/list this returns deleted objects (as `is_deleted` stubs)
// and a server-side `latest_time`, which is what makes incremental sync
// possible. Square's sync guide warns against polling /list for changes: the
// result set is the whole catalog and invites rate limiting.
//
// Drains every page — callers get the complete change set for their window.
//
// `latestTime` is taken from the FIRST page on purpose. A begin_time search
// paginated over a cursor is not a consistent snapshot — an object edited
// after we walked past its position is missed on this run. latest_time is
// monotonic across pages, so the first page's value is the earliest moment an
// interleaved edit could have landed. Storing that (rather than the last
// page's, which is later) means the next run re-scans the overlap and picks
// the edit up. Duplicates are harmless: every write is an idempotent upsert.
//
// `include_related_objects` is deliberately never set: every object type this
// is called with is already named in object_types, so a changed object always
// arrives in `objects`. Related objects would only add referenced-but-unchanged
// neighbours, which no caller reads — and the delta re-fetches what it needs
// through batchRetrieveCatalogObjects anyway.
// `onPage`: see listSquareCatalogObjects — the delta renews its lease there.
export async function searchCatalogObjects(
  shop: string,
  options: CatalogSearchOptions,
  onPage?: () => Promise<void>,
): Promise<CatalogSearchResult> {
  const objects: CatalogObject[] = [];
  let latestTime: string | null = null;
  let cursor: string | undefined;

  do {
    const data = await squareFetch<CatalogSearchResponse>(
      shop,
      "/v2/catalog/search",
      { method: "POST", body: searchBody(options, cursor) },
    );

    objects.push(...(data.objects ?? []));
    if (latestTime === null && data.latest_time) latestTime = data.latest_time;
    cursor = data.cursor;
    await onPage?.();
  } while (cursor);

  return { objects, latestTime };
}

// -----------------------------------------------------------------------
// BatchRetrieveCatalogObjects
// -----------------------------------------------------------------------

interface CatalogBatchRetrieveResponse {
  objects?: CatalogObject[];
  related_objects?: CatalogObject[];
}

// Square caps object_ids at 1000 per request.
const BATCH_RETRIEVE_CHUNK_SIZE = 1000;

// Re-reads whole items (with their nested variations, plus the images,
// categories and measurement units they reference) so a caller can rebuild a
// cached row from scratch rather than patching individual columns.
// `onPage`: see listSquareCatalogObjects — runs after each chunk.
export async function batchRetrieveCatalogObjects(
  shop: string,
  objectIds: string[],
  options: { includeRelated?: boolean } = {},
  onPage?: () => Promise<void>,
): Promise<{ objects: CatalogObject[]; relatedObjects: CatalogObject[] }> {
  const objects: CatalogObject[] = [];
  const relatedObjects: CatalogObject[] = [];
  if (objectIds.length === 0) return { objects, relatedObjects };

  for (let i = 0; i < objectIds.length; i += BATCH_RETRIEVE_CHUNK_SIZE) {
    const batch = objectIds.slice(i, i + BATCH_RETRIEVE_CHUNK_SIZE);
    const data = await squareFetch<CatalogBatchRetrieveResponse>(
      shop,
      "/v2/catalog/batch-retrieve",
      {
        method: "POST",
        body: JSON.stringify({
          object_ids: batch,
          include_related_objects: options.includeRelated ?? false,
        }),
      },
    );
    objects.push(...(data.objects ?? []));
    relatedObjects.push(...(data.related_objects ?? []));
    await onPage?.();
  }

  return { objects, relatedObjects };
}
