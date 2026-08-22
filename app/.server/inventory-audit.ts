// -----------------------------------------------------------------------
// Inventory exposure audit — READ-ONLY measurement tool (to-do.md C0.2).
//
// This module is the pure, provider-free core of the audit. It deliberately
// imports NOTHING that can mutate: no Prisma client, no Shopify client, no
// Square client, none of the sync engine's write paths. Everything it needs
// arrives through the injected read-only `AuditDataSource` port, so a write
// is not merely "not called" here — it is structurally unreachable. The
// concrete read-only adapters live in ./inventory-audit-adapters.ts and the
// operator entry point in scripts/audit-inventory-exposure.ts.
//
// The report answers C0.2's measurement questions and nothing more — it never
// reconciles or repairs. For every shop whose per-shop inventory sync flag is
// on it records the authority + mapped locations, each linked variant and its
// watermark (lastSyncedQty), the current Shopify and Square quantities read
// with query/GET-only calls, both compared against the watermark, fractional
// Square exposure, and SyncEvent histories where an idempotency-related ERROR
// is followed by a SUCCESS. It fails closed: an incomplete read is reported as
// incomplete, never silently treated as zero or rounded away.
// -----------------------------------------------------------------------

// The one import, and it is dependency-free by design: describing WHY a read
// failed must not drag a provider client into this module's import graph.
import { describeThrown } from "./error-detail";

// -----------------------------------------------------------------------
// Injected read-only source rows. These are plain data the adapter reads from
// Prisma / the providers; the core never sees a client.
// -----------------------------------------------------------------------

/** A shop whose per-shop inventory sync flag is enabled, with its mapping. */
export interface AuditShopRow {
  shop: string;
  inventorySyncEnabled: boolean;
  inventoryAuthority: string | null;
  shopifyLocationGid: string | null;
  squareSyncLocationId: string | null;
}

/** One VariantLink joined with its cached Square variation metadata. */
export interface AuditLinkRow {
  variantLinkId: string;
  shopifyVariantId: string;
  squareVariationId: string;
  inventoryItemId: string | null;
  sku: string | null;
  lastSyncedQty: number | null;
  lastSyncedAt: Date | null;
  // Whether a cached SquareVariation row actually backed this link. A MISSING
  // row is not proof of anything: it must NOT collapse to "no measurement
  // unit". When false, precision is UNKNOWN and the link is incomplete.
  variationMetadataFound: boolean;
  // From the cached SquareVariation (only meaningful when found).
  // `measurementUnitId` null means the variation carries no Square measurement
  // unit (whole-unit tracking); a non-null id means a unit exists but our cache
  // does NOT persist its precision, so precision is unknown from here.
  measurementUnitId: string | null;
  unitName: string | null;
}

export interface AuditSyncEventRow {
  id: string;
  direction: string;
  status: string; // SUCCESS | CONFLICT | ERROR
  variantLinkId: string | null;
  error: string | null;
  createdAt: Date;
}

/** Shopify's answer for one inventory item at the mapped location. `available`
 *  is null when the item is untracked or has no level there. */
export interface ShopifyAvailableRead {
  available: number | null;
  tracked: boolean;
}

/**
 * The read-only port. Every method is a read; there is no write method to
 * call, which is what makes the audit's write-safety structural rather than
 * a matter of discipline. Each provider read is expected to use query/GET-only
 * calls (see the adapter). Methods may reject — the orchestrator catches per
 * step and fails closed.
 */
export interface AuditDataSource {
  /** Every shop with ShopSettings.inventorySyncEnabled = true. */
  listSyncEnabledShops(): Promise<AuditShopRow[]>;
  /** Cached Square locations for a shop, to name the mapped location. */
  listSquareLocations(
    shop: string,
  ): Promise<Array<{ squareLocationId: string; name: string }>>;
  /** Every VariantLink for a shop with its cached Square variation metadata. */
  listLinks(shop: string): Promise<AuditLinkRow[]>;
  /** Every SyncEvent for a shop (any order; the core sorts). */
  listSyncEvents(shop: string): Promise<AuditSyncEventRow[]>;
  /** Shopify available per inventory item at a location — query only. */
  readShopifyAvailable(
    shop: string,
    inventoryItemIds: string[],
    locationGid: string,
  ): Promise<Map<string, ShopifyAvailableRead>>;
  /** Square IN_STOCK available per variation at a location — GET/retrieve
   *  only. Absent entries mean Square reports no IN_STOCK count there. */
  readSquareAvailable(
    shop: string,
    variationIds: string[],
    squareLocationId: string,
  ): Promise<Map<string, number>>;
}

/**
 * Historical reports must not inherit the live exposure audit's
 * inventorySyncEnabled filter. A shop can be disabled after recording the
 * suspect window, or its settings row can be gone while retained SyncEvent
 * history remains.
 */
export interface HistoricalAuditDataSource extends AuditDataSource {
  /** Every distinct shop represented in retained SyncEvent history. */
  listShopsWithSyncHistory(): Promise<AuditShopRow[]>;
}

// -----------------------------------------------------------------------
// Report shape (the deterministic JSON the operator gets).
// -----------------------------------------------------------------------

export type ReadStatus = "ok" | "missing" | "error" | "skipped";

/** One link's resolved Shopify read. `tracked` is Shopify's own inventory
 *  tracking flag and is what distinguishes "the item is untracked" from "there
 *  is no level at this location" once the status is `missing` — the two look
 *  identical without it. */
export interface ShopifyReadResult {
  status: ReadStatus;
  available: number | null;
  tracked: boolean | null;
}

/** One link's resolved Square read. Square has no tracking flag: a variation
 *  either has an IN_STOCK count at the location or it does not. */
export interface SquareReadResult {
  status: ReadStatus;
  available: number | null;
}

export type PrecisionStatus =
  | "INTEGER_SAFE" // no Square measurement unit → whole-unit tracking
  | "PERMITS_FRACTIONAL" // a live fractional count proves the unit permits it
  | "UNKNOWN"; // a unit exists but its precision isn't provable from our data

export interface LinkEvidence {
  variantLinkId: string;
  shopifyVariantId: string;
  squareVariationId: string;
  inventoryItemId: string | null;
  sku: string | null;
  lastSyncedQty: number | null;
  lastSyncedAt: string | null; // ISO 8601, source: VariantLink.lastSyncedAt
  // Live reads.
  shopifyAvailable: number | null;
  shopifyTracked: boolean | null;
  shopifyReadStatus: ReadStatus;
  squareAvailable: number | null;
  squareReadStatus: ReadStatus;
  // Comparisons — null whenever a side is not "ok". Square deltas may be
  // fractional and are NEVER rounded.
  shopifyVsWatermark: number | null;
  squareVsWatermark: number | null;
  shopifyVsSquare: number | null;
  mismatch: boolean;
  // Fractional exposure.
  squareQuantityNonIntegral: boolean | null;
  measurementUnitId: string | null;
  unitName: string | null;
  precisionStatus: PrecisionStatus;
  // Whether every intended read succeeded for this link.
  complete: boolean;
  warnings: string[];
}

export interface SuspiciousIdempotencyEvent {
  errorEventId: string;
  successEventId: string;
  variantLinkId: string | null;
  direction: string;
  errorAt: string; // ISO, source: SyncEvent.createdAt
  successAt: string; // ISO
  errorMessage: string | null;
  note: string;
}

export interface ShopSummary {
  shop: string;
  inventorySyncEnabled: boolean;
  // Resolved source of truth: null (grandfathered) → SQUARE, "SQUARE"/"SHOPIFY"
  // pass through, and any OTHER non-null value is unresolvable → null here,
  // recorded as a shop error (fail closed) rather than silently coerced.
  authority: "SQUARE" | "SHOPIFY" | null;
  authorityRaw: string | null; // exactly what ShopSettings stored
  shopifyLocationGid: string | null;
  squareLocationId: string | null;
  squareLocationName: string | null;
  mappingComplete: boolean;
  counts: {
    links: number;
    withoutWatermark: number;
    mismatched: number;
    nonIntegralSquare: number;
    precisionUnknown: number;
    precisionPermitsFractional: number;
    incompleteReads: number;
    suspiciousIdempotencyEvents: number;
  };
  links: LinkEvidence[];
  suspiciousIdempotencyEvents: SuspiciousIdempotencyEvent[];
  complete: boolean;
  warnings: string[];
  errors: string[];
}

export interface InventoryExposureReport {
  version: 1;
  generatedAt: string | null; // injected; deterministic, never Date.now()
  apiVersion: string; // Shopify Admin API version the reads targeted
  sources: {
    shopify: string;
    square: string;
    database: string;
  };
  complete: boolean; // false if any shop is incomplete or gathering failed
  totals: {
    enabledShops: number;
    links: number;
    mismatchedLinks: number;
    nonIntegralSquareLinks: number;
    precisionUnknownLinks: number;
    incompleteLinks: number;
    suspiciousIdempotencyEvents: number;
  };
  shops: ShopSummary[];
  errors: string[];
}

export interface AuditInput {
  generatedAt: string | null;
  apiVersion: string;
  shops: GatheredShop[];
  /** Fatal gathering errors (e.g., the shop enumeration itself failed). */
  errors?: string[];
}

// -----------------------------------------------------------------------
// Gathered shape — what the orchestrator assembles from the port, with read
// statuses already resolved. The pure builder turns this into the report.
// -----------------------------------------------------------------------

export interface GatheredSyncEvent {
  id: string;
  direction: string;
  status: string;
  variantLinkId: string | null;
  error: string | null;
  createdAt: string; // ISO
}

export interface GatheredLink {
  variantLinkId: string;
  shopifyVariantId: string;
  squareVariationId: string;
  inventoryItemId: string | null;
  sku: string | null;
  lastSyncedQty: number | null;
  lastSyncedAt: string | null;
  variationMetadataFound: boolean;
  measurementUnitId: string | null;
  unitName: string | null;
  shopify: ShopifyReadResult;
  square: SquareReadResult;
}

export interface GatheredShop {
  shop: string;
  inventorySyncEnabled: boolean;
  authorityRaw: string | null;
  shopifyLocationGid: string | null;
  squareLocationId: string | null;
  squareLocationName: string | null;
  mappingComplete: boolean;
  links: GatheredLink[];
  syncEvents: GatheredSyncEvent[];
  readErrors: string[];
}

const SOURCE_PROVENANCE = {
  shopify:
    "Shopify Admin GraphQL: inventoryItem.inventoryLevel.quantities(available) at the mapped location (query only)",
  square:
    "Square BatchRetrieveInventoryCounts: IN_STOCK quantity at the mapped location (non-mutating retrieve)",
  database:
    "Prisma reads: ShopSettings, VariantLink, SquareVariation, SquareLocation, SyncEvent",
} as const;

// -----------------------------------------------------------------------
// Pure classifiers — exported for direct unit testing.
// -----------------------------------------------------------------------

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Describe a failed read for the report. Async because a thrown `Response` —
 *  which is how the Shopify react-router helpers report an unusable offline
 *  session — only says what went wrong once its body is drained; `String(error)`
 *  gave the operator the useless "[object Response]". See ./error-detail.ts. */
async function toMessage(error: unknown): Promise<string> {
  return describeThrown(error);
}

/** Historical SyncEvent monitoring heuristic: substring-matches logged error
 *  text ("IDEMPOTENT"/"IDEMPOTENCY") only to pair old ERROR/SUCCESS records for
 *  the read-only audit. Durable provider operations and verification now govern
 *  write correctness; this text heuristic is evidence discovery, never proof. */
export function isIdempotencyRelatedError(
  message: string | null | undefined,
): boolean {
  if (!message) return false;
  return /IDEMPOTEN/i.test(message);
}

/**
 * Classify a variation's fractional-inventory risk.
 * - A live fractional Square count proves the unit permits fractions.
 * - If the cached variation row is MISSING we know nothing: UNKNOWN. A missing
 *   row must never be read as "no measurement unit".
 * - No measurement unit (on a found row) means Square tracks whole units —
 *   integer-safe.
 * - A measurement unit with precision our data model doesn't persist is
 *   UNKNOWN. We never guess integer-safe from missing data (C0.2 item 4).
 */
export function classifyPrecision(
  variationMetadataFound: boolean,
  measurementUnitId: string | null,
  squareQuantityNonIntegral: boolean | null,
): PrecisionStatus {
  if (squareQuantityNonIntegral === true) return "PERMITS_FRACTIONAL";
  if (!variationMetadataFound) return "UNKNOWN";
  if (measurementUnitId == null) return "INTEGER_SAFE";
  return "UNKNOWN";
}

/**
 * Find SyncEvent windows where a SUCCESS followed an idempotency-related ERROR
 * (to-do.md P1-1.6). Scoped per link (or, for link-less batch events, per
 * direction): within a scope, the most recent idempotency ERROR since the last
 * SUCCESS is paired with the next SUCCESS. Deliberately NOT treated as proof
 * the write landed — it's a pointer to verify against this report's live reads.
 */
export function findSuspiciousIdempotencyEvents(
  events: GatheredSyncEvent[],
): SuspiciousIdempotencyEvent[] {
  const sorted = [...events].sort(
    (a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id),
  );

  // Scope by direction AND link. An idempotency key is per-direction (the
  // engine derives distinct keys for Shopify->Square vs Square->Shopify), so
  // an idempotency ERROR on a write in one direction must NEVER be paired with
  // a SUCCESS in the opposite direction. Link-less batch events (variantLinkId
  // null) scope by direction alone. The space delimiter is unambiguous:
  // directions are fixed enums and variantLink ids are cuids, neither of which
  // contains a space.
  const byScope = new Map<string, GatheredSyncEvent[]>();
  for (const event of sorted) {
    const scope = `${event.direction} ${event.variantLinkId ?? ""}`;
    const bucket = byScope.get(scope);
    if (bucket) bucket.push(event);
    else byScope.set(scope, [event]);
  }

  const out: SuspiciousIdempotencyEvent[] = [];
  for (const scoped of byScope.values()) {
    let pendingError: GatheredSyncEvent | null = null;
    for (const event of scoped) {
      if (event.status === "ERROR" && isIdempotencyRelatedError(event.error)) {
        pendingError = event; // most recent idempotency error wins
        continue;
      }
      if (event.status === "SUCCESS") {
        if (pendingError) {
          out.push({
            errorEventId: pendingError.id,
            successEventId: event.id,
            variantLinkId:
              pendingError.variantLinkId ?? event.variantLinkId ?? null,
            direction: event.direction,
            errorAt: pendingError.createdAt,
            successAt: event.createdAt,
            errorMessage: pendingError.error,
            note: "SUCCESS followed an idempotency-related ERROR; write landing is UNVERIFIED — confirm against the live provider reads in this report.",
          });
        }
        pendingError = null; // a SUCCESS resolves the window either way
      }
      // CONFLICT / non-idempotency ERROR: leave the window open.
    }
  }

  return out.sort(
    (a, b) =>
      cmp(a.successAt, b.successAt) || cmp(a.successEventId, b.successEventId),
  );
}

/** Pure: turn one gathered link into report evidence. Never rounds; a
 *  fractional Square delta stays fractional so the exposure is visible. */
export function buildLinkEvidence(link: GatheredLink): LinkEvidence {
  const shopifyAvailable =
    link.shopify.status === "ok" ? link.shopify.available : null;
  const squareAvailable =
    link.square.status === "ok" ? link.square.available : null;

  const squareQuantityNonIntegral =
    squareAvailable == null ? null : !Number.isInteger(squareAvailable);

  const shopifyVsWatermark =
    shopifyAvailable != null && link.lastSyncedQty != null
      ? shopifyAvailable - link.lastSyncedQty
      : null;
  const squareVsWatermark =
    squareAvailable != null && link.lastSyncedQty != null
      ? squareAvailable - link.lastSyncedQty
      : null;
  const shopifyVsSquare =
    shopifyAvailable != null && squareAvailable != null
      ? shopifyAvailable - squareAvailable
      : null;

  const knownDeltas = [
    shopifyVsWatermark,
    squareVsWatermark,
    shopifyVsSquare,
  ].filter((delta): delta is number => delta != null);
  const mismatch = knownDeltas.some((delta) => delta !== 0);

  // A link is complete only when both live reads succeeded AND the cached
  // Square variation row was actually found — missing metadata leaves the
  // precision unprovable, so the link is not fully audited.
  const complete =
    link.shopify.status === "ok" &&
    link.square.status === "ok" &&
    link.variationMetadataFound;
  const precisionStatus = classifyPrecision(
    link.variationMetadataFound,
    link.measurementUnitId,
    squareQuantityNonIntegral,
  );

  const warnings: string[] = [];
  if (link.shopify.status !== "ok")
    warnings.push(`shopify-read:${link.shopify.status}`);
  if (link.square.status !== "ok")
    warnings.push(`square-read:${link.square.status}`);
  if (!link.variationMetadataFound) warnings.push("variation-metadata-missing");
  if (link.lastSyncedQty == null) warnings.push("no-watermark");
  if (squareQuantityNonIntegral) warnings.push("square-non-integral");
  if (precisionStatus === "UNKNOWN") warnings.push("precision-unknown");
  if (mismatch) warnings.push("mismatch");

  return {
    variantLinkId: link.variantLinkId,
    shopifyVariantId: link.shopifyVariantId,
    squareVariationId: link.squareVariationId,
    inventoryItemId: link.inventoryItemId,
    sku: link.sku,
    lastSyncedQty: link.lastSyncedQty,
    lastSyncedAt: link.lastSyncedAt,
    shopifyAvailable,
    shopifyTracked: link.shopify.tracked,
    shopifyReadStatus: link.shopify.status,
    squareAvailable,
    squareReadStatus: link.square.status,
    shopifyVsWatermark,
    squareVsWatermark,
    shopifyVsSquare,
    mismatch,
    squareQuantityNonIntegral,
    measurementUnitId: link.measurementUnitId,
    unitName: link.unitName,
    precisionStatus,
    complete,
    warnings,
  };
}

/**
 * Resolve the stored authority, failing closed on the unexpected. null means
 * the shop has no ShopSettings row yet, which resolves to the column's default
 * (SHOPIFY) exactly as the engine resolves it; "SQUARE"/"SHOPIFY" pass through;
 * anything else is a value the engine never writes, so we refuse to coerce it
 * to a side and surface it as an error instead.
 */
export function resolveAuthority(raw: string | null): {
  authority: "SQUARE" | "SHOPIFY" | null;
  error: string | null;
} {
  // Spelled out rather than imported from ./shop-settings: that module owns a
  // Prisma client, and this one is provider-free by design (see the header).
  if (raw === null) return { authority: "SHOPIFY", error: null };
  if (raw === "SQUARE") return { authority: "SQUARE", error: null };
  if (raw === "SHOPIFY") return { authority: "SHOPIFY", error: null };
  return {
    authority: null,
    error: `unexpected inventoryAuthority value ${JSON.stringify(
      raw,
    )} — refusing to resolve a source of truth`,
  };
}

/** Pure: per-shop summary. Deterministic — links sorted by variantLinkId. */
export function buildShopSummary(shop: GatheredShop): ShopSummary {
  const { authority, error: authorityError } = resolveAuthority(
    shop.authorityRaw,
  );

  const links = shop.links
    .map(buildLinkEvidence)
    .sort((a, b) => cmp(a.variantLinkId, b.variantLinkId));

  const suspiciousIdempotencyEvents = findSuspiciousIdempotencyEvents(
    shop.syncEvents,
  );

  const counts = {
    links: links.length,
    withoutWatermark: links.filter((l) => l.lastSyncedQty == null).length,
    mismatched: links.filter((l) => l.mismatch).length,
    nonIntegralSquare: links.filter((l) => l.squareQuantityNonIntegral === true)
      .length,
    precisionUnknown: links.filter((l) => l.precisionStatus === "UNKNOWN")
      .length,
    precisionPermitsFractional: links.filter(
      (l) => l.precisionStatus === "PERMITS_FRACTIONAL",
    ).length,
    incompleteReads: links.filter((l) => !l.complete).length,
    suspiciousIdempotencyEvents: suspiciousIdempotencyEvents.length,
  };

  const warnings: string[] = [];
  if (!shop.mappingComplete) {
    warnings.push(
      "mapping-incomplete: a Shopify and Square location are not both mapped, so live provider comparison was skipped",
    );
  }
  if (counts.incompleteReads > 0) {
    warnings.push(`${counts.incompleteReads} link(s) have an incomplete read`);
  }

  // An unresolvable authority is a hard error, kept alongside any read errors.
  const errors = authorityError
    ? [...shop.readErrors, authorityError]
    : shop.readErrors;

  // Fail closed: a shop is complete only when nothing failed (reads AND
  // authority), the mapping is present, and EVERY link's reads succeeded. An
  // incomplete read never counts as agreement.
  const complete =
    errors.length === 0 &&
    shop.mappingComplete &&
    links.every((l) => l.complete);

  return {
    shop: shop.shop,
    inventorySyncEnabled: shop.inventorySyncEnabled,
    authority,
    authorityRaw: shop.authorityRaw,
    shopifyLocationGid: shop.shopifyLocationGid,
    squareLocationId: shop.squareLocationId,
    squareLocationName: shop.squareLocationName,
    mappingComplete: shop.mappingComplete,
    counts,
    links,
    suspiciousIdempotencyEvents,
    complete,
    warnings,
    errors,
  };
}

/** Pure: assemble the whole deterministic report from gathered data. */
export function buildInventoryExposureReport(
  input: AuditInput,
): InventoryExposureReport {
  const fatalErrors = input.errors ?? [];
  const shops = input.shops
    .map(buildShopSummary)
    .sort((a, b) => cmp(a.shop, b.shop));

  const totals = {
    enabledShops: shops.length,
    links: shops.reduce((sum, s) => sum + s.counts.links, 0),
    mismatchedLinks: shops.reduce((sum, s) => sum + s.counts.mismatched, 0),
    nonIntegralSquareLinks: shops.reduce(
      (sum, s) => sum + s.counts.nonIntegralSquare,
      0,
    ),
    precisionUnknownLinks: shops.reduce(
      (sum, s) => sum + s.counts.precisionUnknown,
      0,
    ),
    incompleteLinks: shops.reduce(
      (sum, s) => sum + s.counts.incompleteReads,
      0,
    ),
    suspiciousIdempotencyEvents: shops.reduce(
      (sum, s) => sum + s.counts.suspiciousIdempotencyEvents,
      0,
    ),
  };

  const complete = fatalErrors.length === 0 && shops.every((s) => s.complete);

  return {
    version: 1,
    generatedAt: input.generatedAt,
    apiVersion: input.apiVersion,
    sources: { ...SOURCE_PROVENANCE },
    complete,
    totals,
    shops,
    errors: fatalErrors,
  };
}

// -----------------------------------------------------------------------
// Orchestrator — the only impure part, and even here every effect is a READ
// through the injected port. It catches at each step so a failed read makes
// the affected scope incomplete instead of throwing the whole run away.
// -----------------------------------------------------------------------

/**
 * Resolve one link's Shopify read to a status. Shared with the focused
 * idempotency-repair report (idempotency-repair.ts), which re-reads the same
 * provider through the same port for a subset of links: the ladder below —
 * mapping skipped, read failed, no InventoryItem id, no entry, untracked or no
 * level, otherwise ok — is the audit's definition of "comparable number", and
 * two copies of it are two chances for one report to call a link verified that
 * the other calls missing.
 */
export function resolveShopifyRead(
  link: AuditLinkRow,
  ctx: {
    mappingComplete: boolean;
    failed: boolean;
    reads: Map<string, ShopifyAvailableRead>;
  },
): ShopifyReadResult {
  if (!ctx.mappingComplete)
    return { status: "skipped", available: null, tracked: null };
  if (ctx.failed) return { status: "error", available: null, tracked: null };
  if (link.inventoryItemId == null) {
    // Unbackfilled link — no InventoryItem id to read by. Cannot compare.
    return { status: "skipped", available: null, tracked: null };
  }
  const read = ctx.reads.get(link.inventoryItemId);
  if (!read) return { status: "missing", available: null, tracked: null };
  if (read.available == null || read.tracked === false) {
    // Untracked or no level at the location — not a comparable number.
    return { status: "missing", available: null, tracked: read.tracked };
  }
  return { status: "ok", available: read.available, tracked: read.tracked };
}

/** Resolve one link's Square read to a status. Shared with
 *  idempotency-repair.ts for the same reason as resolveShopifyRead above. */
export function resolveSquareRead(
  link: AuditLinkRow,
  ctx: {
    mappingComplete: boolean;
    failed: boolean;
    reads: Map<string, number>;
  },
): SquareReadResult {
  if (!ctx.mappingComplete) return { status: "skipped", available: null };
  if (ctx.failed) return { status: "error", available: null };
  const quantity = ctx.reads.get(link.squareVariationId);
  // Absent IN_STOCK count: Square doesn't report stock there. Not proof of
  // zero (matches the sync engine's skip-absent rule) — mark missing.
  if (quantity == null) return { status: "missing", available: null };
  return { status: "ok", available: quantity };
}

async function gatherShop(
  source: AuditDataSource,
  row: AuditShopRow,
): Promise<GatheredShop> {
  const readErrors: string[] = [];
  const mappingComplete = Boolean(
    row.shopifyLocationGid && row.squareSyncLocationId,
  );

  let linkRows: AuditLinkRow[] = [];
  try {
    linkRows = await source.listLinks(row.shop);
  } catch (error) {
    readErrors.push(`links: ${await toMessage(error)}`);
  }

  let squareLocationName: string | null = null;
  try {
    const locations = await source.listSquareLocations(row.shop);
    squareLocationName =
      locations.find((l) => l.squareLocationId === row.squareSyncLocationId)
        ?.name ?? null;
  } catch (error) {
    readErrors.push(`square-locations: ${await toMessage(error)}`);
  }

  let eventRows: AuditSyncEventRow[] = [];
  try {
    eventRows = await source.listSyncEvents(row.shop);
  } catch (error) {
    readErrors.push(`sync-events: ${await toMessage(error)}`);
  }

  let shopifyReads = new Map<string, ShopifyAvailableRead>();
  let shopifyFailed = false;
  let squareReads = new Map<string, number>();
  let squareFailed = false;

  if (mappingComplete) {
    const inventoryItemIds = linkRows
      .map((l) => l.inventoryItemId)
      .filter((id): id is string => Boolean(id));
    if (inventoryItemIds.length > 0) {
      try {
        shopifyReads = await source.readShopifyAvailable(
          row.shop,
          inventoryItemIds,
          row.shopifyLocationGid as string,
        );
      } catch (error) {
        shopifyFailed = true;
        readErrors.push(`shopify-inventory: ${await toMessage(error)}`);
      }
    }

    const variationIds = linkRows.map((l) => l.squareVariationId);
    if (variationIds.length > 0) {
      try {
        squareReads = await source.readSquareAvailable(
          row.shop,
          variationIds,
          row.squareSyncLocationId as string,
        );
      } catch (error) {
        squareFailed = true;
        readErrors.push(`square-inventory: ${await toMessage(error)}`);
      }
    }
  }

  const links: GatheredLink[] = linkRows.map((link) => ({
    variantLinkId: link.variantLinkId,
    shopifyVariantId: link.shopifyVariantId,
    squareVariationId: link.squareVariationId,
    inventoryItemId: link.inventoryItemId,
    sku: link.sku,
    lastSyncedQty: link.lastSyncedQty,
    lastSyncedAt: link.lastSyncedAt ? link.lastSyncedAt.toISOString() : null,
    variationMetadataFound: link.variationMetadataFound,
    measurementUnitId: link.measurementUnitId,
    unitName: link.unitName,
    shopify: resolveShopifyRead(link, {
      mappingComplete,
      failed: shopifyFailed,
      reads: shopifyReads,
    }),
    square: resolveSquareRead(link, {
      mappingComplete,
      failed: squareFailed,
      reads: squareReads,
    }),
  }));

  const syncEvents: GatheredSyncEvent[] = eventRows.map((event) => ({
    id: event.id,
    direction: event.direction,
    status: event.status,
    variantLinkId: event.variantLinkId,
    error: event.error,
    createdAt: event.createdAt.toISOString(),
  }));

  return {
    shop: row.shop,
    inventorySyncEnabled: row.inventorySyncEnabled,
    authorityRaw: row.inventoryAuthority,
    shopifyLocationGid: row.shopifyLocationGid,
    squareLocationId: row.squareSyncLocationId,
    squareLocationName,
    mappingComplete,
    links,
    syncEvents,
    readErrors,
  };
}

/**
 * Run the read-only audit against an injected source. Never writes, never
 * throws for an expected read failure (those become per-shop `errors` and the
 * report is marked incomplete). `generatedAt` and `apiVersion` are injected so
 * the output is deterministic and provenance-stamped.
 */
export async function runInventoryExposureAudit(
  source: AuditDataSource,
  options: { generatedAt?: string | null; apiVersion: string },
): Promise<InventoryExposureReport> {
  const generatedAt = options.generatedAt ?? null;

  let shopRows: AuditShopRow[];
  try {
    shopRows = await source.listSyncEnabledShops();
  } catch (error) {
    // Fail closed at the very top: without the shop list the report is
    // explicitly incomplete, never a misleading empty success.
    return buildInventoryExposureReport({
      generatedAt,
      apiVersion: options.apiVersion,
      shops: [],
      errors: [`list-shops: ${await toMessage(error)}`],
    });
  }

  const shops: GatheredShop[] = [];
  for (const row of shopRows) {
    shops.push(await gatherShop(source, row));
  }

  return buildInventoryExposureReport({
    generatedAt,
    apiVersion: options.apiVersion,
    shops,
  });
}

/**
 * The exit code a CLI wrapper should use: 0 for a complete report, 1 when it is
 * incomplete (fail closed), so an incomplete/partial run is detectable from the
 * exit status without parsing the JSON.
 */
export function auditExitCode(report: InventoryExposureReport): 0 | 1 {
  return report.complete ? 0 : 1;
}
