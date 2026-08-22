import { Prisma } from "@prisma/client";
import prisma from "../../db.server";
import { INTERACTIVE_SQUARE_CALL, type SquareCallOptions } from "./call";
import { squareFetch } from "./client";
import { logStaleInventorySkip } from "./read-model-log";
import {
  asQuantityMap,
  asStampMap,
  mergeLocationCounts,
  type IncomingLocationCount,
} from "./source-revision";

export interface SquareInventoryCount {
  catalog_object_id?: string;
  location_id?: string;
  state?: string;
  quantity?: string;
  // When Square computed this count. The read model's per-location ordering
  // key (to-do.md P2-6.1) — see SquareVariation.inventoryCalculatedAt.
  calculated_at?: string;
}

interface BatchRetrieveCountsResponse {
  cursor?: string;
  counts?: SquareInventoryCount[];
}

const CHUNK_SIZE = 250;

function chunk(ids: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + CHUNK_SIZE));
  }
  return chunks;
}

// `onPage` (optional) runs after each page of each chunk. The refresh engine
// renews its lease there, so a long inventory pull keeps proving liveness, and
// a caller that has lost its lease can throw from the callback to stop the walk
// (to-do.md P2-7.2).
async function retrieveInventoryCounts(
  shop: string,
  variationIds: string[],
  onPage?: () => Promise<void>,
  options: SquareCallOptions = {},
): Promise<SquareInventoryCount[]> {
  const counts: SquareInventoryCount[] = [];

  await Promise.all(
    chunk(variationIds).map(async (batch) => {
      let cursor: string | undefined;
      do {
        const data = await squareFetch<BatchRetrieveCountsResponse>(
          shop,
          "/v2/inventory/counts/batch-retrieve",
          {
            method: "POST",
            body: JSON.stringify({
              catalog_object_ids: batch,
              ...(cursor ? { cursor } : {}),
            }),
          },
          // A POST that only reads: safe to repeat after an ambiguous
          // failure, unlike the write endpoints on the same API.
          { idempotency: "READ", ...options },
        );
        counts.push(...(data.counts ?? []));
        cursor = data.cursor;
        await onPage?.();
      } while (cursor);
    }),
  );

  return counts;
}

export interface SquareInventoryBalance {
  available: number;
  committed: number;
  onHand: number;
}

// Square exposes available stock as IN_STOCK and committed stock as
// RESERVED_FOR_SALE. On hand is their sum: committed units remain physically
// present, but cannot be sold again while their order/cart is open.
export function inventoryBalancesFromCounts(
  counts: SquareInventoryCount[],
): Map<string, Map<string, SquareInventoryBalance>> {
  const balances = new Map<string, Map<string, SquareInventoryBalance>>();

  for (const count of counts) {
    const variationId = count.catalog_object_id;
    const locationId = count.location_id;
    if (!variationId || !locationId) continue;
    if (count.state !== "IN_STOCK" && count.state !== "RESERVED_FOR_SALE") {
      continue;
    }

    const quantity = Number(count.quantity ?? "0");
    if (!Number.isFinite(quantity)) continue;

    let byLocation = balances.get(variationId);
    if (!byLocation) {
      byLocation = new Map();
      balances.set(variationId, byLocation);
    }
    const balance = byLocation.get(locationId) ?? {
      available: 0,
      committed: 0,
      onHand: 0,
    };
    if (count.state === "IN_STOCK") balance.available += quantity;
    else balance.committed += quantity;
    balance.onHand = balance.available + balance.committed;
    byLocation.set(locationId, balance);
  }

  return balances;
}

// Only reached from the item-detail loader, so it defaults to the interactive
// budget; the background counterpart below keeps the worker default.
export async function fetchInventoryBalancesByLocation(
  shop: string,
  variationIds: string[],
  options: SquareCallOptions = INTERACTIVE_SQUARE_CALL,
): Promise<Map<string, Map<string, SquareInventoryBalance>>> {
  if (variationIds.length === 0) return new Map();
  return inventoryBalancesFromCounts(
    await retrieveInventoryCounts(shop, variationIds, undefined, options),
  );
}

/** One location's IN_STOCK quantity plus the instant Square calculated it. */
export interface FetchedLocationCount {
  quantity: number;
  /** Square's InventoryCount.calculated_at; null when the payload omits it. */
  calculatedAt: Date | null;
}

export interface InventoryFetchResult {
  /** variationId -> (locationId -> count). */
  byVariation: Map<string, Map<string, FetchedLocationCount>>;
  /**
   * When this snapshot was taken. The refresh writes a variation's inventory
   * as a REPLACEMENT, so a location present in the cache but absent here has
   * to be cleared — and that clear is only newer than a cached location whose
   * `calculated_at` predates the moment we asked Square. Without this instant
   * a slow full refresh (its fetch takes minutes) would delete a location an
   * inventory webhook legitimately added while it was still paginating.
   */
  fetchedAt: Date;
}

// Returns IN_STOCK quantity per variation id, broken down by location id —
// variationId -> (locationId -> quantity). The plain view, for callers that
// only need the numbers (reconcile, import, the audit adapters).
export async function fetchInventoryByLocation(
  shop: string,
  variationIds: string[],
  onPage?: () => Promise<void>,
  options: SquareCallOptions = {},
): Promise<Map<string, Map<string, number>>> {
  const { byVariation } = await fetchInventorySnapshot(
    shop,
    variationIds,
    onPage,
    options,
  );
  const plain = new Map<string, Map<string, number>>();
  for (const [variationId, byLocation] of byVariation) {
    plain.set(
      variationId,
      new Map(
        [...byLocation].map(([locationId, count]) => [
          locationId,
          count.quantity,
        ]),
      ),
    );
  }
  return plain;
}

// The same counts WITH Square's calculated_at for each and the instant the
// snapshot was taken. Used by the refresh engine, which caches the per-location
// watermarks on each SquareVariation row so a later write can be ordered
// against them (to-do.md P2-6.1). `onPage` renews the refresh lease between
// pages (P2-7.2); `options` picks the provider-call deadline/retry budget
// (P2-9.2), defaulting to the WORKER surface applied by runSquareCall.
export async function fetchInventorySnapshot(
  shop: string,
  variationIds: string[],
  onPage?: () => Promise<void>,
  options: SquareCallOptions = {},
): Promise<InventoryFetchResult> {
  const fetchedAt = new Date();
  const byVariation = new Map<string, Map<string, FetchedLocationCount>>();

  for (const count of await retrieveInventoryCounts(
    shop,
    variationIds,
    onPage,
    options,
  )) {
    if (
      count.state !== "IN_STOCK" ||
      !count.catalog_object_id ||
      !count.location_id
    ) {
      continue;
    }
    const quantity = Number(count.quantity ?? "0");
    if (!Number.isFinite(quantity)) continue;

    let byLocation = byVariation.get(count.catalog_object_id);
    if (!byLocation) {
      byLocation = new Map<string, FetchedLocationCount>();
      byVariation.set(count.catalog_object_id, byLocation);
    }
    const previous = byLocation.get(count.location_id);
    const calculatedAt = parseCalculatedAt(count.calculated_at);
    byLocation.set(count.location_id, {
      // Paginated/repeated IN_STOCK rows for one location add up, matching
      // inventoryBalancesFromCounts.
      quantity: (previous?.quantity ?? 0) + quantity,
      // The location's watermark is the NEWEST calculated_at that contributed
      // to its total — an older sibling row must not drag the stamp backwards.
      calculatedAt: newerOf(previous?.calculatedAt ?? null, calculatedAt),
    });
  }

  return { byVariation, fetchedAt };
}

function parseCalculatedAt(
  value: string | null | undefined,
): Date | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

function newerOf(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return b.getTime() > a.getTime() ? b : a;
}

// -----------------------------------------------------------------------
// inventory.count.updated webhook
// -----------------------------------------------------------------------

// The shape Square hands us in the webhook payload. Unlike catalog events,
// this one carries the new counts outright, so applying it costs zero API
// calls.
export interface InventoryCountPayload {
  catalog_object_id?: string;
  catalog_object_type?: string;
  location_id?: string;
  state?: string;
  quantity?: string;
  // When Square computed this count — the ordering key for the Shopify-
  // authoritative mode's out-of-order guard (counts become DELTAS there,
  // and a stale one replayed would mint a phantom adjustment), and for the
  // read-model's per-location watermark below. Verified present in live
  // payloads; optional defensively, which just disables the guard for that
  // event.
  calculated_at?: string;
}

// Merges per-location counts into the cached variations and recomputes each
// total. Only IN_STOCK is tracked, matching fetchInventoryByLocation — a
// variation moving to some other state must have that location's count
// *removed*, not left at its old value, or the total silently overstates.
//
// Returns how many variation rows were actually updated. A count for a
// variation we haven't cached yet (a brand-new item whose delta hasn't landed)
// updates nothing, which is correct: the delta will fetch its inventory.
export async function applyInventoryCounts(
  shop: string,
  counts: InventoryCountPayload[],
): Promise<number> {
  // variationId -> (locationId -> incoming count). `quantity: null` means the
  // location left IN_STOCK and must be dropped from the cached map.
  const updates = new Map<string, Map<string, IncomingLocationCount>>();

  for (const count of counts) {
    const variationId = count.catalog_object_id;
    const locationId = count.location_id;
    if (!variationId || !locationId) continue;

    let entry = updates.get(variationId);
    if (!entry) {
      entry = new Map();
      updates.set(variationId, entry);
    }

    const calculatedAt = parseCalculatedAt(count.calculated_at);
    // One payload can carry several counts for the same variation+location
    // (different states, or a redelivery merged in). Keep the newest.
    const previous = entry.get(locationId);
    if (
      previous &&
      previous.calculatedAt &&
      calculatedAt &&
      calculatedAt.getTime() < previous.calculatedAt.getTime()
    ) {
      continue;
    }

    if (count.state !== "IN_STOCK") {
      entry.set(locationId, { quantity: null, calculatedAt });
      continue;
    }
    const quantity = Number(count.quantity ?? "0");
    if (!Number.isFinite(quantity)) continue;
    entry.set(locationId, { quantity, calculatedAt });
  }

  let updated = 0;
  for (const [squareVariationId, entry] of updates) {
    // Read-modify-write. Square delivers events concurrently and the webhook
    // route applies them detached, so two events for the same variation can
    // interleave; without the row lock the second write would be computed from
    // a base the first already replaced, silently dropping a location. SELECT
    // ... FOR UPDATE holds the row for the rest of the transaction, which also
    // serialises us against a concurrent refresh's variation write.
    //
    // The lock orders the writes but says nothing about which one is NEWER:
    // Square does not order its deliveries, and the durable webhook inbox can
    // replay one long after acceptance. So the merge also compares Square's
    // per-location `calculated_at` against the watermark stored alongside the
    // quantities and refuses any location whose incoming count is older
    // (to-do.md P2-6.1).
    const applied = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ inventory: unknown; inventoryCalculatedAt: unknown }>
      >`
        SELECT "inventory", "inventoryCalculatedAt" FROM "SquareVariation"
        WHERE "shop" = ${shop} AND "squareVariationId" = ${squareVariationId}
        FOR UPDATE
      `;
      // Not cached yet — a brand-new item whose delta hasn't landed. The delta
      // will fetch its inventory; inventing a row here would orphan it.
      if (rows.length === 0) return false;

      // The webhook reports only the locations that changed, so start from what
      // we already have rather than replacing the whole map.
      const merged = mergeLocationCounts(
        {
          inventory: asQuantityMap(rows[0].inventory),
          inventoryCalculatedAt: asStampMap(rows[0].inventoryCalculatedAt),
        },
        entry,
      );

      if (merged.staleLocationIds.length > 0) {
        logStaleInventorySkip({
          shop,
          squareVariationId,
          locationIds: merged.staleLocationIds,
        });
        // Every location in the payload was older than what is stored — there
        // is nothing left to write, and rewriting the unchanged map would
        // churn updatedAt for no reason.
        if (merged.staleLocationIds.length === entry.size) return false;
      }

      await tx.squareVariation.updateMany({
        where: { shop, squareVariationId },
        data: {
          inventory: merged.inventory ?? Prisma.DbNull,
          inventoryTotal: merged.inventoryTotal,
          inventoryCalculatedAt:
            merged.inventoryCalculatedAt ?? Prisma.DbNull,
        },
      });
      await tx.sidekickSkuEntry.updateMany({
        where: { shop, source: "SQUARE", sourceId: squareVariationId },
        data: { inventory: merged.inventoryTotal },
      });
      return true;
    });

    if (applied) updated += 1;
  }

  return updated;
}
