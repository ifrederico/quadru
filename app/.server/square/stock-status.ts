// Derives the Square item library's Status column from cached catalog rows,
// mirroring the Square Dashboard's own semantics: a variation that TRACKS
// inventory reads as a count ("N available" / "Sold out" at zero, caution tone
// when the Dashboard would warn "Some locations or variations are sold out");
// an UNTRACKED variation has no count at all and reads as purchasability
// instead — "Available" unless the merchant flipped the manual sold-out toggle
// (the sold_out location override) everywhere the item is present. Untracked
// is a Square configuration, not missing data, so it must never render as an
// empty cell.

import type { CatalogObject } from "./catalog";
import { asQuantityMap } from "./source-revision";

export type StockStatus =
  | { kind: "count"; total: number; partial: boolean }
  | { kind: "available" }
  | { kind: "soldOut" };

export interface VariationStockInput {
  stockable: boolean;
  inventoryTotal: number | null;
  /** SquareVariation.inventory — { [locationId]: quantity } JSON column. */
  inventory: unknown;
  /** SquareVariation.rawJson — the ITEM_VARIATION catalog object. */
  rawJson: unknown;
}

type VariationData = NonNullable<CatalogObject["item_variation_data"]>;
type LocationOverride = NonNullable<VariationData["location_overrides"]>[number];

function variationData(rawJson: unknown): VariationData {
  if (!rawJson || typeof rawJson !== "object") return {};
  return (rawJson as CatalogObject).item_variation_data ?? {};
}

// The sold-out toggle is timed when sold_out_valid_until is set: Square
// auto-restocks the moment it passes, so an expired stamp reads as available.
// A stamp we cannot parse errs toward sold out — that is what the merchant
// last asked for.
function soldOutAt(override: LocationOverride | undefined, now: Date): boolean {
  if (override?.sold_out !== true) return false;
  if (!override.sold_out_valid_until) return true;
  const until = Date.parse(override.sold_out_valid_until);
  return Number.isNaN(until) ? true : until > now.getTime();
}

/**
 * One variation's status. `presenceLocationIds` is the ITEM's resolved
 * presence set (all connected locations when present_at_all_locations) — the
 * per-location rollups follow the Dashboard's all-locations view: "Sold out"
 * only when no present location can sell the variation, caution tone when
 * some can and some cannot.
 */
export function variationStockStatus(
  variation: VariationStockInput,
  presenceLocationIds: string[],
  now: Date,
): StockStatus {
  const data = variationData(variation.rawJson);
  const overrides = data.location_overrides ?? [];
  const overrideByLocation = new Map(
    overrides
      .filter((override) => override.location_id)
      .map((override) => [override.location_id as string, override]),
  );
  const quantities = asQuantityMap(variation.inventory) ?? {};

  // Whether one location can sell the variation. Tracking is decided per
  // location (the variation-level flag, overridable per location): a tracked
  // location is sold out at zero — absent from the count map means never
  // stocked, which Square counts as zero, not unknown — while an untracked
  // one is only sold out through the manual toggle.
  const soldOutHere = (locationId: string): boolean => {
    const override = overrideByLocation.get(locationId);
    const trackedHere =
      variation.stockable &&
      (override?.track_inventory ?? data.track_inventory) === true;
    if (trackedHere) return (quantities[locationId] ?? 0) <= 0;
    return soldOutAt(override, now);
  };

  const tracked =
    variation.stockable &&
    (data.track_inventory === true ||
      overrides.some((override) => override.track_inventory === true));

  if (tracked) {
    const total = variation.inventoryTotal ?? 0;
    return {
      kind: "count",
      total,
      partial: total > 0 && presenceLocationIds.some(soldOutHere),
    };
  }

  const soldOutEverywhere =
    presenceLocationIds.length > 0 && presenceLocationIds.every(soldOutHere);
  return soldOutEverywhere ? { kind: "soldOut" } : { kind: "available" };
}

/**
 * The item row's rollup of its variations' statuses. Any tracked variation
 * makes the item read as a count (the tracked sum — matching the page's
 * long-standing rollup), partial when stock remains but some variation or
 * location is sold out — the Dashboard's "Some locations or variations are
 * sold out" caution. An all-untracked item reads as purchasability and is
 * only "Sold out" when every variation is.
 */
export function itemStockStatus(statuses: StockStatus[]): StockStatus {
  const counts = statuses.filter(
    (status): status is Extract<StockStatus, { kind: "count" }> =>
      status.kind === "count",
  );
  if (counts.length > 0) {
    const total = counts.reduce((sum, status) => sum + status.total, 0);
    const anySoldOut = statuses.some(
      (status) =>
        status.kind === "soldOut" ||
        (status.kind === "count" && status.total <= 0),
    );
    return {
      kind: "count",
      total,
      partial:
        total > 0 && (anySoldOut || counts.some((status) => status.partial)),
    };
  }
  return statuses.length > 0 &&
    statuses.every((status) => status.kind === "soldOut")
    ? { kind: "soldOut" }
    : { kind: "available" };
}
