import { describe, expect, it } from "vitest";

import { moneyAxis } from "../app/components/analytics/SalesOverTimeCard";
import type { ChartPoint } from "../app/.server/analytics/aggregate";

// The y-axis handles negative days by MATERIALITY: a refund-heavy day worth
// half a step earns labeled rows below zero; a trivial dip only nudges the
// domain floor so the point renders — the axis itself stays anchored at $0
// and never mints a phantom empty negative row (the owner-reported bug).

function point(ty: number, ly = 0): ChartPoint {
  return { day: "2026-07-01", comparisonDay: "2026-06-01", label: "Jul 1", ty, ly };
}

describe("moneyAxis", () => {
  it("starts at $0 for all-positive data", () => {
    const axis = moneyAxis([point(520_000), point(120_000)]);
    expect(axis.min).toBe(0);
    expect(axis.ticks[0]).toBe(0);
    expect(axis.max).toBeGreaterThanOrEqual(520_000);
  });

  it("nudges the floor for a trivially negative day without a negative tick", () => {
    // −$50 against a ~$6K scale: visible dip, no empty −$2K row.
    const axis = moneyAxis([point(520_000), point(-5_000)]);
    expect(axis.min).toBe(-5_000);
    expect(axis.ticks[0]).toBe(0); // no negative tick minted
    expect(axis.ticks).toHaveLength(4);
  });

  it("gives materially negative days real labeled rows", () => {
    const axis = moneyAxis([point(520_000), point(-150_000)]);
    expect(axis.ticks[0]).toBeLessThan(0);
    expect(axis.min).toBe(axis.ticks[0]);
    // The negative rows use the same step as the positive ones.
    expect(axis.ticks[1] - axis.ticks[0]).toBe(axis.ticks[2] - axis.ticks[1]);
  });

  it("keeps the placeholder scale for an empty window", () => {
    expect(moneyAxis([])).toEqual({ ticks: [0, 100, 200, 300], min: 0, max: 300 });
  });
});
