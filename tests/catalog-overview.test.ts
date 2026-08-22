import { afterEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import type {
  ComparisonContext,
  ProductComparison,
} from "../app/.server/catalog-compare";
import {
  buildCatalogMetrics,
  countCatalogViews,
} from "../app/.server/catalog-overview";

const db = prisma as unknown as PrismaMock;

afterEach(() => {
  vi.useRealTimers();
});

/** The counting only reads kinds, sizes, and stats, so stubs suffice. */
function makeContext(): ComparisonContext {
  const comparison = (kind: ProductComparison["kind"]) =>
    ({ kind }) as ProductComparison;
  return {
    summaries: new Map([
      ["p1", {}],
      ["p2", {}],
      ["p3", {}],
      ["p4", {}],
    ]),
    comparisons: new Map([
      ["p1", comparison("matched")],
      ["p2", comparison("differences")],
      ["p3", comparison("only_shopify")],
      ["p4", comparison("rule_covered")],
    ]),
    onlySquare: [{}, {}],
    stats: {
      shopifyProducts: 4,
      matched: 1,
      differences: 1,
      suggested: 1,
      onlyShopify: 1,
      onlySquare: 1,
      ruleCovered: 1,
      sweepPartial: false,
    },
    shopCurrency: "USD",
    squareRuleViolations: new Set(),
    squareRuleCovered: new Set(["sq-covered"]),
  } as unknown as ComparisonContext;
}

describe("countCatalogViews", () => {
  it("mirrors the Catalog page's view row counts", () => {
    expect(countCatalogViews(makeContext())).toEqual({
      // 4 Shopify summaries + 2 Square-only items.
      all: 6,
      matched: 1,
      // Real drift plus suggestions awaiting confirmation.
      differences: 2,
      // Rule-covered products stay visible under Shopify only.
      only_shopify: 2,
      // Rule-covered Square items stay visible under Square only.
      only_square: 2,
    });
  });
});

describe("buildCatalogMetrics", () => {
  it("pairs every view's count with the delta for each range", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00Z"));
    // Live counts: all 6, matched 1, differences 2, only_shopify 2,
    // only_square 2 (see countCatalogViews above). History: yesterday is
    // the "today" baseline; the 7-days-ago row serves last7 exactly and
    // last30 via the oldest-row fallback.
    db.catalogCountsDay.findMany.mockResolvedValueOnce([
      {
        shop: "shop-a",
        day: "2026-07-10",
        counts: { all: 5, matched: 1, differences: 2, only_shopify: 2, only_square: 3 },
      },
      {
        shop: "shop-a",
        day: "2026-07-04",
        counts: { all: 2, matched: 0, differences: 0, only_shopify: 1 },
      },
    ]);

    const metrics = await buildCatalogMetrics(
      "shop-a",
      countCatalogViews(makeContext()),
      true,
    );

    expect(db.catalogCountsDay.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop_day: { shop: "shop-a", day: "2026-07-11" } },
      }),
    );
    expect(
      metrics.map((m) => [m.view, m.count, m.deltas]),
    ).toEqual([
      ["all", 6, { today: 1, last7: 4, last30: 4 }],
      ["matched", 1, { today: 0, last7: 1, last30: 1 }],
      ["differences", 2, { today: 0, last7: 2, last30: 2 }],
      ["only_shopify", 2, { today: 0, last7: 1, last30: 1 }],
      // The 7-days-ago row has no only_square key: treated as 0.
      ["only_square", 2, { today: -1, last7: 2, last30: 2 }],
    ]);
    expect(metrics.every((m) => m.label && m.definition)).toBe(true);
  });

  it("shows zero deltas on the first day via the seeded baseline", async () => {
    const metrics = await buildCatalogMetrics(
      "shop-a",
      countCatalogViews(makeContext()),
      true,
    );

    // The first counts seen get frozen as yesterday's baseline, so day-one
    // deltas start at zero and move as soon as something changes.
    for (const metric of metrics) {
      expect(metric.deltas).toEqual({ today: 0, last7: 0, last30: 0 });
    }
  });
});
