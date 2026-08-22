import { describe, expect, it } from "vitest";

import {
  itemStockStatus,
  variationStockStatus,
  type StockStatus,
  type VariationStockInput,
} from "../app/.server/square/stock-status";

const NOW = new Date("2026-07-28T12:00:00Z");
const LOCATIONS = ["LOC_A", "LOC_B"];

type VariationData = Record<string, unknown>;

function input(
  data: VariationData = {},
  overrides: Partial<VariationStockInput> = {},
): VariationStockInput {
  return {
    stockable: true,
    inventoryTotal: null,
    inventory: null,
    rawJson: { type: "ITEM_VARIATION", id: "V1", item_variation_data: data },
    ...overrides,
  };
}

describe("variationStockStatus", () => {
  it("reads a tracked variation stocked at every present location as its count", () => {
    const status = variationStockStatus(
      input(
        { track_inventory: true },
        { inventoryTotal: 7, inventory: { LOC_A: 4, LOC_B: 3 } },
      ),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "count", total: 7, partial: false });
  });

  it("flags partial when a present location is out while stock remains", () => {
    const status = variationStockStatus(
      input(
        { track_inventory: true },
        { inventoryTotal: 12, inventory: { LOC_A: 12 } },
      ),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "count", total: 12, partial: true });
  });

  it("does not flag partial for a location whose override disables tracking", () => {
    const status = variationStockStatus(
      input(
        {
          track_inventory: true,
          location_overrides: [
            { location_id: "LOC_B", track_inventory: false },
          ],
        },
        { inventoryTotal: 12, inventory: { LOC_A: 12 } },
      ),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "count", total: 12, partial: false });
  });

  it("treats tracking enabled only via a location override as tracked", () => {
    const status = variationStockStatus(
      input(
        {
          location_overrides: [{ location_id: "LOC_A", track_inventory: true }],
        },
        { inventoryTotal: 3, inventory: { LOC_A: 3 } },
      ),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "count", total: 3, partial: false });
  });

  it("counts a tracked variation with no inventory record as zero, not unknown", () => {
    const status = variationStockStatus(
      input({ track_inventory: true }),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "count", total: 0, partial: false });
  });

  it("never tracks a non-stockable variation even when the flag is set", () => {
    const status = variationStockStatus(
      input({ track_inventory: true }, { stockable: false }),
      LOCATIONS,
      NOW,
    );
    expect(status).toEqual({ kind: "available" });
  });

  it("reads an untracked variation as Available", () => {
    expect(variationStockStatus(input(), LOCATIONS, NOW)).toEqual({
      kind: "available",
    });
  });

  it("survives a missing or malformed rawJson as Available", () => {
    expect(
      variationStockStatus(input({}, { rawJson: null }), LOCATIONS, NOW),
    ).toEqual({ kind: "available" });
  });

  it("is Sold out only when every present location is marked sold out", () => {
    const oneLocation = variationStockStatus(
      input({
        location_overrides: [{ location_id: "LOC_A", sold_out: true }],
      }),
      LOCATIONS,
      NOW,
    );
    expect(oneLocation).toEqual({ kind: "available" });

    const everywhere = variationStockStatus(
      input({
        location_overrides: [
          { location_id: "LOC_A", sold_out: true },
          { location_id: "LOC_B", sold_out: true },
        ],
      }),
      LOCATIONS,
      NOW,
    );
    expect(everywhere).toEqual({ kind: "soldOut" });
  });

  it("ignores an expired timed sold-out toggle but honors a future one", () => {
    const overrides = (validUntil: string) => ({
      location_overrides: LOCATIONS.map((location_id) => ({
        location_id,
        sold_out: true,
        sold_out_valid_until: validUntil,
      })),
    });
    expect(
      variationStockStatus(input(overrides("2026-07-28T11:00:00Z")), LOCATIONS, NOW),
    ).toEqual({ kind: "available" });
    expect(
      variationStockStatus(input(overrides("2026-07-28T13:00:00Z")), LOCATIONS, NOW),
    ).toEqual({ kind: "soldOut" });
  });

  it("never reads an item present nowhere as sold out or partial", () => {
    expect(
      variationStockStatus(
        input(
          {
            track_inventory: true,
            location_overrides: [{ location_id: "LOC_A", sold_out: true }],
          },
          { inventoryTotal: 5, inventory: { LOC_A: 5 } },
        ),
        [],
        NOW,
      ),
    ).toEqual({ kind: "count", total: 5, partial: false });
  });
});

describe("itemStockStatus", () => {
  const count = (total: number, partial = false): StockStatus => ({
    kind: "count",
    total,
    partial,
  });

  it("sums tracked variations, partial when one of them is sold out", () => {
    expect(itemStockStatus([count(2), count(3)])).toEqual(count(5));
    expect(itemStockStatus([count(0), count(12)])).toEqual(count(12, true));
  });

  it("stays partial when any variation is partial across locations", () => {
    expect(itemStockStatus([count(2), count(3, true)])).toEqual(
      count(5, true),
    );
  });

  it("is partial when an untracked sibling is fully sold out", () => {
    expect(itemStockStatus([count(4), { kind: "soldOut" }])).toEqual(
      count(4, true),
    );
    expect(itemStockStatus([count(4), { kind: "available" }])).toEqual(
      count(4),
    );
  });

  it("reads a zero rollup as a plain zero count, never partial", () => {
    expect(itemStockStatus([count(0), { kind: "soldOut" }])).toEqual(count(0));
  });

  it("reads an all-untracked item as Available unless every variation is sold out", () => {
    expect(
      itemStockStatus([{ kind: "available" }, { kind: "soldOut" }]),
    ).toEqual({ kind: "available" });
    expect(itemStockStatus([{ kind: "soldOut" }, { kind: "soldOut" }])).toEqual(
      { kind: "soldOut" },
    );
  });

  it("reads an item with no variations as Available, not vacuously sold out", () => {
    expect(itemStockStatus([])).toEqual({ kind: "available" });
  });
});
