import { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { clearComparisonContextCache, normalizeSku } from "../catalog-compare";
import { tombstoneDeletedObjects } from "../catalog-links";
import { filterAutoRefreshEnabledShops } from "../shop-settings";
import {
  backgroundBillingDecision,
  type BackgroundBillingDecision,
} from "../shopify/background-billing";
import { rebuildSidekickSquareIndex } from "../sidekick-read-model";
import {
  SquareApiError,
  SquareNotConnectedError,
  getSquareConnection,
  squareFetch,
} from "./client";
import {
  batchRetrieveCatalogObjects,
  fetchCatalogLatestTime,
  listSquareCatalogObjects,
  searchCatalogObjects,
  type CatalogObject,
} from "./catalog";
import {
  fetchInventorySnapshot,
  type FetchedLocationCount,
  type InventoryFetchResult,
} from "./inventory";
import {
  listLocations,
  type SquareLocation as SquareLocationApi,
} from "./merchant";
import { logSquareReadModel, logStaleInventorySkip } from "./read-model-log";
import {
  asQuantityMap,
  asStampMap,
  isAtLeastAsNew,
  mergeLocationCounts,
  notNewerThan,
  sourceRevisionOf,
  type IncomingLocationCount,
  type SourceRevision,
} from "./source-revision";

// The refresh engine: pulls the full Square Item Library into the local
// cache (SquareItem/SquareVariation/SquareCategory/SquareLocation) or
// refreshes a single item after a webhook/manual nudge. Routes never call
// Square directly for catalog data — they read the cache and call in here to
// update it.

export class RefreshAlreadyRunningError extends Error {
  constructor(message = "A refresh is already running") {
    super(message);
    this.name = "RefreshAlreadyRunningError";
  }
}

// Thrown when a refresh discovers, part-way through, that it no longer holds
// the shop's refresh lease. Two ways that happens: it stopped renewing long
// enough for the lease to expire and a successor stole it, or the shop
// reconnected as a different Square merchant and wipeSquareCache dropped the
// lease row along with the cache. Either way the snapshot in memory is now
// worthless and must not be written.
class RefreshLockLostError extends Error {
  constructor() {
    super("The refresh lease was taken by another process");
    this.name = "RefreshLockLostError";
  }
}

export class ItemNotFoundError extends Error {
  constructor(squareItemId: string) {
    super(`Square item ${squareItemId} is not cached for this shop`);
    this.name = "ItemNotFoundError";
  }
}

// A RUNNING refresh older than this is presumed dead (server restart,
// unhandled crash) rather than actually in progress — but only when no live
// lease still backs it; see getLatestRefreshLog.
const STALE_RUNNING_MS = 20 * 60 * 1000;

// How long an acquired refresh lease is valid before a successor may steal it.
// Unlike the old fixed STALE_LOCK_MS age rule this is not a guess at how long a
// refresh takes: a live holder RENEWS after every provider page and every write
// batch, so the window only has to cover the longest gap between two renewals
// (one Square page, or one batch of item transactions) with room to spare for a
// slow provider or a busy database.
const REFRESH_LEASE_MS = 5 * 60 * 1000;

// Bounds how many per-item transactions run concurrently, so a multi-thousand
// item catalog never opens more concurrent transactions than the Postgres
// connection pool has connections for.
const ITEM_WRITE_CONCURRENCY = 8;

// Sizing for the per-item write transaction (writeItemRow). db.server.ts sets
// no `transactionOptions`, so Prisma's defaults apply: 2s to acquire a
// connection and 5s to commit. Both are too tight here once the item upsert
// joins the variation writes in one interactive transaction:
//   • timeout — a Square item may carry a few hundred variations, and an
//     interactive transaction issues them as sequential round trips. At the
//     tens-of-milliseconds RTT of a managed Postgres that alone can pass 5s,
//     and a P2028 there loses the whole item (and fails the refresh) for no
//     reason but clock.
//   • maxWait — ITEM_WRITE_CONCURRENCY of these run at once and each holds a
//     pool connection for its whole life, so the last starter can legitimately
//     queue behind the others.
// Deliberately generous, not unbounded: a transaction that genuinely wedges
// still gives its connection back rather than pinning the pool forever.
const ITEM_WRITE_TRANSACTION_OPTIONS = {
  maxWait: 15_000,
  timeout: 30_000,
} as const;

// -----------------------------------------------------------------------
// Refresh lease (to-do.md P2-7.2)
// -----------------------------------------------------------------------
//
// Same vocabulary as the webhook inbox worker's row lease (P1-2.3), applied to
// the one-per-shop refresh lock:
//
//  - ACQUIRE is ONE conditional statement. `INSERT ... ON CONFLICT (shop) DO
//    UPDATE ... WHERE "leaseUntil" <= now` either inserts (no row yet) or takes
//    over an expired lease, and returns nothing at all when a live lease holds
//    it. The old code deleted the stale row and then created a new one, so two
//    stealers could both delete and both create; there is no such window here.
//
//  - RENEW is guarded on (shop, ownerId, fencingToken): a holder that lost the
//    lease cannot extend it back, it can only learn that it lost. Renewal
//    happens after every provider page and every write batch, which is what
//    lets a legitimately long refresh keep the lease instead of being declared
//    dead by an age rule.
//
//  - FENCING: every acquisition mints a strictly larger `fencingToken`, and
//    EVERY catalog write of the holding refresh re-checks it inside the write's
//    own transaction (assertFencingTokenHeld). A stalled worker that comes back
//    to life after its successor took over therefore cannot land a single row —
//    not even the one it was mid-way through — because its transaction fails
//    the fence check before it writes.

/** A refresh lease this process currently holds. */
interface RefreshLease {
  shop: string;
  refreshLogId: string;
  /** Stable identity of this process, recorded as RefreshLock.ownerId. */
  ownerId: string;
  /** The token minted when this lease was acquired; monotonic per shop. */
  fencingToken: bigint;
}

// One id per boot. A restart mints a new one, so the dead process's lease is
// visibly someone else's and can never be renewed by accident — mirrors the
// inbox worker's DEFAULT_OWNER_ID.
const REFRESH_OWNER_ID = `refresh-${crypto.randomUUID()}`;

/** Take (or steal an expired) refresh lease for `logId` in a single statement.
 *  Returns null when a live lease already holds the shop. */
async function acquireRefreshLease(
  shop: string,
  logId: string,
): Promise<RefreshLease | null> {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + REFRESH_LEASE_MS);
  // Seeded from the wall clock rather than starting at 1, so the token stays
  // monotonic even across a row deletion (teardown/wipeSquareCache drop the row
  // on uninstall or a merchant change). GREATEST keeps it strictly increasing
  // if the clock ever moves backwards.
  const tokenFloor = BigInt(now.getTime());

  // `existing` is evaluated against the same snapshot as the INSERT, so it
  // reports the row as it was BEFORE this claim — that's how a steal learns
  // which RefreshLog it just superseded, without a second round trip.
  //
  // Every timestamp in this raw statement is anchored to UTC with
  // `AT TIME ZONE 'UTC'`, so the whole acquire is timezone-independent.
  // leaseUntil/lockedAt/heartbeatAt are `timestamp without time zone`, while the
  // bound Dates resolve as timestamptz. Left bare, Postgres would use the SESSION
  // timezone to bridge the two — coercing the written timestamptz to naive-LOCAL
  // on the way in, and casting the naive column to timestamptz on the way out —
  // so lease expiry would depend on the server's zone. On a non-UTC session a
  // crashed worker's expired lease then reads back at the session offset and is
  // judged still-valid for hours, blocking every subsequent refresh. Anchoring
  // both sides to UTC stores naive-UTC (matching how Prisma's own query builder
  // in renewRefreshLease/releaseRefreshLease writes DateTime) and compares
  // absolute instants, regardless of the session zone.
  const claimed = await prisma.$queryRaw<
    Array<{ fencingToken: bigint; stolenFromLogId: string | null }>
  >`
    WITH existing AS (
      SELECT "refreshLogId" AS "stolenFromLogId"
      FROM "RefreshLock"
      WHERE "shop" = ${shop}
    ),
    claimed AS (
      INSERT INTO "RefreshLock" (
        "shop", "refreshLogId", "ownerId", "fencingToken",
        "lockedAt", "leaseUntil", "heartbeatAt"
      )
      VALUES (
        ${shop}, ${logId}, ${REFRESH_OWNER_ID}, ${tokenFloor},
        ${now}::timestamptz AT TIME ZONE 'UTC',
        ${leaseUntil}::timestamptz AT TIME ZONE 'UTC',
        ${now}::timestamptz AT TIME ZONE 'UTC'
      )
      ON CONFLICT ("shop") DO UPDATE
      SET "refreshLogId" = EXCLUDED."refreshLogId",
          "ownerId" = EXCLUDED."ownerId",
          "fencingToken" = GREATEST(
            "RefreshLock"."fencingToken" + 1,
            EXCLUDED."fencingToken"
          ),
          "lockedAt" = EXCLUDED."lockedAt",
          "leaseUntil" = EXCLUDED."leaseUntil",
          "heartbeatAt" = EXCLUDED."heartbeatAt"
      WHERE ("RefreshLock"."leaseUntil" AT TIME ZONE 'UTC') <= ${now}
      RETURNING "fencingToken"
    )
    SELECT claimed."fencingToken", existing."stolenFromLogId"
    FROM claimed LEFT JOIN existing ON TRUE
  `;

  const won = claimed[0];
  if (!won) return null;

  // Whoever held the expired lease is not coming back (and if it does, the
  // fence stops it): close its log so the dashboard doesn't show a refresh
  // that RUNNING forever.
  if (won.stolenFromLogId && won.stolenFromLogId !== logId) {
    await prisma.refreshLog.updateMany({
      where: { id: won.stolenFromLogId, status: "RUNNING" },
      data: {
        status: "ERROR",
        completedAt: new Date(),
        errorMessage:
          "Refresh interrupted — it ran too long or the server restarted",
      },
    });
  }

  return {
    shop,
    refreshLogId: logId,
    ownerId: REFRESH_OWNER_ID,
    fencingToken: BigInt(won.fencingToken),
  };
}

/** Extend a held lease. False means it was stolen while we worked. */
async function renewRefreshLease(lease: RefreshLease): Promise<boolean> {
  const now = new Date();
  const { count } = await prisma.refreshLock.updateMany({
    where: {
      shop: lease.shop,
      ownerId: lease.ownerId,
      fencingToken: lease.fencingToken,
    },
    data: {
      leaseUntil: new Date(now.getTime() + REFRESH_LEASE_MS),
      heartbeatAt: now,
    },
  });
  return count === 1;
}

/** Renew at a phase boundary — between provider pages, before each write
 *  batch. Aborts the refresh the moment the lease is no longer ours, which is
 *  also what stops a long fetch from running on after a takeover. */
async function assertRefreshLeaseHeld(lease: RefreshLease): Promise<void> {
  if (!(await renewRefreshLease(lease))) throw new RefreshLockLostError();
}

/** The fence, checked INSIDE a write transaction. `FOR SHARE` holds the lease
 *  row against a concurrent steal until this transaction commits, so the check
 *  and the rows it guards land together — the check cannot go stale between
 *  passing and writing. Concurrent item writes of the SAME lease share the
 *  lock, so they don't serialize against each other. */
async function assertFencingTokenHeld(
  tx: Prisma.TransactionClient,
  lease: RefreshLease,
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ held: number }>>`
    SELECT 1 AS held
    FROM "RefreshLock"
    WHERE "shop" = ${lease.shop}
      AND "ownerId" = ${lease.ownerId}
      AND "fencingToken" = ${lease.fencingToken}
    FOR SHARE
  `;
  if (rows.length === 0) throw new RefreshLockLostError();
}

// The tombstone path (catalog-links) budgets 120s for its own transaction, so a
// fenced wrapper around it must not be tighter — a sweep that used to commit
// would otherwise start timing out.
const TOMBSTONE_WRITE_TRANSACTION_OPTIONS = {
  maxWait: 15_000,
  timeout: 120_000,
} as const;

/** Run `work` in a transaction that carries this refresh's fencing token.
 *  `lease` is null for writes that hold no lease (the single-item refresh),
 *  which then run exactly as they did before. */
async function fencedWrite<T>(
  lease: RefreshLease | null,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  options: { maxWait: number; timeout: number } = ITEM_WRITE_TRANSACTION_OPTIONS,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    if (lease) await assertFencingTokenHeld(tx, lease);
    return work(tx);
  }, options);
}

/** Free the lease without deleting the row — the row carries the monotonic
 *  fencing token, so it must outlive the refresh. Guarded on our own token so
 *  a run whose lease was stolen cannot release its successor's. */
async function releaseRefreshLease(lease: RefreshLease): Promise<void> {
  await prisma.refreshLock
    .updateMany({
      where: {
        shop: lease.shop,
        ownerId: lease.ownerId,
        fencingToken: lease.fencingToken,
      },
      data: {
        refreshLogId: null,
        ownerId: null,
        // Immediately acquirable by the next refresh.
        leaseUntil: new Date(0),
      },
    })
    .catch(() => {});
}

/** Republish the Sidekick Square index after a refresh wrote the cache.
 *
 *  `verifiedAt` is only for callers that just confirmed the WHOLE catalog
 *  against Square, and it is the instant they STARTED reading it, never the
 *  instant this call lands: a full pull takes minutes, and dating the
 *  confirmation from the end of it would claim freshness for a window in which
 *  nothing was checked. The single-item refresh and the post-delete repair pass
 *  none, even though `dataAt` defaults for them: proving one item says nothing
 *  about the rest of the catalog. See rebuildSidekickSquareIndex for what the
 *  index does with each clock. */
async function refreshSidekickSquareReadModel(
  shop: string,
  dataAt = new Date(),
  complete?: boolean,
  verifiedAt?: Date,
): Promise<void> {
  try {
    await rebuildSidekickSquareIndex(shop, dataAt, complete, verifiedAt);
  } catch (error) {
    // The Square cache is still authoritative and the refresh itself remains
    // successful. Sidekick will expose the older snapshot as stale until the
    // next refresh repairs this derived index.
    console.error(`Sidekick Square index write failed for ${shop}`, error);
  }
}

// -----------------------------------------------------------------------
// Measurement unit labels
// -----------------------------------------------------------------------

const UNIT_LABELS: Record<string, string> = {
  IMPERIAL_POUND: "lb",
  IMPERIAL_WEIGHT_OUNCE: "oz",
  KILOGRAM: "kg",
  GRAM: "g",
  LITER: "L",
  MILLILITER: "mL",
  GALLON: "gal",
  FLUID_OUNCE: "fl oz",
  METER: "m",
  CENTIMETER: "cm",
  INCH: "in",
  FOOT: "ft",
  GENERIC_UNIT: "unit",
};

function humanizeUnitEnum(value: string): string {
  return value.toLowerCase().replace(/_/g, " ");
}

function resolveUnitLabel(
  unitData: CatalogObject["measurement_unit_data"] | undefined,
): string | null {
  const unit = unitData?.measurement_unit;
  if (!unit) return null;
  if (unit.custom_unit) {
    return unit.custom_unit.name ?? unit.custom_unit.abbreviation ?? null;
  }
  const enumValue =
    unit.weight_unit ??
    unit.volume_unit ??
    unit.length_unit ??
    unit.area_unit ??
    unit.time_unit ??
    unit.generic_unit;
  if (!enumValue) return null;
  return UNIT_LABELS[enumValue] ?? humanizeUnitEnum(enumValue);
}

// Square's documented default for CatalogMeasurementUnit.precision when the
// field is omitted from the response. Square's reference says of `precision`:
// "An integer between 0 and 5 that represents the maximum number of positions
// allowed after the decimal in quantities measured with this unit." with
// "Default: 3". An omitted precision therefore permits THREE decimal places —
// it is the most fraction-permissive common case, not whole-unit tracking.
const SQUARE_DEFAULT_UNIT_PRECISION = 3;

// The decimal places the measurement unit permits. > 0 means Square allows a
// fractional count Shopify's integer stock can't hold, so the sync engine
// rejects the variation as UNSUPPORTED_FRACTIONAL_INVENTORY (to-do.md P1-5.1).
// A present unit whose precision Square omitted takes Square's documented
// default of 3 — assuming 0 here would silently classify a fraction-capable
// unit as safe, which is the one mistake this guard exists to prevent. Only a
// variation with NO measurement unit at all stays null (integer-safe).
function resolveUnitPrecision(
  unitData: CatalogObject["measurement_unit_data"] | undefined,
): number | null {
  if (!unitData?.measurement_unit) return null;
  const precision = unitData.precision;
  return typeof precision === "number" && Number.isFinite(precision)
    ? precision
    : SQUARE_DEFAULT_UNIT_PRECISION;
}

// -----------------------------------------------------------------------
// Plain rows — what actually gets written to Prisma, built with zero DB
// access so a mid-fetch failure never touches the cache.
// -----------------------------------------------------------------------

interface VariationRow extends SourceRevision {
  squareVariationId: string;
  squareItemId: string;
  name: string | null;
  sku: string | null;
  ordinal: number;
  pricingType: string | null;
  priceCents: number | null;
  currency: string | null;
  measurementUnitId: string | null;
  unitName: string | null;
  measurementPrecision: number | null;
  sellable: boolean;
  stockable: boolean;
  // Per-location IN_STOCK counts from THIS snapshot, with Square's
  // calculated_at for each. null means Square tracks no inventory for the
  // variation (not stockable), which clears the cached map outright. For a
  // stockable variation the snapshot is authoritative across all locations, so
  // a cached location missing here is cleared — but only if its stored
  // watermark predates `inventoryFetchedAt` (to-do.md P2-6.1).
  inventoryCounts: Map<string, FetchedLocationCount> | null;
  inventoryFetchedAt: Date;
  rawJson: CatalogObject;
}

interface ItemRow extends SourceRevision {
  shop: string;
  squareItemId: string;
  name: string;
  description: string | null;
  itemType: string | null;
  status: string;
  categorySquareId: string | null;
  categoryName: string | null;
  imageUrl: string | null;
  presentAtAllLocations: boolean;
  locationIds: string[];
  soldByText: string | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  hasVariablePrice: boolean;
  currency: string | null;
  // The lowest normalized SKU across the item's variations; null when none
  // has one. See buildItemRow.
  skuMin: string | null;
  variationCount: number;
  rawJson: CatalogObject;
  variations: VariationRow[];
}

interface CatalogMaps {
  imageUrlById: Map<string, string>;
  categoryById: Map<string, CatalogObject>;
  unitById: Map<string, CatalogObject>;
}

function buildMapsFromObjects(objects: CatalogObject[]): {
  maps: CatalogMaps;
  categoryObjects: CatalogObject[];
  itemObjects: CatalogObject[];
} {
  const maps: CatalogMaps = {
    imageUrlById: new Map(),
    categoryById: new Map(),
    unitById: new Map(),
  };
  const categoryObjects: CatalogObject[] = [];
  const itemObjects: CatalogObject[] = [];

  for (const object of objects) {
    if (object.type === "IMAGE" && object.image_data?.url) {
      maps.imageUrlById.set(object.id, object.image_data.url);
    } else if (object.type === "CATEGORY") {
      maps.categoryById.set(object.id, object);
      categoryObjects.push(object);
    } else if (object.type === "MEASUREMENT_UNIT") {
      maps.unitById.set(object.id, object);
    } else if (object.type === "ITEM" && object.item_data) {
      itemObjects.push(object);
    }
    // ITEM_VARIATION objects never appear top-level here — they arrive
    // nested inside item_data.variations.
  }

  return { maps, categoryObjects, itemObjects };
}

function stockableVariationIdsOf(item: CatalogObject): string[] {
  return (item.item_data?.variations ?? [])
    .filter(
      (variation) =>
        variation.type === "ITEM_VARIATION" &&
        variation.item_variation_data?.stockable !== false,
    )
    .map((variation) => variation.id);
}

// Pure transform: one Square ITEM catalog object (+ resolved reference maps
// + already-fetched inventory) -> the plain row shape written to Prisma.
// Shared by the full refresh and the single-item refresh so both stay in
// sync on pricing/unit/category derivation rules.
function buildItemRow(
  shop: string,
  item: CatalogObject,
  maps: CatalogMaps,
  inventory: InventoryFetchResult,
): ItemRow {
  const inventoryByVariation = inventory.byVariation;
  const itemData = item.item_data ?? {};
  const variationObjects = (itemData.variations ?? []).filter(
    (variation) => variation.type === "ITEM_VARIATION",
  );

  const variations: VariationRow[] = variationObjects.map((variation) => {
    const vd = variation.item_variation_data ?? {};
    const stockable = vd.stockable !== false;
    const sellable = vd.sellable !== false;
    const unitData = vd.measurement_unit_id
      ? maps.unitById.get(vd.measurement_unit_id)?.measurement_unit_data
      : undefined;
    const unitName = vd.measurement_unit_id ? resolveUnitLabel(unitData) : null;
    // A variation that names a measurement unit is fraction-capable until the
    // unit proves otherwise. When the referenced MEASUREMENT_UNIT object never
    // arrived in the catalog pages (unitData undefined) we cannot read its
    // precision, so fall back to Square's documented default rather than the
    // null that means "no unit at all" — null is read as integer-safe.
    const measurementPrecision = vd.measurement_unit_id
      ? (resolveUnitPrecision(unitData) ?? SQUARE_DEFAULT_UNIT_PRECISION)
      : null;
    return {
      squareVariationId: variation.id,
      squareItemId: item.id,
      name: vd.name ?? null,
      sku: vd.sku ?? null,
      ordinal: vd.ordinal ?? 0,
      pricingType: vd.pricing_type ?? null,
      priceCents: vd.price_money?.amount ?? null,
      currency: vd.price_money?.currency ?? null,
      measurementUnitId: vd.measurement_unit_id ?? null,
      unitName,
      measurementPrecision,
      sellable,
      stockable,
      // A non-stockable variation has no inventory at all; null (rather than an
      // empty map) is what clears the cached entry outright.
      inventoryCounts: stockable
        ? (inventoryByVariation.get(variation.id) ?? new Map())
        : null,
      inventoryFetchedAt: inventory.fetchedAt,
      ...sourceRevisionOf(variation),
      rawJson: variation,
    };
  });

  const distinctUnitNames = new Set(
    variations.map((v) => v.unitName).filter((n): n is string => Boolean(n)),
  );
  const soldByText =
    distinctUnitNames.size === 0
      ? "Each"
      : distinctUnitNames.size === 1
        ? [...distinctUnitNames][0]
        : "Mixed";

  let priceMinCents: number | null = null;
  let priceMaxCents: number | null = null;
  let hasVariablePrice = false;
  let currency: string | null = null;
  // The lowest normalized SKU across the item's variations (see normalizeSku
  // in catalog-compare.ts). Computed here, not in a follow-up sweep like
  // locationsLabel: unlike a location name, a SKU needs no other catalog
  // object resolved, so the plain row builder already has everything it needs.
  let skuMin: string | null = null;
  for (const variation of variations) {
    if (!currency && variation.currency) currency = variation.currency;
    const normalizedSku = normalizeSku(variation.sku);
    // localeCompare, not code-unit `<`: the column is ORDER BYed under the
    // database's text collation, and the migration backfill picked its MIN
    // the same way, so selection and ordering agree on punctuation.
    if (
      normalizedSku !== null &&
      (skuMin === null || normalizedSku.localeCompare(skuMin) < 0)
    ) {
      skuMin = normalizedSku;
    }
    if (variation.pricingType === "VARIABLE_PRICING") {
      hasVariablePrice = true;
      continue;
    }
    if (
      variation.pricingType === "FIXED_PRICING" &&
      variation.priceCents != null
    ) {
      priceMinCents =
        priceMinCents === null
          ? variation.priceCents
          : Math.min(priceMinCents, variation.priceCents);
      priceMaxCents =
        priceMaxCents === null
          ? variation.priceCents
          : Math.max(priceMaxCents, variation.priceCents);
    }
  }

  const categoryId =
    itemData.reporting_category?.id ?? itemData.categories?.[0]?.id ?? null;
  const categoryName = categoryId
    ? (maps.categoryById.get(categoryId)?.category_data?.name ?? null)
    : null;
  const imageUrl =
    itemData.image_ids
      ?.map((id) => maps.imageUrlById.get(id))
      .find((url): url is string => Boolean(url)) ?? null;

  return {
    shop,
    squareItemId: item.id,
    name: itemData.name ?? "(unnamed item)",
    // Prefer the plaintext variant — `description` renders as text in the UI,
    // and description_html would show literal tags.
    description: itemData.description_plaintext ?? null,
    itemType: itemData.product_type ?? null,
    status: itemData.is_archived ? "ARCHIVED" : "ACTIVE",
    categorySquareId: categoryId,
    categoryName,
    imageUrl,
    presentAtAllLocations: item.present_at_all_locations ?? false,
    locationIds: item.present_at_location_ids ?? [],
    soldByText,
    priceMinCents,
    priceMaxCents,
    hasVariablePrice,
    currency,
    skuMin,
    variationCount: variations.length,
    ...sourceRevisionOf(item),
    rawJson: item,
    variations,
  };
}

// -----------------------------------------------------------------------
// Phase 1 — fetch (zero DB writes)
// -----------------------------------------------------------------------

interface CatalogSnapshot {
  locations: SquareLocationApi[];
  categoryObjects: CatalogObject[];
  items: ItemRow[];
  variationsFetched: number;
  inventoryCounts: number;
}

// `onPage` runs after every provider page; the full refresh renews its lease
// there, so a snapshot that takes many minutes proves liveness as it goes
// instead of relying on a fixed age window (P2-7.2).
async function fetchCatalogSnapshot(
  shop: string,
  onPage?: () => Promise<void>,
): Promise<CatalogSnapshot> {
  const locations = await listLocations(shop);

  // One paginated pass over everything the item list needs. Referenced
  // objects (images/categories/units) can land on a later page than the
  // items that reference them, so every map is built over the complete list
  // before any item is resolved — never resolve while paginating.
  const objects = await listSquareCatalogObjects(
    shop,
    "ITEM,IMAGE,CATEGORY,MEASUREMENT_UNIT",
    onPage,
  );
  const { maps, categoryObjects, itemObjects } = buildMapsFromObjects(objects);

  const stockableVariationIds = itemObjects.flatMap(stockableVariationIdsOf);
  const inventorySnapshot = await fetchInventorySnapshot(
    shop,
    stockableVariationIds,
    onPage,
  );

  const items = itemObjects.map((item) =>
    buildItemRow(shop, item, maps, inventorySnapshot),
  );
  const variationsFetched = items.reduce(
    (total, item) => total + item.variations.length,
    0,
  );
  const inventoryCounts = countInventoryEntries(inventorySnapshot);

  return {
    locations,
    categoryObjects,
    items,
    variationsFetched,
    inventoryCounts,
  };
}

// -----------------------------------------------------------------------
// Phase 2 — write (chunked; each item lands in its own transaction)
// -----------------------------------------------------------------------

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as unknown as Prisma.InputJsonValue;
}

// Resolves the inventory half of a variation write: what THIS snapshot saw,
// merged onto what is cached, keeping whichever side Square calculated later
// for each location independently (to-do.md P2-6.1).
//
// The snapshot is authoritative across all locations for a stockable variation,
// so a cached location it did not return has to be cleared — but the clear is
// only newer than a cached location whose watermark predates the moment we
// asked Square. The full refresh's fetch takes minutes; without that comparison
// it would delete a location an inventory webhook legitimately added while it
// was still paginating.
function resolveVariationInventory(
  variation: VariationRow,
  prior: { inventory: unknown; inventoryCalculatedAt: unknown } | undefined,
): { inventory: Prisma.InputJsonValue | typeof Prisma.DbNull;
     inventoryTotal: number | null;
     inventoryCalculatedAt: Prisma.InputJsonValue | typeof Prisma.DbNull;
     staleLocationIds: string[] } {
  // Not stockable: Square tracks no inventory for it, and there is no count to
  // order against. Clear the cached entry outright, as this path always has.
  if (variation.inventoryCounts === null) {
    return {
      inventory: Prisma.DbNull,
      inventoryTotal: null,
      inventoryCalculatedAt: Prisma.DbNull,
      staleLocationIds: [],
    };
  }

  const incoming = new Map<string, IncomingLocationCount>();
  for (const [locationId, count] of variation.inventoryCounts) {
    incoming.set(locationId, {
      quantity: count.quantity,
      // A count Square returned without a calculated_at is still known to be no
      // older than the moment we asked for it.
      calculatedAt: count.calculatedAt ?? variation.inventoryFetchedAt,
    });
  }
  const storedInventory = asQuantityMap(prior?.inventory);
  for (const locationId of Object.keys(storedInventory ?? {})) {
    if (incoming.has(locationId)) continue;
    incoming.set(locationId, {
      quantity: null,
      calculatedAt: variation.inventoryFetchedAt,
    });
  }

  const merged = mergeLocationCounts(
    {
      inventory: storedInventory,
      inventoryCalculatedAt: asStampMap(prior?.inventoryCalculatedAt),
    },
    incoming,
  );
  return {
    inventory: merged.inventory ?? Prisma.DbNull,
    inventoryTotal: merged.inventoryTotal,
    inventoryCalculatedAt: merged.inventoryCalculatedAt ?? Prisma.DbNull,
    staleLocationIds: merged.staleLocationIds,
  };
}

// Upserts one item + its variations, deleting variations no longer present.
// ALL of it runs in ONE interactive transaction opened by fencedWrite (P2-7.1):
// the variation rows need the item's generated `id`, and an interactive
// transaction is the only way to read that id and keep writing on the same
// connection. A failure at any point rolls the whole item back to its previous
// COMPLETE generation — stale but internally consistent — instead of leaving the
// parent row on a new revision while its variation set is still the old one.
//
// Every write inside that transaction is REVISION-GUARDED (to-do.md P2-6.1): a
// row is overwritten only while its stored Square revision is at or behind the
// one this snapshot carries, with the comparison living in the UPDATE's own
// WHERE so the check and the write are one atomic statement. Arrival order proves
// nothing — the full refresh's fetch takes minutes, refreshSingleItem holds no
// lock, and the durable inbox replays deliveries — so without the guard an older
// snapshot landing second would quietly overwrite fresher truth. A stale skip
// short-circuits the write; it does not disturb the lease.
// `syncStamp`: pass the current full-refresh RefreshLog id from the full
// refresh, or the item's existing syncStamp (unchanged) from a single-item
// refresh — a single-item touch-up must not shield the item from the next
// full-refresh sweep.
// `lease`: when the write belongs to a leased refresh, the transaction opens by
// checking the fencing token, so a refresh whose lease was stolen cannot write
// this item behind its successor's back (P2-7.2). Null for the single-item
// refresh, which takes no lease.
async function writeItemRow(
  shop: string,
  item: ItemRow,
  syncStamp: string | null,
  lease: RefreshLease | null = null,
): Promise<void> {
  const shared = {
    name: item.name,
    description: item.description,
    itemType: item.itemType,
    status: item.status,
    categorySquareId: item.categorySquareId,
    categoryName: item.categoryName,
    imageUrl: item.imageUrl,
    presentAtAllLocations: item.presentAtAllLocations,
    locationIds: item.locationIds,
    soldByText: item.soldByText,
    priceMinCents: item.priceMinCents,
    priceMaxCents: item.priceMaxCents,
    hasVariablePrice: item.hasVariablePrice,
    currency: item.currency,
    skuMin: item.skuMin,
    variationCount: item.variationCount,
    version: item.version,
    sourceUpdatedAt: item.sourceUpdatedAt,
    rawJson: toJson(item.rawJson),
    refreshError: null,
    lastRefreshedAt: new Date(),
    syncStamp,
  };

  const keepIds = item.variations.map((v) => v.squareVariationId);

  try {
    // ONE interactive transaction (P2-7.1). fencedWrite opens it by re-checking
    // the fencing token (assertFencingTokenHeld, FOR SHARE on the lease row), so
    // a refresh whose lease was stolen cannot land any part of this item behind
    // its successor's back. Inside it, every write is ALSO revision-guarded
    // (P2-6.1): the fence proves "I still own the refresh", the source-revision
    // predicate in each WHERE proves "this row isn't already newer than my
    // snapshot", and the two coexist. A stale-revision skip returns early —
    // committing a no-op transaction — rather than throwing, so it never fights
    // the lease.
    await fencedWrite(lease, async (tx) => {
      const existingItem = await tx.squareItem.findUnique({
        where: { shop_squareItemId: { shop, squareItemId: item.squareItemId } },
        select: { id: true, version: true, sourceUpdatedAt: true },
      });

      let itemRowId: string;
      if (existingItem) {
        const applied = await tx.squareItem.updateMany({
          where: {
            shop,
            squareItemId: item.squareItemId,
            ...notNewerThan(item),
          },
          data: shared,
        });
        if (applied.count === 0) {
          // A newer revision of this item is already cached. Dropping the write
          // is the whole point — and it also drops this snapshot's variations,
          // which is correct: the writer that got there first wrote its own.
          logSquareReadModel({
            outcome: "stale-item-skipped",
            shop,
            squareItemId: item.squareItemId,
            storedVersion: existingItem.version?.toString() ?? null,
            incomingVersion: item.version?.toString() ?? null,
            storedUpdatedAt: existingItem.sourceUpdatedAt?.toISOString() ?? null,
            incomingUpdatedAt: item.sourceUpdatedAt?.toISOString() ?? null,
          });
          return;
        }
        itemRowId = existingItem.id;
      } else {
        // First sighting per the read above — but even inside this transaction a
        // concurrent writer (another refresh, refreshSingleItem, or the durable
        // inbox) may have committed this row, possibly at a NEWER revision,
        // between the read and the write. The two first-sightings do NOT
        // necessarily carry equally fresh data — an empty cache during a
        // connect-time full refresh races the product-edit webhooks flowing in —
        // so overwriting unconditionally would defeat the P2-6.1 guard. The
        // create-branch is therefore create-or-nothing (`update: {}` never
        // touches a concurrent insert) and the revision guard is applied as its
        // own atomic statement, exactly as the existing-row branch above does.
        const created = await tx.squareItem.upsert({
          where: {
            shop_squareItemId: { shop, squareItemId: item.squareItemId },
          },
          create: { shop, squareItemId: item.squareItemId, ...shared },
          update: {},
        });
        itemRowId = created.id;
        const applied = await tx.squareItem.updateMany({
          where: {
            shop,
            squareItemId: item.squareItemId,
            ...notNewerThan(item),
          },
          data: shared,
        });
        if (applied.count === 0) {
          // The guard refused our columns. Either we just created the row at our
          // own revision (Postgres applies an equal revision, so count would be
          // 1) or a concurrent writer inserted a STRICTLY newer one. Re-read to
          // tell them apart; only a strictly-newer winner means we lost the race
          // and must drop this snapshot's variations too — the winner wrote its
          // own.
          const winner = await tx.squareItem.findUnique({
            where: {
              shop_squareItemId: { shop, squareItemId: item.squareItemId },
            },
            select: { version: true, sourceUpdatedAt: true },
          });
          if (winner && !isAtLeastAsNew(winner, item)) {
            logSquareReadModel({
              outcome: "stale-item-skipped",
              shop,
              squareItemId: item.squareItemId,
              storedVersion: winner.version?.toString() ?? null,
              incomingVersion: item.version?.toString() ?? null,
              storedUpdatedAt: winner.sourceUpdatedAt?.toISOString() ?? null,
              incomingUpdatedAt: item.sourceUpdatedAt?.toISOString() ?? null,
            });
            return;
          }
        }
      }

      // Read the cached variations once, for two purposes: deciding create-vs-
      // guarded-update, and merging inventory per location. The catalog columns
      // are still guarded atomically in the UPDATE below — this read only
      // chooses the statement shape.
      const priorVariations =
        keepIds.length === 0
          ? []
          : await tx.squareVariation.findMany({
              where: { shop, squareVariationId: { in: keepIds } },
              select: {
                squareVariationId: true,
                inventory: true,
                inventoryCalculatedAt: true,
              },
            });
      const priorById = new Map(
        priorVariations.map((row) => [row.squareVariationId, row]),
      );

      for (const variation of item.variations) {
        const prior = priorById.get(variation.squareVariationId);
        const inventory = resolveVariationInventory(variation, prior);
        if (inventory.staleLocationIds.length > 0) {
          logStaleInventorySkip({
            shop,
            squareVariationId: variation.squareVariationId,
            locationIds: inventory.staleLocationIds,
          });
        }
        const sharedVariation = {
          itemId: itemRowId,
          squareItemId: item.squareItemId,
          name: variation.name,
          sku: variation.sku,
          ordinal: variation.ordinal,
          pricingType: variation.pricingType,
          priceCents: variation.priceCents,
          currency: variation.currency,
          measurementUnitId: variation.measurementUnitId,
          unitName: variation.unitName,
          measurementPrecision: variation.measurementPrecision,
          sellable: variation.sellable,
          stockable: variation.stockable,
          version: variation.version,
          sourceUpdatedAt: variation.sourceUpdatedAt,
          inventory: inventory.inventory,
          inventoryTotal: inventory.inventoryTotal,
          inventoryCalculatedAt: inventory.inventoryCalculatedAt,
          rawJson: toJson(variation.rawJson),
        };
        if (!prior) {
          // First sighting — but a concurrent writer may already have inserted
          // this variation (possibly newer) since the priorVariations read
          // above. Create-or-nothing (`update: {}`) never overwrites that
          // insert; the guarded update then applies our columns only while
          // stored <= us, so the P2-6.1 revision guard covers this path too.
          await tx.squareVariation.upsert({
            where: {
              shop_squareVariationId: {
                shop,
                squareVariationId: variation.squareVariationId,
              },
            },
            create: {
              shop,
              squareVariationId: variation.squareVariationId,
              ...sharedVariation,
            },
            update: {},
          });
        }
        await tx.squareVariation.updateMany({
          where: {
            shop,
            squareVariationId: variation.squareVariationId,
            ...notNewerThan(variation),
          },
          data: sharedVariation,
        });
      }

      // `shop` is redundant next to `itemId` (an item belongs to one shop) and
      // kept anyway: every shop-owned mutation in this codebase carries its
      // shop, so a future refactor of the id can't silently widen the blast
      // radius past this shop's rows.
      await tx.squareVariation.deleteMany({
        where: {
          shop,
          itemId: itemRowId,
          squareVariationId: { notIn: keepIds },
        },
      });
    });
  } catch (error) {
    // The enclosing refresh logs the shop and fails the run; only this frame
    // knows WHICH item wedged, which is what an operator needs when the cause
    // is a P2028 on one pathological item rather than the catalog at large.
    console.error(
      `Square item write failed for ${shop} item ${item.squareItemId}`,
      error,
    );
    throw error;
  }
}

// The category row shape, in one place — the full refresh and the delta's
// rename fast path both write it.
function categoryName(category: CatalogObject): string {
  return category.category_data?.name ?? "(unnamed category)";
}

// Writes one category row inside the caller's `tx` — the caller owns the
// transaction (and therefore the fence check that opens it). Every write is
// revision-guarded (P2-6.1). Returns false when a NEWER revision of the category
// is already cached, so the caller can skip the item-wide categoryName fan-out
// that would otherwise re-denormalize the stale name onto every referencing item.
async function upsertCategoryRow(
  tx: Prisma.TransactionClient,
  shop: string,
  category: CatalogObject,
  logId: string,
): Promise<boolean> {
  const revision = sourceRevisionOf(category);
  const shared = {
    name: categoryName(category),
    version: revision.version,
    sourceUpdatedAt: revision.sourceUpdatedAt,
    rawJson: toJson(category),
    syncStamp: logId,
  };
  const applied = await tx.squareCategory.updateMany({
    where: {
      shop,
      squareCategoryId: category.id,
      ...notNewerThan(revision),
    },
    data: shared,
  });
  if (applied.count > 0) return true;

  // Either the row doesn't exist yet or it is newer than us — one read tells
  // them apart. Same "guarded update, re-read the winner on 0" shape the
  // provider-operation ledger uses.
  const existing = await tx.squareCategory.findUnique({
    where: { shop_squareCategoryId: { shop, squareCategoryId: category.id } },
    select: { version: true, sourceUpdatedAt: true },
  });
  if (existing) {
    logSquareReadModel({
      outcome: "stale-category-skipped",
      shop,
      squareCategoryId: category.id,
      storedVersion: existing.version?.toString() ?? null,
      incomingVersion: revision.version?.toString() ?? null,
    });
    return false;
  }

  // First sighting per the read above — but a concurrent writer may have
  // inserted this category (possibly newer) in the meantime. Create-or-nothing
  // (`update: {}`) never overwrites that insert; the guarded update then settles
  // our name only while stored <= us, so the P2-6.1 guard covers this path too.
  await tx.squareCategory.upsert({
    where: { shop_squareCategoryId: { shop, squareCategoryId: category.id } },
    create: { shop, squareCategoryId: category.id, ...shared },
    update: {},
  });
  const settled = await tx.squareCategory.updateMany({
    where: { shop, squareCategoryId: category.id, ...notNewerThan(revision) },
    data: shared,
  });
  if (settled.count > 0) return true;

  // The guard refused our columns. Either we just created the row at our own
  // revision (Postgres applies an equal revision, so count would be 1) or a
  // concurrent writer inserted a STRICTLY newer one. Re-read to be sure before
  // skipping the item-wide categoryName fan-out that would re-denormalize a
  // stale name.
  const winner = await tx.squareCategory.findUnique({
    where: { shop_squareCategoryId: { shop, squareCategoryId: category.id } },
    select: { version: true, sourceUpdatedAt: true },
  });
  if (winner && !isAtLeastAsNew(winner, revision)) {
    logSquareReadModel({
      outcome: "stale-category-skipped",
      shop,
      squareCategoryId: category.id,
      storedVersion: winner.version?.toString() ?? null,
      incomingVersion: revision.version?.toString() ?? null,
    });
    return false;
  }
  return true;
}

// Categories/locations per fenced transaction. Small enough that one wedged
// transaction loses little work, large enough that a catalog with hundreds of
// categories doesn't pay a round trip per row.
const CATALOG_METADATA_WRITE_BATCH = 50;

// Writes items a bounded batch at a time, RENEWING the lease between batches.
// A long full refresh keeps the lease exactly by making progress; one whose
// lease was stolen or wiped mid-write stops here instead of interleaving its
// stale snapshot with the winner's writes. Each item write re-checks the
// fencing token inside its own transaction, so nothing lands in the gap
// between this renewal and the write itself.
async function writeItemRows(
  shop: string,
  rows: ItemRow[],
  lease: RefreshLease,
): Promise<void> {
  for (let i = 0; i < rows.length; i += ITEM_WRITE_CONCURRENCY) {
    await assertRefreshLeaseHeld(lease);
    const slice = rows.slice(i, i + ITEM_WRITE_CONCURRENCY);
    await Promise.all(
      slice.map((item) =>
        writeItemRow(shop, item, lease.refreshLogId, lease),
      ),
    );
  }
}

function countInventoryEntries(inventory: InventoryFetchResult): number {
  let total = 0;
  for (const byLocation of inventory.byVariation.values())
    total += byLocation.size;
  return total;
}

async function writeCatalogSnapshot(
  shop: string,
  lease: RefreshLease,
  snapshot: CatalogSnapshot,
): Promise<void> {
  const logId = lease.refreshLogId;

  for (
    let i = 0;
    i < snapshot.locations.length;
    i += CATALOG_METADATA_WRITE_BATCH
  ) {
    await assertRefreshLeaseHeld(lease);
    const batch = snapshot.locations.slice(
      i,
      i + CATALOG_METADATA_WRITE_BATCH,
    );
    await fencedWrite(lease, async (tx) => {
      for (const location of batch) {
        const shared = {
          name: location.name,
          status: location.status,
          rawJson: toJson(location),
          syncStamp: logId,
        };
        await tx.squareLocation.upsert({
          where: {
            shop_squareLocationId: { shop, squareLocationId: location.id },
          },
          create: { shop, squareLocationId: location.id, ...shared },
          update: shared,
        });
      }
    });
  }

  for (
    let i = 0;
    i < snapshot.categoryObjects.length;
    i += CATALOG_METADATA_WRITE_BATCH
  ) {
    await assertRefreshLeaseHeld(lease);
    const batch = snapshot.categoryObjects.slice(
      i,
      i + CATALOG_METADATA_WRITE_BATCH,
    );
    await fencedWrite(lease, async (tx) => {
      for (const category of batch) {
        await upsertCategoryRow(tx, shop, category, logId);
      }
    });
  }

  await writeItemRows(shop, snapshot.items, lease);
}

// -----------------------------------------------------------------------
// Phase 3 — sweep (only reached if every write above succeeded)
// -----------------------------------------------------------------------

// `runStartedAt` is captured before the (minutes-long) snapshot fetch; see
// runFullRefresh. Only rows last written BEFORE that instant may be concluded
// absent from Square.
async function sweepStale(
  shop: string,
  lease: RefreshLease,
  runStartedAt: Date,
): Promise<number> {
  const logId = lease.refreshLogId;
  const staleWhere = {
    shop,
    OR: [{ syncStamp: null }, { syncStamp: { not: logId } }],
  };
  // "Stale" (not stamped by this run) is NOT on its own proof that Square
  // deleted the item, and the tombstone this feeds is PERMANENT — it flips an
  // ACTIVE ProductLink to TARGET_DELETED, which stops inventory syncing until
  // the merchant repairs it by hand. Two ways a perfectly healthy item lands in
  // the unfiltered stale set, both while this run's snapshot fetch is still in
  // flight (it takes minutes) and neither prevented by the refresh lock, which
  // refreshSingleItem does not take:
  //   1. a product exported to Square mid-fetch — publishProductToSquare
  //      records an ACTIVE EXPORT link and refreshSingleItem(trustUncached)
  //      seeds the cache row with syncStamp null. The item is real; it just
  //      post-dates the snapshot.
  //   2. a per-item save or bulk edit that lands after writeCatalogSnapshot
  //      stamped that item — writeItemRow deliberately rewrites the row with
  //      the stamp it read earlier (possibly the previous run's), un-stamping it.
  // So the tombstone set is narrowed to rows untouched since this run began:
  // `lastRefreshedAt` is set by every writer of SquareItem, so a row written by
  // a concurrent path always post-dates runStartedAt and is left alone. It is
  // simply re-evaluated by the NEXT full refresh, which either stamps it (still
  // in Square) or sweeps it then (really gone) — the self-healing the cache
  // delete always had. A false negative costs one refresh cycle; a false
  // positive costs the merchant a silently desynced product.
  //
  // The whole sweep runs in ONE fenced transaction: it is the most destructive
  // write in the engine (permanent tombstones), so it must be impossible for a
  // refresh that lost its lease to land any part of it — and impossible to land
  // half of it.
  return fencedWrite(lease, async (tx) => {
    const staleItems = await tx.squareItem.findMany({
      where: { ...staleWhere, lastRefreshedAt: { lt: runStartedAt } },
      select: { squareItemId: true },
    });
    const { cacheItemsDeleted } = await tombstoneDeletedObjects(
      {
        shop,
        platform: "SQUARE",
        objectIds: staleItems.map((item) => item.squareItemId),
        reason: "Square full refresh: item absent from latest catalog snapshot",
      },
      tx,
    );
    // Categories and locations carry no identity link, so their sweep stays the
    // plain stamp comparison: a wrongly-deleted row self-heals on the next
    // refresh instead of leaving a permanent mark.
    await tx.squareCategory.deleteMany({ where: staleWhere });
    await tx.squareLocation.deleteMany({ where: staleWhere });
    return cacheItemsDeleted;
  }, TOMBSTONE_WRITE_TRANSACTION_OPTIONS);
}

// -----------------------------------------------------------------------
// Error messages
// -----------------------------------------------------------------------

function toPlainMessage(error: unknown): string {
  if (error instanceof SquareNotConnectedError) return error.message;
  if (error instanceof RefreshLockLostError) {
    // Nothing went wrong for the merchant: a newer refresh took over, and its
    // own log row is the one that reports the outcome. Don't say "try again".
    return "Superseded by a newer refresh";
  }
  if (error instanceof SquareApiError) {
    return `Square couldn't be reached right now (status ${error.status}). Please try again in a few minutes.`;
  }
  return "The refresh failed unexpectedly. Please try again.";
}

// -----------------------------------------------------------------------
// Full refresh
// -----------------------------------------------------------------------

// Runs all three phases. Never called directly by routes — only from
// startFullRefresh's detached promise. Throws on failure; the lock is
// always released via `finally`, but marking the RefreshLog as ERROR is the
// caller's job (it also needs to log the raw error) — see startFullRefresh.
// Reads Square's clock so a later delta has a `begin_time` that isn't ours.
// /v2/catalog/list — what the full refresh actually pulls from — returns no
// latest_time, so we spend one search request to get one. Deliberately read
// BEFORE the long list-pagination: anything edited while the full refresh runs
// then has updated_at > baseline and is picked up by the first delta. Reading
// it after would silently swallow those edits.
async function readCatalogWatermark(shop: string): Promise<Date | null> {
  const latestTime = await fetchCatalogLatestTime(shop);
  return latestTime ? new Date(latestTime) : null;
}

async function runFullRefresh(lease: RefreshLease): Promise<void> {
  const shop = lease.shop;
  const logId = lease.refreshLogId;
  try {
    // Read BEFORE the watermark and the long snapshot pull: the sweep uses it
    // as the cutoff for "this row was written by someone else while we were
    // fetching, so its missing stamp proves nothing" (see sweepStale). Taking
    // it early only ever makes the sweep more conservative.
    const runStartedAt = new Date();
    const watermark = await readCatalogWatermark(shop);
    // Every provider page renews the lease, so a slow Square extends the claim
    // instead of expiring it — and a fetch that outlives a takeover stops on
    // the spot rather than pulling a snapshot nobody may write.
    const snapshot = await fetchCatalogSnapshot(shop, () =>
      assertRefreshLeaseHeld(lease),
    );

    // The fetch above can take minutes. Renew before the first write, so this
    // snapshot's right to overwrite the cache is proven rather than assumed.
    // writeItemRows renews between batches and every write carries the fence.
    await assertRefreshLeaseHeld(lease);
    await writeCatalogSnapshot(shop, lease, snapshot);

    // The sweep deletes every row this run didn't stamp. Running it without the
    // lease would delete rows a concurrent delta legitimately wrote.
    await assertRefreshLeaseHeld(lease);
    const itemsDeleted = await sweepStale(shop, lease, runStartedAt);
    await syncLocationsLabels(shop);

    // Only after every write landed. A watermark advanced past a failed run
    // would make the next delta skip everything that run should have written.
    if (watermark) {
      await prisma.squareConnection.updateMany({
        where: { shop },
        data: { catalogSyncedAt: watermark },
      });
    }

    await prisma.refreshLog.update({
      where: { id: logId },
      data: {
        status: "SUCCESS",
        completedAt: new Date(),
        itemsFetched: snapshot.items.length,
        variationsFetched: snapshot.variationsFetched,
        categoriesFetched: snapshot.categoryObjects.length,
        locationsFetched: snapshot.locations.length,
        inventoryCounts: snapshot.inventoryCounts,
        itemsDeleted,
      },
    });
    // `runStartedAt` is the verification instant, not `new Date()`. Everything
    // published above was read from Square at or after that moment, so it is
    // the earliest time the index can honestly claim to have matched Square,
    // and it is the same choice the Shopify half makes (catalog-rebuild-job
    // stamps shopifySweptAt from a snapshotAt taken before its crawl). The
    // watermark stays the DATA clock: it is Square's latest_time, which dates
    // the newest catalog edit rather than this run, and on a catalog nobody has
    // touched it does not move at all.
    await refreshSidekickSquareReadModel(
      shop,
      watermark ?? new Date(),
      true,
      runStartedAt,
    );
    // The refresh just rewrote the Square side; a comparison context cached
    // before it (e.g. the Home load that kicked it off) is now wrong — on a
    // fresh install it would keep reporting zero Square items right next to
    // the "N items fetched" success line.
    clearComparisonContextCache(shop);
  } finally {
    await releaseRefreshLease(lease);
  }
}

async function markLogError(
  logId: string,
  errorMessage: string,
): Promise<void> {
  await prisma.refreshLog
    .update({
      where: { id: logId },
      data: { status: "ERROR", completedAt: new Date(), errorMessage },
    })
    .catch(() => {});
}

// -----------------------------------------------------------------------
// Refresh start/finish lifecycle — shared by every entry point
// -----------------------------------------------------------------------
//
// Every refresh starts identically: write a RUNNING RefreshLog, take the
// per-shop lease keyed on that log, and handle the two ways that can fail. That
// block used to be hand-copied into all four entry points (startFullRefresh,
// beginDeltaRefresh, runDeltaRefreshToCompletion, runFullRefreshToCompletion),
// and the copies drifted on exactly the branch that matters: three of them
// DELETED the redundant log row on contention while startFullRefresh marked it
// ERROR. getLatestRefreshLog picks the NEWEST startedAt, so a merchant pressing
// "Refresh now" while a background delta held the lease wrote the newest row as
// a failure and Home showed the critical "last refresh failed" banner for a
// refresh that was merely redundant.
//
// The callers genuinely differ in only three ways, and only those three stay
// with the callers: what they return, whether they detach the run or await it,
// and whether contention is worth raising (startFullRefresh, the merchant's
// button) or a silent skip (everything background).

/** Outcome of claiming the right to run a refresh. `started` carries the lease
 *  and the log row the caller must finish; the other two are already fully
 *  recorded (contention leaves no trace, an error is on the log row). */
type RefreshRunStart =
  | { status: "started"; lease: RefreshLease; logId: string }
  | { status: "contended" }
  | { status: "error"; error: unknown };

async function openRefreshRun(
  shop: string,
  type: "FULL" | "DELTA",
): Promise<RefreshRunStart> {
  const log = await prisma.refreshLog.create({
    data: { shop, type, status: "RUNNING" },
  });

  // The lease is shared by FULL and DELTA. They must never overlap: a full
  // refresh is snapshot-then-sweep, so a delta inserting a newly-created item
  // between those two steps would have that item swept straight back out — its
  // syncStamp wouldn't match the full's log id.
  let lease: RefreshLease | null;
  try {
    lease = await acquireRefreshLease(shop, log.id);
  } catch (error) {
    // Something unexpected (e.g. a DB blip) — don't leave the log stuck
    // RUNNING for up to 20 minutes waiting on the lazy sweep.
    await markLogError(log.id, toPlainMessage(error));
    return { status: "error", error };
  }
  if (!lease) {
    // Contention is NOT a failure. The refresh already holding the lease is
    // doing this one's work: deltas are cumulative from the stored watermark,
    // so dropping this one loses nothing, and the no-baseline FULL escalation
    // contends mostly with the connect-time full refresh it would duplicate.
    //
    // So DELETE the redundant row rather than marking it ERROR. This is the one
    // contention policy for the whole module, in one place, because the copy
    // that had it wrong put a false "Needs attention" banner in front of the
    // merchant — see the note above.
    await prisma.refreshLog.delete({ where: { id: log.id } }).catch(() => {});
    return { status: "contended" };
  }

  return { status: "started", lease, logId: log.id };
}

/** The other end of the lifecycle: a run that threw owes the merchant a
 *  plain-English RefreshLog message and owes the next refresh its lease back,
 *  exactly once, whichever phase threw. `label` only shapes the server log
 *  line. */
async function failRefreshRun(
  lease: RefreshLease,
  label: "full" | "delta",
  error: unknown,
): Promise<void> {
  console.error(`Square ${label} refresh failed for shop ${lease.shop}`, error);
  await markLogError(lease.refreshLogId, toPlainMessage(error));
  await releaseRefreshLease(lease);
}

export async function startFullRefresh(
  shop: string,
): Promise<{ refreshLogId: string }> {
  const start = await openRefreshRun(shop, "FULL");
  // Merchant-initiated, so both failures are raised rather than swallowed: this
  // is what the "Refresh now" button calls, and the routes turn
  // RefreshAlreadyRunningError into an info banner (app._index.tsx,
  // app.square.tsx). Deliberately NOT gated on connection.authFailedAt the way
  // the background paths are — a merchant may press Refresh precisely to retry
  // a connection they believe they have just fixed, and a button press owes
  // them an answer, not a silent no-op.
  if (start.status === "contended") throw new RefreshAlreadyRunningError();
  if (start.status === "error") throw start.error;
  const { lease, logId } = start;

  // Fire-and-forget: this is a long-lived Node server, so a detached promise
  // is fine (no @vercel/functions waitUntil needed). Errors are handled out
  // here rather than in runFullRefresh so the RefreshLog message and the lease
  // release both happen exactly once regardless of which phase threw.
  void runFullRefresh(lease).catch((error) =>
    failRefreshRun(lease, "full", error),
  );

  return { refreshLogId: logId };
}

// -----------------------------------------------------------------------
// Delta refresh — incremental sync from Square's `latest_time` watermark
// -----------------------------------------------------------------------

// ITEM alone is not enough. buildItemRow denormalizes data from other catalog
// objects onto the cached rows — categoryName from CATEGORY, imageUrl from
// IMAGE, unitName/soldByText from MEASUREMENT_UNIT — and editing one of those
// does NOT bump the referencing item's version. Ask for all five and work
// backwards to the items each one touches.
const DELTA_OBJECT_TYPES = [
  "ITEM",
  "ITEM_VARIATION",
  "CATEGORY",
  "IMAGE",
  "MEASUREMENT_UNIT",
];

interface DeltaCounts {
  itemsWritten: number;
  variationsWritten: number;
  categoriesWritten: number;
  inventoryCounts: number;
  itemsDeleted: number;
}

// Every way a cached item row can be invalidated by a change to some *other*
// object. Reads our own cache to walk the reference backwards, because Square
// only tells us which object changed, never who pointed at it.
async function collectAffectedItemIds(
  shop: string,
  objects: CatalogObject[],
): Promise<Set<string>> {
  const affected = new Set<string>();
  const changedUnitIds: string[] = [];
  const changedImageIds: string[] = [];
  const changedVariationIds: string[] = [];

  for (const object of objects) {
    if (object.type === "ITEM") {
      if (!object.is_deleted) affected.add(object.id);
    } else if (object.type === "ITEM_VARIATION") {
      changedVariationIds.push(object.id);
      // A live variation names its parent directly; a deleted one is a bare
      // stub, handled by the cache lookup below.
      const parentId = object.item_variation_data?.item_id;
      if (parentId) affected.add(parentId);
    } else if (object.type === "MEASUREMENT_UNIT") {
      // Deleted units count too. Deleting a unit doesn't bump the referencing
      // item's version, so if we skip it the item keeps a unitName (and a
      // soldByText derived from it) for a unit that no longer exists.
      changedUnitIds.push(object.id);
    } else if (object.type === "IMAGE") {
      // Likewise: a deleted image leaves items pointing at a dead URL.
      changedImageIds.push(object.id);
    }
  }

  // A deleted variation comes back with no item_variation_data, and a variation
  // moved from item A to item B names only B. Our cache is the only record of
  // the old parent, and it is the one whose row is now wrong.
  if (changedVariationIds.length > 0) {
    const rows = await prisma.squareVariation.findMany({
      where: { shop, squareVariationId: { in: changedVariationIds } },
      select: { squareItemId: true },
    });
    for (const row of rows) affected.add(row.squareItemId);
  }

  if (changedUnitIds.length > 0) {
    const rows = await prisma.squareVariation.findMany({
      where: { shop, measurementUnitId: { in: changedUnitIds } },
      select: { squareItemId: true },
    });
    for (const row of rows) affected.add(row.squareItemId);
  }

  if (changedImageIds.length > 0) {
    // We denormalize imageUrl but not the image id, so the only way back to
    // the referencing items is the raw payload we stored. One OR'd query
    // rather than one scan per image — rawJson has no index to help either way.
    const rows = await prisma.squareItem.findMany({
      where: {
        shop,
        OR: changedImageIds.map((imageId) => ({
          rawJson: {
            path: ["item_data", "image_ids"],
            array_contains: imageId,
          },
        })),
      },
      select: { squareItemId: true },
    });
    for (const row of rows) affected.add(row.squareItemId);
  }

  return affected;
}

// Rebuilds each affected item wholesale from a fresh batch-retrieve rather
// than patching the individual stale columns. Re-deriving through buildItemRow
// is what keeps categoryName/imageUrl/unitName/soldByText consistent with the
// full-refresh path — one derivation rule, not two.
async function rebuildAffectedItems(
  shop: string,
  lease: RefreshLease,
  affected: Set<string>,
): Promise<{
  itemsWritten: number;
  variationsWritten: number;
  inventoryCounts: number;
  itemsDeleted: number;
}> {
  if (affected.size === 0) {
    return {
      itemsWritten: 0,
      variationsWritten: 0,
      inventoryCounts: 0,
      itemsDeleted: 0,
    };
  }

  const { objects, relatedObjects } = await batchRetrieveCatalogObjects(
    shop,
    [...affected],
    { includeRelated: true },
    () => assertRefreshLeaseHeld(lease),
  );
  const { maps, itemObjects } = buildMapsFromObjects([
    ...objects,
    ...relatedObjects,
  ]);

  // An id we asked for and didn't get back no longer exists in Square. This is
  // the same "absence means deleted" rule refreshSingleItem applies to a 404.
  // squareFetch throws on non-2xx, so a partial list here is Square answering,
  // not a transport failure.
  const returned = new Set(itemObjects.map((item) => item.id));
  let itemsDeleted = 0;
  for (const squareItemId of affected) {
    if (returned.has(squareItemId)) continue;
    await deleteCachedItemRow(
      shop,
      squareItemId,
      "Square delta: item no longer returned by Square (deleted)",
      lease,
    );
    itemsDeleted += 1;
  }

  const stockableVariationIds = itemObjects.flatMap(stockableVariationIdsOf);
  const inventorySnapshot = await fetchInventorySnapshot(
    shop,
    stockableVariationIds,
    () => assertRefreshLeaseHeld(lease),
  );

  const rows = itemObjects.map((item) =>
    buildItemRow(shop, item, maps, inventorySnapshot),
  );
  await writeItemRows(shop, rows, lease);

  const inventoryCounts = countInventoryEntries(inventorySnapshot);

  return {
    itemsWritten: rows.length,
    variationsWritten: rows.reduce(
      (total, row) => total + row.variations.length,
      0,
    ),
    inventoryCounts,
    itemsDeleted,
  };
}

async function runDeltaRefresh(
  lease: RefreshLease,
  since: Date,
): Promise<void> {
  const shop = lease.shop;
  const logId = lease.refreshLogId;
  try {
    // Read BEFORE the search, for the same reason runFullRefresh reads its own
    // before the snapshot pull: this is the verification instant the run can
    // honestly claim, and anything Square changes after it is left for the next
    // delta rather than silently counted as confirmed by this one.
    const runStartedAt = new Date();
    const { objects, latestTime } = await searchCatalogObjects(
      shop,
      {
        beginTime: since.toISOString(),
        objectTypes: DELTA_OBJECT_TYPES,
        includeDeleted: true,
      },
      () => assertRefreshLeaseHeld(lease),
    );

    const counts: DeltaCounts = {
      itemsWritten: 0,
      variationsWritten: 0,
      categoriesWritten: 0,
      inventoryCounts: 0,
      itemsDeleted: 0,
    };

    // Fetching can take a while on a wide window; don't start deleting rows if
    // the lease moved on. Every write below carries the fencing token, and
    // writeItemRows renews before each write batch.
    await assertRefreshLeaseHeld(lease);

    for (const object of objects) {
      if (object.type === "ITEM" && object.is_deleted) {
        await deleteCachedItemRow(
          shop,
          object.id,
          "Square delta: item flagged deleted in Square",
          lease,
        );
        counts.itemsDeleted += 1;
      } else if (object.type === "CATEGORY" && object.is_deleted) {
        await fencedWrite(lease, async (tx) => {
          await tx.squareCategory.deleteMany({
            where: { shop, squareCategoryId: object.id },
          });
          // Items still point at it. Left alone they'd render a category name
          // for a category that no longer exists.
          await tx.squareItem.updateMany({
            where: { shop, categorySquareId: object.id },
            data: { categorySquareId: null, categoryName: null },
          });
        });
      } else if (object.type === "CATEGORY") {
        const categoryWritten = await fencedWrite(lease, async (tx) => {
          // A stale rename is refused, and so is its fan-out — patching the
          // denormalized name onto every referencing item would reintroduce the
          // old name the guard just rejected.
          if (!(await upsertCategoryRow(tx, shop, object, logId))) return false;
          // Fast path: a rename can fan out to thousands of items, and
          // categoryName feeds no other derived column, so patch it in place
          // instead of re-fetching every item that references it.
          await tx.squareItem.updateMany({
            where: { shop, categorySquareId: object.id },
            data: { categoryName: categoryName(object) },
          });
          return true;
        });
        if (categoryWritten) counts.categoriesWritten += 1;
      }
    }

    const affected = await collectAffectedItemIds(shop, objects);
    // Already deleted above; asking Square for them would only get them
    // deleted a second time.
    for (const object of objects) {
      if (object.type === "ITEM" && object.is_deleted)
        affected.delete(object.id);
    }

    const rebuilt = await rebuildAffectedItems(shop, lease, affected);
    counts.itemsWritten = rebuilt.itemsWritten;
    counts.variationsWritten = rebuilt.variationsWritten;
    counts.inventoryCounts = rebuilt.inventoryCounts;
    counts.itemsDeleted += rebuilt.itemsDeleted;

    // Deliberately NO sweepStale. The sweep deletes every row whose syncStamp
    // isn't this run's log id — and a delta only stamps the handful of items it
    // touched. Running it here would delete the entire cache.

    await syncLocationsLabels(shop);

    // Last write of the success path. If anything above threw we never get
    // here, the watermark stays put, and the next delta replays this exact
    // window over idempotent upserts.
    if (latestTime) {
      await prisma.squareConnection.updateMany({
        where: { shop },
        data: { catalogSyncedAt: new Date(latestTime) },
      });
    }

    await prisma.refreshLog.update({
      where: { id: logId },
      data: {
        status: "SUCCESS",
        completedAt: new Date(),
        itemsFetched: counts.itemsWritten,
        variationsFetched: counts.variationsWritten,
        categoriesFetched: counts.categoriesWritten,
        inventoryCounts: counts.inventoryCounts,
        itemsDeleted: counts.itemsDeleted,
      },
    });
    // A delta confirms the WHOLE index, not just the objects it rewrote: the
    // search asks Square for everything changed since the stored watermark,
    // deletions included, and every one of those was applied above. So a delta
    // that came back EMPTY is the strongest statement available that the index
    // still matches Square, and that is precisely the proof this used to throw
    // away, leaving a quiet catalog reported stale forever.
    await refreshSidekickSquareReadModel(
      shop,
      latestTime ? new Date(latestTime) : new Date(),
      true,
      runStartedAt,
    );
    // Same invalidation as the full refresh: cached comparisons predate
    // whatever this delta just wrote.
    clearComparisonContextCache(shop);
  } finally {
    await releaseRefreshLease(lease);
  }
}

// Entry point for connect-time, webhook-driven and on-open syncs. Never
// throws — every caller is a request handler that must still return a response
// when a sync can't start: the OAuth callback is one redirect from Square's
// consent screen, the dashboard loader has a page to render, and a webhook owes
// Square a 2xx. Returns null when nothing was started.
export async function startDeltaRefresh(
  shop: string,
): Promise<{ refreshLogId: string } | null> {
  try {
    return await beginDeltaRefresh(shop);
  } catch (error) {
    console.error(
      `Square delta refresh failed to start for shop ${shop}`,
      error,
    );
    return null;
  }
}

/** What an AUTOMATIC delta should do, decided before anything is written. */
type BackgroundDeltaPlan =
  | { plan: "delta"; since: Date }
  /** No watermark yet — establish one with a real full refresh. */
  | { plan: "full" }
  /** Nothing to run, and nothing owed: don't touch Square, don't log. */
  | { plan: "skip" };

// The preconditions every BACKGROUND delta shares, in one place so a gate added
// here cannot land in one automatic entry point and miss the other. Both of
// them go through this: the detached beginDeltaRefresh (webhooks, connect-time,
// the on-open self-heal) and the awaited runDeltaRefreshToCompletion (the
// durable-trigger drain). Splitting the authFailedAt gate across two copies is
// exactly how the revoked-grant retry loop survived its first fix — the gate
// landed on the drain's copy only, and the on-open self-heal kept firing doomed
// deltas at ON_OPEN_STALE_MS cadence.
//
// Merchant-initiated refreshes deliberately do NOT come through here:
// startFullRefresh answers a button press, which owes the merchant an error
// rather than a silent no-op (see the note there).
//
// Throws only if the connection read itself fails; each caller maps that to its
// own "couldn't start" contract.
async function planBackgroundDelta(shop: string): Promise<BackgroundDeltaPlan> {
  const connection = await getSquareConnection(shop);
  if (!connection) return { plan: "skip" };

  // A latched auth failure is terminal until the merchant reconnects: Square
  // definitively rejected our credentials, so the run can only 401, burn two
  // calls against the rate limit and leave an ERROR RefreshLog behind — the
  // newest one, which is what drives "last refresh failed" on Home.
  //
  // Nothing is owed by skipping. persistTokens clears authFailedAt on any
  // successful token write, and the reconnect path (app.square-auth-complete)
  // calls startDeltaRefresh straight after that, re-running from a
  // catalogSyncedAt watermark the failed attempts never advanced.
  //
  // Checked before the no-baseline branch below, which would otherwise escalate
  // to a full refresh and 401 just as hard.
  if (connection.authFailedAt) return { plan: "skip" };

  // No baseline yet. Omitting begin_time would return the entire catalog, which
  // the delta path would upsert without ever sweeping — a full refresh that
  // can't delete anything. Do a real full refresh instead; it establishes the
  // watermark.
  if (!connection.catalogSyncedAt) return { plan: "full" };

  return { plan: "delta", since: connection.catalogSyncedAt };
}

async function beginDeltaRefresh(
  shop: string,
): Promise<{ refreshLogId: string } | null> {
  const planned = await planBackgroundDelta(shop);
  if (planned.plan === "skip") return null;
  if (planned.plan === "full") {
    try {
      return await startFullRefresh(shop);
    } catch (error) {
      if (error instanceof RefreshAlreadyRunningError) return null;
      console.error(
        `Square full refresh failed to start for shop ${shop}`,
        error,
      );
      return null;
    }
  }

  const start = await openRefreshRun(shop, "DELTA");
  // Contention and a failed acquire are both "nothing was started" for a
  // request handler, and openRefreshRun already recorded whichever it was.
  if (start.status !== "started") return null;
  const { lease, logId } = start;

  void runDeltaRefresh(lease, planned.since).catch((error) =>
    failRefreshRun(lease, "delta", error),
  );

  return { refreshLogId: logId };
}

// Webhooks get missed — the app is down, a delivery fails, the subscription is
// paused. Opening the app is a natural moment to self-heal, and a delta over an
// unchanged catalog costs one search request that returns nothing.
const ON_OPEN_STALE_MS = 15 * 60 * 1000;

// Staleness is measured from the last refresh *attempt*, not from the
// watermark. When nothing changed, Square returns no latest_time and the
// watermark deliberately stays put — keying off it would re-fire a sync on
// every single page load.
//
// A null watermark means no baseline, so startDeltaRefresh would escalate to a
// full catalog dump. That's the right call once, on connect; it is not
// something to trigger from a page load, and a shop whose Square catalog is
// genuinely empty never gets a watermark at all. Hence: never sync on open
// without a baseline.
export function isSyncStaleOnOpen(
  catalogSyncedAt: Date | null,
  latestLog: {
    status: string;
    startedAt: Date;
    completedAt: Date | null;
  } | null,
  now: number = Date.now(),
): boolean {
  if (!catalogSyncedAt) return false;
  if (!latestLog) return true;
  if (latestLog.status === "RUNNING") return false;
  const finishedAt = latestLog.completedAt ?? latestLog.startedAt;
  return now - finishedAt.getTime() > ON_OPEN_STALE_MS;
}

// -----------------------------------------------------------------------
// Durable catalog-refresh triggers (to-do.md P1-2.4)
// -----------------------------------------------------------------------
//
// catalog.version.updated fires once per catalog *change*, not once per edit
// session — a merchant bulk-editing in the Square dashboard can produce dozens
// in a few seconds, and each one carries no information about what changed.
// Coalesce them WITHOUT a process-local timer: a single durable
// SquareRefreshTrigger row per shop records that a delta is owed, and its
// `runAfter` is pushed forward on every new event (the debounce window). Unlike
// the old in-memory setTimeout, a durable row survives a restart, so a coalesced
// trigger is never lost to a process that crashes between the last event and the
// delta it would have run.
export const DELTA_DEBOUNCE_MS = 5_000;

// When a due trigger can't run yet — a full/delta refresh already holds the
// lock, the run errored, or the operator has silenced the shop — the trigger is
// RETAINED and pushed out by this much rather than discarded on the assumption
// another event will arrive. Short on purpose: it is also how quickly a shop
// resumes once whatever blocked it clears, including the kill switch going back
// on. The retry itself is one guarded updateMany and no Square call.
const TRIGGER_RETRY_MS = 5_000;

// An unpaid or unverifiable shop keeps its coalesced trigger, but it must not
// wake every five seconds. A paid page load also schedules an on-open refresh,
// so this delay does not slow a merchant who has just approved a plan.
const TRIGGER_BILLING_RETRY_MS = 15 * 60_000;

// How many due triggers a single drain pass runs, bounding work per worker poll.
const TRIGGER_DRAIN_BATCH = 20;

// Durable, in place of the old per-shop setTimeout. One row per shop coalesces a
// burst into a single owed delta; bumping `runAfter` on every call is the
// debounce. Losing the PROCESS now costs nothing: the row persists and the drain
// loop (or a later restart) still runs it.
export async function scheduleDeltaRefresh(
  shop: string,
  delayMs: number = DELTA_DEBOUNCE_MS,
): Promise<void> {
  const runAfter = new Date(Date.now() + delayMs);
  await prisma.squareRefreshTrigger.upsert({
    where: { shop },
    create: { shop, runAfter },
    update: { runAfter },
  });
}

export type TriggerRunOutcome = "completed" | "contended" | "noop" | "error";

export interface DrainRefreshTriggersDeps {
  /** Wall clock; injected so tests can pin due/retry arithmetic. */
  now?: () => Date;
  /** The completion-aware runner; overridable in tests. */
  runDelta?: (shop: string) => Promise<TriggerRunOutcome>;
  /** Leadership predicate checked before the due query and before every shop.
   *  Once false, no fresh refresh/provider work starts. */
  shouldContinue?: () => boolean;
  /** Confirm Shopify billing before any automatic Square read. */
  billingDecision?: (shop: string) => Promise<BackgroundBillingDecision>;
}

export interface DrainRefreshTriggersSummary {
  /** Due rows this pass looked at: completed + retained + paused. */
  drained: number;
  /** Rows cleared because the refresh landed (or was definitively not owed). */
  completed: number;
  /** Rows kept and pushed out: contention, an error, or an unexpected throw. */
  retained: number;
  /** Rows kept and pushed out because the operator kill switch is off for that
   *  shop. Counted apart from `retained` so a silenced shop is distinguishable
   *  from a struggling one in the drain's own numbers. */
  paused: number;
}

// Runs every due trigger (runAfter <= now) to COMPLETION, so a trigger is only
// cleared once the delta it stands for has actually landed. A trigger that can't
// run yet — contention, an error, or a shop the operator has silenced — is
// retained (pushed out), never dropped. Called from the single background worker
// loop; safe to run concurrently because each delta still coordinates through
// the per-shop refresh lock.
export async function drainDueRefreshTriggers(
  deps: DrainRefreshTriggersDeps = {},
): Promise<DrainRefreshTriggersSummary> {
  const now = deps.now?.() ?? new Date();
  const runDelta = deps.runDelta ?? runDeltaRefreshToCompletion;
  const shouldContinue = deps.shouldContinue ?? (() => true);
  const billingDecision = deps.billingDecision ?? backgroundBillingDecision;
  if (!shouldContinue()) {
    return { drained: 0, completed: 0, retained: 0, paused: 0 };
  }

  const due = await prisma.squareRefreshTrigger.findMany({
    where: { runAfter: { lte: now } },
    orderBy: { runAfter: "asc" },
    take: TRIGGER_DRAIN_BATCH,
  });

  // The operator kill switch, applied where the work actually RUNS rather than
  // only where it is scheduled. Every scheduling site is already gated (the
  // Square branches in webhook-inbox-worker.ts, the periodic timer in
  // reconciliation-schedule.ts, the on-open self-heal in app._index.tsx), but a
  // SquareRefreshTrigger row is durable: one persisted a second before the flip
  // used to keep draining afterwards, so the flag could not stop the very
  // refreshes it exists to stop — and for a shop with no catalogSyncedAt
  // baseline each pass escalates to a FULL catalog refresh, the heaviest load
  // there is. Not injectable, unlike the runner above: one query for the whole
  // batch, and no caller gets to hand the drain a filter that opens the gate.
  // An empty batch short-circuits inside the helper, so an idle drain pass still
  // costs nothing.
  const refreshable = new Set(
    await filterAutoRefreshEnabledShops(due.map((trigger) => trigger.shop)),
  );

  let completed = 0;
  let retained = 0;
  let paused = 0;
  let drained = 0;
  for (const trigger of due) {
    if (!shouldContinue()) break;
    drained += 1;
    if (!refreshable.has(trigger.shop)) {
      // RETAIN, don't clear. This is a "can't run yet", like contention — not a
      // "nothing is owed", like a disconnected shop or a revoked grant. Those
      // two are cleared because some later merchant action re-arms them
      // (reconnecting runs a delta of its own); the kill switch is flipped
      // during an incident and flipped BACK, with nothing in that flip to
      // re-schedule the coalesced catalog change this row stands for. Clearing
      // it would leave the cache silently stale until an unrelated webhook
      // happened to arrive. Retaining costs one guarded updateMany per pass and
      // no Square call, and SquareRefreshTrigger is keyed on shop, so a
      // silenced shop can strand at most one row.
      await retainTrigger(trigger.shop, trigger.runAfter, now);
      paused += 1;
      continue;
    }

    const billing = await billingDecision(trigger.shop);
    if (billing !== "allowed") {
      await retainTrigger(
        trigger.shop,
        trigger.runAfter,
        now,
        TRIGGER_BILLING_RETRY_MS,
      );
      console.info(
        JSON.stringify({
          type: "catalog-refresh",
          level: "info",
          event: "billing-paused",
          shop: trigger.shop,
          billing,
        }),
      );
      paused += 1;
      continue;
    }

    let outcome: TriggerRunOutcome;
    try {
      outcome = await runDelta(trigger.shop);
    } catch (error) {
      // runDeltaRefreshToCompletion is written not to throw, but a defensive
      // catch keeps one bad shop from stalling the batch and — crucially —
      // guarantees the trigger is RETAINED (below), never dropped, on any
      // unexpected failure.
      console.error(
        `Square refresh trigger drain failed for shop ${trigger.shop}`,
        error,
      );
      outcome = "error";
    }

    if (outcome === "completed" || outcome === "noop") {
      // Cleared only if no NEWER event bumped runAfter past what we acted on —
      // an edit that landed mid-refresh leaves a future-dated row we must keep,
      // because that edit is outside the window this run just synced.
      await prisma.squareRefreshTrigger.deleteMany({
        where: { shop: trigger.shop, runAfter: { lte: trigger.runAfter } },
      });
      completed += 1;
    } else {
      // contended / error → retain, so the owed delta outlives whatever stopped
      // it.
      await retainTrigger(trigger.shop, trigger.runAfter, now);
      retained += 1;
    }
  }

  return { drained, completed, retained, paused };
}

/** Keep a due trigger and push its deadline out, so the drain doesn't hot-loop
 *  against whatever is blocking it. Never pulls a newer (future) runAfter
 *  backward: the update is guarded on the runAfter this pass observed, so a
 *  concurrent event's bump is preserved. */
async function retainTrigger(
  shop: string,
  observedRunAfter: Date,
  now: Date,
  retryMs: number = TRIGGER_RETRY_MS,
): Promise<void> {
  await prisma.squareRefreshTrigger.updateMany({
    where: { shop, runAfter: { lte: observedRunAfter } },
    data: { runAfter: new Date(now.getTime() + retryMs) },
  });
}

// Completion-aware delta: prepares the same way beginDeltaRefresh does, then
// AWAITS the run to completion so the drain learns the real outcome — unlike
// startDeltaRefresh, which detaches the run for a request handler that must
// return immediately. The full-refresh watermark ordering guardrail is
// untouched: it lives inside runFullRefresh/runDeltaRefresh, which this only
// wraps.
async function runDeltaRefreshToCompletion(
  shop: string,
): Promise<TriggerRunOutcome> {
  let planned: BackgroundDeltaPlan;
  try {
    planned = await planBackgroundDelta(shop);
  } catch (error) {
    console.error(
      `Square delta refresh failed to start for shop ${shop}`,
      error,
    );
    return "error";
  }

  // "skip" is a disconnected shop or a latched auth failure — see
  // planBackgroundDelta. Report "noop" so the drain CLEARS the trigger rather
  // than retaining it: a retained trigger comes back in TRIGGER_RETRY_MS and
  // fails identically, forever, which is exactly what a revoked grant used to
  // cost (~700 failed refreshes an hour, two Square calls and one ERROR row
  // apiece, surviving restarts because the trigger row is durable). Bailing
  // here, before openRefreshRun, is also what keeps those ERROR rows out of the
  // log table entirely.
  if (planned.plan === "skip") return "noop";
  if (planned.plan === "full") return runFullRefreshToCompletion(shop);

  const start = await openRefreshRun(shop, "DELTA");
  // Contention means the refresh this trigger stands for is already running, so
  // the trigger is RETAINED, not cleared. openRefreshRun already dropped the
  // redundant log row.
  if (start.status === "contended") return "contended";
  if (start.status === "error") return "error";
  const { lease } = start;

  try {
    await runDeltaRefresh(lease, planned.since);
    return "completed";
  } catch (error) {
    await failRefreshRun(lease, "delta", error);
    return "error";
  }
}

// Same completion-aware wrapper for the no-baseline escalation path.
async function runFullRefreshToCompletion(
  shop: string,
): Promise<TriggerRunOutcome> {
  const start = await openRefreshRun(shop, "FULL");
  // Typically the connect-time full refresh still holding the lease, which is
  // exactly when a no-baseline shop's trigger fires: not a failure, so the
  // trigger is RETAINED and no log row is left behind.
  if (start.status === "contended") return "contended";
  if (start.status === "error") return "error";
  const { lease } = start;

  try {
    await runFullRefresh(lease);
    return "completed";
  } catch (error) {
    await failRefreshRun(lease, "full", error);
    return "error";
  }
}

// -----------------------------------------------------------------------
// Single-item refresh (synchronous — used by webhooks / a manual per-row nudge)
// -----------------------------------------------------------------------

// Deletes the SquareItem cache row (cascading its SquareVariation rows) AND
// tombstones any identity link that pointed at it, in one transaction. The
// item is gone from Square, so a link to it is no longer a live 1:1 identity;
// tombstoning records that (with `reason`) instead of leaving a dangling ACTIVE
// link. Idempotent — a deleteMany over a missing row and an updateMany over an
// already-tombstoned link are both no-ops, which is what lets the delta path
// replay a window safely.
async function deleteCachedItemRow(
  shop: string,
  squareItemId: string,
  reason: string,
  lease: RefreshLease | null = null,
): Promise<void> {
  const input = {
    shop,
    platform: "SQUARE" as const,
    objectIds: [squareItemId],
    reason,
  };
  // A leased refresh runs the tombstone inside its OWN fenced transaction, so
  // the delete cannot land after a successor took the lease. Without a lease
  // (the single-item refresh) tombstoneDeletedObjects opens its own.
  if (!lease) {
    await tombstoneDeletedObjects(input);
    return;
  }
  await fencedWrite(
    lease,
    (tx) => tombstoneDeletedObjects(input, tx),
    TOMBSTONE_WRITE_TRANSACTION_OPTIONS,
  );
}

async function deleteCachedItem(
  shop: string,
  squareItemId: string,
  logId: string,
  reason: string,
): Promise<void> {
  await deleteCachedItemRow(shop, squareItemId, reason);
  await prisma.refreshLog.update({
    where: { id: logId },
    data: { status: "SUCCESS", completedAt: new Date(), itemsDeleted: 1 },
  });
  await refreshSidekickSquareReadModel(shop);
  clearComparisonContextCache(shop);
}

export async function refreshSingleItem(
  shop: string,
  squareItemId: string,
  options: { trustUncached?: boolean } = {},
): Promise<{ deleted: boolean }> {
  // Ownership guard: never let a client-submitted id reach Square unless we
  // already cached that exact item for this shop. `trustUncached` is for
  // server code whose id came from Square itself (a just-created item), so
  // the guard does not apply and the refresh seeds the cache row.
  const existing = await prisma.squareItem.findUnique({
    where: { shop_squareItemId: { shop, squareItemId } },
  });
  if (!existing && !options.trustUncached) {
    throw new ItemNotFoundError(squareItemId);
  }

  const log = await prisma.refreshLog.create({
    data: {
      shop,
      type: "ITEM",
      targetSquareItemId: squareItemId,
      status: "RUNNING",
    },
  });

  try {
    let object: CatalogObject;
    let relatedObjects: CatalogObject[];
    try {
      const data = await squareFetch<{
        object?: CatalogObject;
        related_objects?: CatalogObject[];
      }>(
        shop,
        `/v2/catalog/object/${encodeURIComponent(squareItemId)}?include_related_objects=true`,
      );
      if (!data.object) {
        throw new SquareApiError(404, { message: "Catalog object not found" });
      }
      object = data.object;
      relatedObjects = data.related_objects ?? [];
    } catch (error) {
      if (error instanceof SquareApiError && error.status === 404) {
        await deleteCachedItem(
          shop,
          squareItemId,
          log.id,
          "Square item refresh: object not found (404) — deleted in Square",
        );
        return { deleted: true };
      }
      throw error;
    }

    if (object.is_deleted) {
      await deleteCachedItem(
        shop,
        squareItemId,
        log.id,
        "Square item refresh: object flagged deleted in Square",
      );
      return { deleted: true };
    }

    const { maps } = buildMapsFromObjects(relatedObjects);
    const inventorySnapshot = await fetchInventorySnapshot(
      shop,
      stockableVariationIdsOf(object),
    );

    const itemRow = buildItemRow(shop, object, maps, inventorySnapshot);
    // Keep the item's existing syncStamp — a single-item refresh must not
    // shield it from the next full-refresh reconciliation sweep. A row seeded
    // by trustUncached starts with no stamp; the next full sweep assigns one.
    await writeItemRow(shop, itemRow, existing?.syncStamp ?? null);
    await syncLocationsLabels(shop);

    const inventoryCounts = countInventoryEntries(inventorySnapshot);

    await prisma.refreshLog.update({
      where: { id: log.id },
      data: {
        status: "SUCCESS",
        completedAt: new Date(),
        itemsFetched: 1,
        variationsFetched: itemRow.variations.length,
        inventoryCounts,
      },
    });
    await refreshSidekickSquareReadModel(shop);
    clearComparisonContextCache(shop);

    return { deleted: false };
  } catch (error) {
    const message = toPlainMessage(error);
    await prisma.squareItem
      .update({
        where: { shop_squareItemId: { shop, squareItemId } },
        data: { refreshError: message },
      })
      .catch(() => {});
    await prisma.refreshLog
      .update({
        where: { id: log.id },
        data: {
          status: "ERROR",
          completedAt: new Date(),
          errorMessage: message,
        },
      })
      .catch(() => {});
    throw error;
  }
}

// -----------------------------------------------------------------------
// Loader helper — also does the lazy orphan reaping described in the spec:
// a RUNNING log that's been running too long is presumed dead (no boot-time
// sweep exists, so this is the only place that notices).
// -----------------------------------------------------------------------

/** Recomputes SquareItem.locationsLabel — the Locations column's sort key
 *  ("All locations" or the first location's name) — for one shop in a
 *  single idempotent statement. Runs after every refresh's write phase
 *  rather than inside buildItemRow: locations aren't catalog objects, so
 *  this keeps the label logic in one place and self-heals location renames
 *  on the next refresh. */
export async function syncLocationsLabels(shop: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "SquareItem" i SET "locationsLabel" =
      CASE
        WHEN i."presentAtAllLocations" THEN 'All locations'
        WHEN cardinality(i."locationIds") = 0 THEN NULL
        ELSE (
          SELECT l.name FROM "SquareLocation" l
          WHERE l.shop = i.shop AND l."squareLocationId" = i."locationIds"[1]
        )
      END
    WHERE i.shop = ${shop}`;
}

export async function getLatestRefreshLog(shop: string) {
  const latest = await prisma.refreshLog.findFirst({
    where: { shop },
    orderBy: { startedAt: "desc" },
  });

  if (
    !latest ||
    latest.status !== "RUNNING" ||
    Date.now() - latest.startedAt.getTime() <= STALE_RUNNING_MS
  ) {
    return latest;
  }

  // Age alone no longer decides. A refresh that is still renewing its lease is
  // demonstrably alive — a huge catalog can legitimately outrun
  // STALE_RUNNING_MS — and marking its log ERROR under it would show the
  // merchant a failure for a refresh that is about to succeed. Only a log with
  // no live lease behind it is concluded interrupted.
  const lease = await prisma.refreshLock.findUnique({ where: { shop } });
  const aliveForThisLog =
    lease !== null &&
    lease.refreshLogId === latest.id &&
    lease.leaseUntil.getTime() > Date.now();
  if (aliveForThisLog) return latest;

  // No lock cleanup here on purpose: an expired lease is not a leak. The next
  // refresh takes it over in ONE conditional statement (acquireRefreshLease),
  // which is exactly the delete-then-recreate race this replaced.
  return prisma.refreshLog.update({
    where: { id: latest.id },
    data: {
      status: "ERROR",
      completedAt: new Date(),
      errorMessage:
        "Refresh interrupted — it ran too long or the server restarted",
    },
  });
}

// -----------------------------------------------------------------------
// Test-only surface (to-do.md P2-7.3)
// -----------------------------------------------------------------------
//
// The lease primitives (acquire/renew/release/fence) and the atomic item
// writer are deliberately module-private — no production code outside this
// file calls them. The env-gated real-PostgreSQL suite
// (tests/refresh-lease.postgres.test.ts) drives them directly to prove the
// concurrency guarantees the prisma-mock suite structurally cannot: a genuine
// row-level race on acquisition, the `FOR SHARE` fence under a real successor,
// and interactive-transaction rollback of a half-written item. This barrel is
// the ONLY export of these internals and is imported by nothing at runtime, so
// it widens no production surface.
export const __refreshLeaseTestOnly = {
  acquireRefreshLease,
  renewRefreshLease,
  releaseRefreshLease,
  assertRefreshLeaseHeld,
  fencedWrite,
  writeItemRow,
  RefreshLockLostError,
  REFRESH_OWNER_ID,
  REFRESH_LEASE_MS,
  STALE_RUNNING_MS,
};
export type { RefreshLease, ItemRow };
