// Source-revision guards for the mutable Square read-model rows
// (to-do.md P2-6.1).
//
// SquareItem / SquareVariation / SquareCategory are cached copies of records
// Square owns, and several writers race for them:
//
//   * the full refresh reads a snapshot that takes MINUTES to page through
//     before its write phase starts;
//   * refreshSingleItem (webhook / manual nudge) takes no refresh lock at all;
//   * catalog-mutations writes back whatever Square returned from a local edit;
//   * the durable webhook inbox can replay a delivery long after acceptance.
//
// So the order in which writes ARRIVE at the database carries no information
// about which one holds the newer truth. Every write therefore states the
// revision of the source record it was built from and is applied only when
// `stored <= incoming` — evaluated inside the UPDATE's own WHERE so the check
// and the write are one atomic statement rather than a read-then-write race.

/** The revision of the Square record a cached row was built from. */
export interface SourceRevision {
  /** Square's monotonic CatalogObject.version. Authoritative when present. */
  version: bigint | null;
  /** Square's CatalogObject.updated_at. The fallback ordering key. */
  sourceUpdatedAt: Date | null;
}

/** Reads the revision off a raw Square CatalogObject-shaped payload. */
export function sourceRevisionOf(object: {
  version?: number | null;
  updated_at?: string | null;
}): SourceRevision {
  const updatedAtMs = object.updated_at ? Date.parse(object.updated_at) : NaN;
  return {
    version:
      object.version === null || object.version === undefined
        ? null
        : BigInt(object.version),
    sourceUpdatedAt: Number.isNaN(updatedAtMs) ? null : new Date(updatedAtMs),
  };
}

/**
 * Prisma `where` fragment that lets an update through only when the STORED
 * revision is at or behind `incoming`.
 *
 * `version` is preferred: it is a counter Square bumps on every write to the
 * object, so it orders two payloads exactly, whereas two edits inside the same
 * second can share an `updated_at`.
 *
 * Equality passes deliberately. A redelivered or replayed write of the SAME
 * revision must still be able to land: it carries identical content, and
 * refusing it would leave a row that a crash interrupted mid-write (item
 * written, variations not) permanently half-repaired.
 *
 * An incoming payload with NO revision at all yields an empty fragment — there
 * is nothing to compare, so the write proceeds exactly as it did before this
 * guard existed. That is the honest answer, not a silent block.
 */
export function notNewerThan(incoming: SourceRevision): Record<string, unknown> {
  if (incoming.version !== null) {
    return {
      OR: [{ version: null }, { version: { lte: incoming.version } }],
    };
  }
  if (incoming.sourceUpdatedAt !== null) {
    return {
      OR: [
        { sourceUpdatedAt: null },
        { sourceUpdatedAt: { lte: incoming.sourceUpdatedAt } },
      ],
    };
  }
  return {};
}

/**
 * In-memory twin of `notNewerThan`, for callers that already hold the stored
 * row (e.g. under a `SELECT ... FOR UPDATE`) and do not need a second
 * statement. Same rule: apply when stored <= incoming, and apply when either
 * side carries no ordering information.
 */
export function isAtLeastAsNew(
  stored: SourceRevision,
  incoming: SourceRevision,
): boolean {
  if (stored.version !== null && incoming.version !== null) {
    return incoming.version >= stored.version;
  }
  if (stored.sourceUpdatedAt !== null && incoming.sourceUpdatedAt !== null) {
    return incoming.sourceUpdatedAt.getTime() >= stored.sourceUpdatedAt.getTime();
  }
  return true;
}

// -----------------------------------------------------------------------
// Per-location inventory watermarks
// -----------------------------------------------------------------------
//
// Inventory is NOT covered by the catalog revision above: changing a count
// never bumps CatalogObject.version. Square stamps every InventoryCount with
// `calculated_at`, which is the ordering key, and SquareVariation.inventory is
// merged PER LOCATION (a webhook reports only the locations that changed), so
// the watermark has to be per location too — dropping a stale count for one
// location must not discard the sibling locations carried by the same payload.

/** The persisted inventory half of a SquareVariation row. */
export interface StoredInventory {
  /** { [locationId]: quantity } — IN_STOCK only. */
  inventory: Record<string, number> | null;
  /** { [locationId]: ISO-8601 } — calculated_at of that location's quantity. */
  inventoryCalculatedAt: Record<string, string> | null;
}

/** One location's incoming count. `quantity: null` clears the location. */
export interface IncomingLocationCount {
  quantity: number | null;
  calculatedAt: Date | null;
}

export interface MergedInventory extends StoredInventory {
  inventoryTotal: number | null;
  /** Locations whose incoming count was refused as older than what is stored. */
  staleLocationIds: string[];
}

function parseStamp(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Merges per-location counts into a stored inventory map, keeping — for each
 * location independently — whichever side Square calculated later.
 *
 * A location is written when its stored `calculated_at` is absent, or the
 * incoming `calculated_at` is absent (no ordering information either way), or
 * stored <= incoming. Equality passes so a redelivery of the newest count is
 * still idempotently applied rather than refused.
 *
 * When a write is applied without an incoming stamp, the stored stamp is kept
 * rather than cleared: losing it would forget the ordering established by
 * earlier stamped events and let the next stale replay through.
 */
export function mergeLocationCounts(
  stored: StoredInventory,
  incoming: Map<string, IncomingLocationCount>,
): MergedInventory {
  const quantities: Record<string, number> = { ...(stored.inventory ?? {}) };
  const stamps: Record<string, string> = {
    ...(stored.inventoryCalculatedAt ?? {}),
  };
  const staleLocationIds: string[] = [];

  for (const [locationId, count] of incoming) {
    const storedMs = parseStamp(stamps[locationId]);
    const incomingMs = count.calculatedAt?.getTime() ?? null;
    if (storedMs !== null && incomingMs !== null && incomingMs < storedMs) {
      staleLocationIds.push(locationId);
      continue;
    }

    if (count.quantity === null) {
      delete quantities[locationId];
      // Keep a tombstone watermark even though the quantity is absent. Square
      // webhooks can arrive out of order: if a t2 SOLD/NONE clear removed this
      // stamp, a delayed t1 IN_STOCK delivery would see no stored ordering
      // evidence and resurrect stale inventory. A later genuine restock carries
      // a newer calculated_at and replaces the tombstone normally.
      if (count.calculatedAt) {
        stamps[locationId] = count.calculatedAt.toISOString();
      }
      continue;
    }

    quantities[locationId] = count.quantity;
    if (count.calculatedAt) {
      stamps[locationId] = count.calculatedAt.toISOString();
    }
  }

  const locationIds = Object.keys(quantities);
  // No location holds stock any more. Store that the way the refresh path
  // stores it — SQL NULL, not `{}` — or the item page renders "0" for a
  // webhook-updated variation and "—" for a refreshed one.
  const empty = locationIds.length === 0;

  return {
    inventory: empty ? null : quantities,
    inventoryCalculatedAt: Object.keys(stamps).length === 0 ? null : stamps,
    inventoryTotal: empty
      ? null
      : locationIds.reduce((sum, id) => sum + quantities[id], 0),
    staleLocationIds,
  };
}

/** Narrows an unknown JSON column to the `{ [locationId]: string }` shape. */
export function asStampMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

/** Narrows an unknown JSON column to the `{ [locationId]: number }` shape. */
export function asQuantityMap(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  );
  return entries.length === 0 ? null : Object.fromEntries(entries);
}
