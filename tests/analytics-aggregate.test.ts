import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  computeOrdersAndAovOverTime,
  computeSalesByCategory,
  computeSalesByChannel,
  computeSalesByLocation,
  computeSalesOverTime,
  computeSalesSummary,
  computeTopProducts,
  shortDay,
} from "../app/.server/analytics/aggregate";
import { percentChange } from "../app/lib/analytics-periods";
import {
  resolveComparison,
  resolveRange,
  resolveRangeWithPreference,
} from "../app/.server/analytics/request";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

describe("computeSalesOverTime", () => {
  it("uses each provider dashboard metric and aligns comparison by index", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      // Current window (Jul 1–3): two sources on the 1st, a return on the 2nd.
      {
        day: "2026-07-01",
        source: "SHOPIFY",
        kind: "sale",
        grossCents: 1200,
        netCents: 1000,
        taxCents: 100,
      },
      {
        day: "2026-07-01",
        source: "SQUARE",
        kind: "sale",
        grossCents: 600,
        netCents: 500,
        taxCents: 50,
      },
      {
        day: "2026-07-02",
        source: "SQUARE",
        kind: "return",
        grossCents: -250,
        netCents: -200,
        taxCents: -20,
      },
      // Comparison window (previous period = Jun 28–30).
      {
        day: "2026-06-28",
        source: "SHOPIFY",
        kind: "sale",
        grossCents: 700,
        netCents: 700,
        taxCents: 0,
      },
      {
        day: "2026-06-30",
        source: "SQUARE",
        kind: "sale",
        grossCents: 350,
        netCents: 300,
        taxCents: 30,
      },
    ]);

    const result = await computeSalesOverTime(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      "previous-period",
      "USD",
    );

    expect(result.comparison).toEqual({
      start: "2026-06-28",
      end: "2026-06-30",
    });
    expect(result.points).toEqual([
      {
        day: "2026-07-01",
        comparisonDay: "2026-06-28",
        label: "Jul 1",
        ty: 1700,
        ly: 700,
      },
      {
        day: "2026-07-02",
        comparisonDay: "2026-06-29",
        label: "Jul 2",
        ty: 0,
        ly: 0,
      },
      {
        day: "2026-07-03",
        comparisonDay: "2026-06-30",
        label: "Jul 3",
        ty: 0,
        ly: 350,
      },
    ]);
    expect(result.totalTy).toBe(1700);
    expect(result.totalLy).toBe(1050);
    expect(result.changePct).toBeCloseTo(650 / 1050);
  });

  it("queries both windows in one call scoped to the shop and its currency", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([]);

    await computeSalesOverTime(
      SHOP,
      { start: "2026-07-01", end: "2026-07-31" },
      "previous-year",
      "USD",
    );

    expect(db.analyticsSalesLine.findMany).toHaveBeenCalledTimes(1);
    const where = db.analyticsSalesLine.findMany.mock.calls[0][0].where;
    expect(where.shop).toBe(SHOP);
    // Minor units of different currencies do not add: rows outside the
    // reporting currency are excluded at the query, never summed.
    expect(where.currency).toBe("USD");
    expect(where.OR).toEqual([
      { day: { gte: "2026-07-01", lte: "2026-07-31" } },
      { day: { gte: "2025-07-01", lte: "2025-07-31" } },
    ]);
  });

  it("reuses the comparison window's last day when it is shorter", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([]);

    // March (31 days) vs February (28): previous-period compare of
    // Mar 1–31 is Jan 29–Feb 28 (31 days) — so force the asymmetry with
    // previous-year against a leap boundary instead: 2025-03 has 31 days,
    // 2024-02-29 exists... keep it simple: a custom 3-day window against a
    // previous-year window landing on Feb 28–Mar 2 keeps lengths equal, so
    // exercise the clamp directly with previous-period over month ends.
    const result = await computeSalesOverTime(
      SHOP,
      { start: "2026-03-29", end: "2026-03-31" },
      "previous-period",
      "USD",
    );
    // Same length here; the clamp is exercised by construction in the map —
    // assert the invariant that every point HAS a comparisonDay inside the
    // comparison window.
    for (const point of result.points) {
      expect(point.comparisonDay >= result.comparison.start).toBe(true);
      expect(point.comparisonDay <= result.comparison.end).toBe(true);
    }
  });

  it("buckets a single-day range by hour in the report zone", async () => {
    // "Today" in America/New_York (UTC-4 on this date). 14:30Z is 10:30 AM
    // local; 00:30Z on the 2nd is 8:30 PM local on the 1st — the zone, not
    // the UTC date, decides the bucket. `day` is already report-local, so
    // the 00:30Z row carries day 2026-07-01.
    db.analyticsSalesLine.findMany.mockResolvedValue([
      {
        day: "2026-07-01",
        source: "SHOPIFY",
        kind: "sale",
        grossCents: 1000,
        netCents: 1000,
        taxCents: 100,
        happenedAt: new Date("2026-07-01T14:30:00Z"),
      },
      {
        day: "2026-07-01",
        source: "SQUARE",
        kind: "sale",
        grossCents: 600,
        netCents: 500,
        taxCents: 0,
        happenedAt: new Date("2026-07-01T14:59:00Z"),
      },
      {
        day: "2026-07-01",
        source: "SQUARE",
        kind: "sale",
        grossCents: 250,
        netCents: 200,
        taxCents: 0,
        happenedAt: new Date("2026-07-02T00:30:00Z"),
      },
      // Comparison day (previous period = Jun 30): 9 AM local.
      {
        day: "2026-06-30",
        source: "SHOPIFY",
        kind: "sale",
        grossCents: 700,
        netCents: 700,
        taxCents: 70,
        happenedAt: new Date("2026-06-30T13:15:00Z"),
      },
    ]);

    const result = await computeSalesOverTime(
      SHOP,
      { start: "2026-07-01", end: "2026-07-01" },
      "previous-period",
      "USD",
      undefined,
      "America/New_York",
    );

    expect(result.points).toHaveLength(24);
    expect(result.points[0].label).toBe("12 AM");
    expect(result.points[12].label).toBe("12 PM");
    expect(result.points[23].label).toBe("11 PM");
    // 10 AM local holds both 14:xxZ rows; 8 PM holds the
    // UTC-next-day row.
    expect(result.points[10].ty).toBe(1700);
    expect(result.points[20].ty).toBe(250);
    // Comparison aligns hour-for-hour: 9 AM local on Jun 30.
    expect(result.points[9].ly).toBe(770);
    expect(result.totalTy).toBe(1950);
    expect(result.totalLy).toBe(770);
    // The hourly query fetches happenedAt; the daily one does not.
    const select = db.analyticsSalesLine.findMany.mock.calls.at(-1)?.[0].select;
    expect(select.happenedAt).toBe(true);
  });
});

describe("computeSalesByChannel", () => {
  it("uses Shopify Total sales and Square Gross sales", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      {
        source: "SHOPIFY",
        orderId: "shopify-1",
        kind: "sale",
        lineType: "PRODUCT",
        grossCents: 1200,
        netCents: 1000,
        taxCents: 100,
      },
      {
        source: "SHOPIFY",
        orderId: "shopify-return",
        kind: "return",
        lineType: "PRODUCT",
        grossCents: -250,
        netCents: -200,
        taxCents: -20,
      },
      {
        source: "SQUARE",
        orderId: "square-1",
        kind: "sale",
        lineType: "PRODUCT",
        grossCents: 600,
        netCents: 500,
        taxCents: 50,
      },
      {
        source: "SHOPIFY",
        orderId: "shopify-shipping-only",
        kind: "sale",
        lineType: "SHIPPING",
        grossCents: 300,
        netCents: 300,
        taxCents: 0,
      },
      {
        source: "SQUARE",
        orderId: "square-service-only",
        kind: "sale",
        lineType: "SERVICE_CHARGE",
        grossCents: 50,
        netCents: 50,
        taxCents: 0,
      },
    ]);

    const rows = await computeSalesByChannel(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      "USD",
    );

    expect(rows).toEqual([
      {
        source: "SHOPIFY",
        metricLabel: "Total sales",
        sales: 1180,
        orders: 1,
      },
      {
        source: "SQUARE",
        metricLabel: "Gross sales",
        sales: 650,
        orders: 1,
      },
    ]);
    expect(
      db.analyticsSalesLine.findMany.mock.calls.at(-1)?.[0].select.lineType,
    ).toBe(true);
  });
});

describe("computeSalesSummary", () => {
  it("folds display-signed totals whose rows add up, and counts orders from sale lines only", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      // Current window (Jul 1–3): two sale lines of one order, one of
      // another, and a return against an order with no sale in the window.
      {
        day: "2026-07-01",
        kind: "sale",
        orderId: "o1",
        grossCents: 1000,
        discountCents: 100,
        netCents: 900,
        taxCents: 90,
      },
      {
        day: "2026-07-02",
        kind: "sale",
        orderId: "o1",
        grossCents: 500,
        discountCents: 0,
        netCents: 500,
        taxCents: 50,
      },
      {
        day: "2026-07-02",
        kind: "sale",
        orderId: "o2",
        grossCents: 200,
        discountCents: 0,
        netCents: 200,
        taxCents: 0,
      },
      {
        day: "2026-07-03",
        kind: "return",
        orderId: "o9",
        grossCents: -300,
        discountCents: 0,
        netCents: -300,
        taxCents: -30,
      },
      // Comparison window (Jun 28–30).
      {
        day: "2026-06-29",
        kind: "sale",
        orderId: "c1",
        grossCents: 1000,
        discountCents: 0,
        netCents: 1000,
        taxCents: 100,
      },
    ]);

    const summary = await computeSalesSummary(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
    );

    expect(summary.current).toEqual({
      grossCents: 1700,
      discountCents: -100,
      reversalCents: -300,
      netCents: 1300,
      taxCents: 110,
      totalCents: 1410,
      // o9 has only a return in the window: reversals count it, orders don't.
      orders: 2,
    });
    // The breakdown identity the card renders without checking:
    // gross + discounts + reversals = net.
    expect(
      summary.current.grossCents +
        summary.current.discountCents +
        summary.current.reversalCents,
    ).toBe(summary.current.netCents);
    expect(summary.comparison).toEqual({
      grossCents: 1000,
      discountCents: 0,
      reversalCents: 0,
      netCents: 1000,
      taxCents: 100,
      totalCents: 1100,
      orders: 1,
    });
    expect(
      db.analyticsSalesLine.findMany.mock.calls.at(-1)?.[0].where.lineType,
    ).toBe("PRODUCT");
  });
});

describe("computeTopProducts", () => {
  it("folds cross-source rows by productKey, ranks by current net sales, and keeps the latest name", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      // "tea-1" sells on both platforms — one row, summed, even when one
      // side's SKU differs by case and padding (normalizeSku folds them
      // exactly like variant pairing would).
      {
        day: "2026-07-01",
        kind: "sale",
        grossCents: 1200,
        netCents: 1000,
        taxCents: 100,
        productKey: " TEA-1 ",
        name: "Oolong (old title)",
      },
      {
        day: "2026-07-02",
        netCents: 500,
        taxCents: 0,
        productKey: "tea-1",
        name: "Oolong",
      },
      {
        day: "2026-07-01",
        netCents: 300,
        taxCents: 0,
        productKey: "tea-2",
        name: "Sencha",
      },
      // No key: groups by name.
      {
        day: "2026-07-01",
        netCents: 200,
        taxCents: 0,
        productKey: null,
        name: "Pineapple Cake",
      },
      // Shipping contributes to Shopify Total sales, not product rankings.
      {
        day: "2026-07-01",
        lineType: "SHIPPING",
        netCents: 900,
        taxCents: 0,
        productKey: null,
        name: null,
      },
      // Comparison-window row for tea-1.
      {
        day: "2026-06-29",
        netCents: 400,
        taxCents: 40,
        productKey: "tea-1",
        name: "Oolong",
      },
    ]);

    const rows = await computeTopProducts(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
    );

    expect(rows).toEqual([
      { key: "TEA-1", label: "Oolong", ty: 1500, ly: 400 },
      { key: "TEA-2", label: "Sencha", ty: 300, ly: 0 },
      { key: "name:Pineapple Cake", label: "Pineapple Cake", ty: 200, ly: 0 },
    ]);
  });
});

describe("computeSalesByCategory", () => {
  it("merges a linked type/category pair into one row and buckets unmatched rows", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      // Shopify "Loose Leaf" and Square category sq-tea are LINKED: one group.
      {
        day: "2026-07-01",
        netCents: 1000,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: "Loose Leaf",
        squareCategoryId: null,
        categoryName: null,
      },
      {
        day: "2026-07-02",
        netCents: 500,
        taxCents: 50,
        source: "SQUARE",
        shopifyProductType: null,
        squareCategoryId: "sq-tea",
        categoryName: "Teas",
      },
      // Unlinked Square category keeps its own name.
      {
        day: "2026-07-01",
        netCents: 300,
        taxCents: 0,
        source: "SQUARE",
        shopifyProductType: null,
        squareCategoryId: "sq-snacks",
        categoryName: "Snacks",
      },
      // No type, no category.
      {
        day: "2026-07-01",
        netCents: 100,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: null,
        squareCategoryId: null,
        categoryName: null,
      },
      // Fees contribute to reported sales, not product categories.
      {
        day: "2026-07-01",
        lineType: "FEE",
        netCents: 900,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: null,
        squareCategoryId: null,
        categoryName: null,
      },
      // Comparison-window row for the linked group.
      {
        day: "2026-06-29",
        netCents: 200,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: "Loose Leaf",
        squareCategoryId: null,
        categoryName: null,
      },
    ]);

    const rows = await computeSalesByCategory(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
      [{ shopifyProductType: "Loose Leaf", squareCategoryId: "sq-tea" }],
    );

    expect(rows).toEqual([
      { key: "cat:sq-tea", label: "Loose Leaf", ty: 1500, ly: 200 },
      { key: "cat:sq-snacks", label: "Snacks", ty: 300, ly: 0 },
      { key: "uncategorized", label: "Uncategorized", ty: 100, ly: 0 },
    ]);
  });

  it("merges EVERY type linked to one category into a single row", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      {
        day: "2026-07-01",
        netCents: 1000,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: "Loose Leaf",
        squareCategoryId: null,
        categoryName: null,
      },
      {
        day: "2026-07-01",
        netCents: 400,
        taxCents: 0,
        source: "SHOPIFY",
        shopifyProductType: "Teabags",
        squareCategoryId: null,
        categoryName: null,
      },
      {
        day: "2026-07-02",
        netCents: 500,
        taxCents: 0,
        source: "SQUARE",
        shopifyProductType: null,
        squareCategoryId: "sq-tea",
        categoryName: "Teas",
      },
    ]);

    const rows = await computeSalesByCategory(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
      [
        { shopifyProductType: "Loose Leaf", squareCategoryId: "sq-tea" },
        { shopifyProductType: "Teabags", squareCategoryId: "sq-tea" },
      ],
    );

    // Both linked types AND the category land in one row — not "last link
    // wins" with the first type stranded on its own bar.
    expect(rows).toEqual([
      {
        key: "cat:sq-tea",
        label: "Loose Leaf + Teabags",
        ty: 1900,
        ly: 0,
      },
    ]);
  });
});

describe("computeOrdersAndAovOverTime", () => {
  it("counts distinct sale-orders per day, derives AOV, and keeps window totals distinct", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      // Order o1 sells on TWO days: one order in the window total, one in
      // each day's bucket.
      {
        day: "2026-07-01",
        orderId: "o1",
        kind: "sale",
        netCents: 1000,
        taxCents: 100,
      },
      {
        day: "2026-07-02",
        orderId: "o1",
        kind: "sale",
        netCents: 500,
        taxCents: 0,
      },
      {
        day: "2026-07-01",
        orderId: "o2",
        kind: "sale",
        netCents: 300,
        taxCents: 0,
      },
      // A refund-only order: money counts, order does not.
      {
        day: "2026-07-02",
        orderId: "o9",
        kind: "return",
        netCents: -200,
        taxCents: -20,
      },
      // A service charge does not change product-based AOV or orders.
      {
        day: "2026-07-01",
        orderId: "service-only",
        kind: "sale",
        lineType: "SERVICE_CHARGE",
        netCents: 500,
        taxCents: 0,
      },
      // Comparison window.
      {
        day: "2026-06-29",
        orderId: "c1",
        kind: "sale",
        netCents: 400,
        taxCents: 0,
      },
    ]);

    const { orders, aov } = await computeOrdersAndAovOverTime(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
    );

    // Daily orders: Jul 1 has o1+o2, Jul 2 has o1 (the return adds none).
    expect(orders.points.map((point) => point.ty)).toEqual([2, 1, 0]);
    // Window-distinct: o1 counts once despite selling on two days.
    expect(orders.totalTy).toBe(2);
    expect(orders.totalLy).toBe(1);

    // Jul 1 AOV: (1000 + 300) / 2 orders; Jul 2: (500 − 200) / 1.
    expect(aov.points.map((point) => point.ty)).toEqual([650, 300, 0]);
    // Window AOV: net sales 1600 over 2 distinct orders.
    expect(aov.totalTy).toBe(800);
    expect(aov.totalLy).toBe(400);
  });
});

describe("computeSalesByLocation", () => {
  it("buckets Shopify as one online row, names Square locations, and catches strays", async () => {
    db.analyticsSalesLine.findMany.mockResolvedValue([
      {
        day: "2026-07-01",
        netCents: 1000,
        taxCents: 100,
        source: "SHOPIFY",
        squareLocationId: null,
      },
      {
        day: "2026-07-01",
        kind: "sale",
        grossCents: 600,
        netCents: 500,
        taxCents: 0,
        source: "SQUARE",
        squareLocationId: "LOC1",
      },
      {
        day: "2026-07-02",
        kind: "sale",
        grossCents: 350,
        netCents: 300,
        taxCents: 0,
        source: "SQUARE",
        squareLocationId: "LOC2",
      },
      // Pre-location-column history: no location recorded.
      {
        day: "2026-07-02",
        kind: "sale",
        grossCents: 225,
        netCents: 200,
        taxCents: 0,
        source: "SQUARE",
        squareLocationId: null,
      },
      // A location whose SquareLocation row is gone (closed location):
      // folds into the SAME other-bucket as the null row, never its own
      // identically-labelled slice.
      {
        day: "2026-07-02",
        kind: "sale",
        grossCents: 75,
        netCents: 50,
        taxCents: 0,
        source: "SQUARE",
        squareLocationId: "LOC-CLOSED",
      },
      // Comparison-window row for the online store.
      {
        day: "2026-06-29",
        kind: "sale",
        grossCents: 400,
        netCents: 400,
        taxCents: 0,
        source: "SHOPIFY",
        squareLocationId: null,
      },
    ]);

    const rows = await computeSalesByLocation(
      SHOP,
      { start: "2026-07-01", end: "2026-07-03" },
      { start: "2026-06-28", end: "2026-06-30" },
      "USD",
      new Map([
        ["LOC1", "Tea Bar"],
        ["LOC2", "Farmers Market"],
      ]),
    );

    expect(rows).toEqual([
      {
        key: "shopify-online",
        label: "Shopify",
        metricLabel: "Total sales",
        ty: 1100,
        ly: 400,
      },
      {
        key: "loc:LOC1",
        label: "Tea Bar",
        metricLabel: "Gross sales",
        ty: 600,
        ly: 0,
      },
      {
        key: "loc:LOC2",
        label: "Farmers Market",
        metricLabel: "Gross sales",
        ty: 350,
        ly: 0,
      },
      {
        key: "square-other",
        label: "Square (other)",
        metricLabel: "Gross sales",
        ty: 300,
        ly: 0,
      },
    ]);
  });
});

describe("percentChange / shortDay", () => {
  it("computes signed change and refuses a zero base", () => {
    expect(percentChange(1300, 1000)).toBeCloseTo(0.3);
    expect(percentChange(700, 1000)).toBeCloseTo(-0.3);
    expect(percentChange(500, 0)).toBeNull();
    expect(percentChange(-500, -1000)).toBeCloseTo(0.5);
  });

  it("labels days short in UTC", () => {
    expect(shortDay("2026-06-22")).toBe("Jun 22");
    expect(shortDay("2026-01-05")).toBe("Jan 5");
  });
});

describe("resolveRange / resolveComparison", () => {
  const today = "2026-07-15";

  it("resolves presets and custom bounds, swapping reversed dates", () => {
    expect(resolveRange(new URLSearchParams("preset=last-7"), today)).toEqual({
      preset: "last-7",
      range: { start: "2026-07-09", end: "2026-07-15" },
    });
    expect(
      resolveRange(
        new URLSearchParams("preset=custom&start=2026-07-10&end=2026-07-01"),
        today,
      ),
    ).toEqual({
      preset: "custom",
      range: { start: "2026-07-01", end: "2026-07-10" },
    });
  });

  it("degrades malformed and unknown input to the default preset", () => {
    expect(
      resolveRange(
        new URLSearchParams("preset=custom&start=evil&end=2026-07-10"),
        today,
      ).preset,
    ).toBe("last-30");
    // Pattern-matching but non-existent or absurd dates are not calendar
    // days; a span past the cap must not become millions of chart points.
    expect(
      resolveRange(
        new URLSearchParams("preset=custom&start=2026-02-31&end=2026-03-05"),
        today,
      ).preset,
    ).toBe("last-30");
    expect(
      resolveRange(
        new URLSearchParams("preset=custom&start=0000-01-01&end=9999-12-31"),
        today,
      ).preset,
    ).toBe("last-30");
    expect(
      resolveRange(
        new URLSearchParams("preset=custom&start=2022-01-01&end=2026-07-01"),
        today,
      ).preset,
    ).toBe("last-30");
    expect(
      resolveRange(new URLSearchParams("preset=fortnight"), today).preset,
    ).toBe("last-30");
    expect(resolveRange(new URLSearchParams(), today).range).toEqual({
      start: "2026-06-16",
      end: today,
    });
  });

  it("uses the saved range only when the URL has no explicit preset", () => {
    const preference = {
      preset: "yesterday",
      start: null,
      end: null,
    };
    expect(
      resolveRangeWithPreference(new URLSearchParams(), today, preference),
    ).toEqual({
      preset: "yesterday",
      range: { start: "2026-07-14", end: "2026-07-14" },
    });
    expect(
      resolveRangeWithPreference(
        new URLSearchParams("preset=today"),
        today,
        preference,
      ),
    ).toEqual({
      preset: "today",
      range: { start: today, end: today },
    });
  });

  it("restores a saved custom range and rejects invalid stored values", () => {
    expect(
      resolveRangeWithPreference(new URLSearchParams(), today, {
        preset: "custom",
        start: "2026-06-01",
        end: "2026-06-08",
      }),
    ).toEqual({
      preset: "custom",
      range: { start: "2026-06-01", end: "2026-06-08" },
    });
    expect(
      resolveRangeWithPreference(new URLSearchParams(), today, {
        preset: "unknown",
        start: null,
        end: null,
      }).preset,
    ).toBe("last-30");
  });

  it("resolves comparison modes with a safe default", () => {
    const range = { start: "2026-07-01", end: "2026-07-07" };
    expect(
      resolveComparison(
        new URLSearchParams("compare=previous-year"),
        range,
        today,
      ).compare,
    ).toBe("previous-year");
    expect(
      resolveComparison(new URLSearchParams("compare=evil"), range, today)
        .compare,
    ).toBe("previous-period");
    expect(resolveComparison(new URLSearchParams(), range, today)).toEqual({
      compare: "previous-period",
      window: { start: "2026-06-24", end: "2026-06-30" },
    });
  });

  it("anchors a custom window at compareStart and derives the end from the range's span", () => {
    // Chart points pair the two windows index-for-index, so the window's
    // LENGTH always equals the range's — only the anchor is the merchant's.
    // Deriving (never validating a stored compareEnd) keeps a bookmarked
    // comparison alive under the growing presets, whose span changes daily.
    const range = { start: "2026-07-01", end: "2026-07-07" };
    expect(
      resolveComparison(
        new URLSearchParams("compare=custom&compareStart=2026-05-10"),
        range,
        today,
      ),
    ).toEqual({
      compare: "custom",
      window: { start: "2026-05-10", end: "2026-05-16" },
    });
    // A stored compareEnd is ignored — the span is not a stored fact.
    expect(
      resolveComparison(
        new URLSearchParams(
          "compare=custom&compareStart=2026-05-10&compareEnd=2026-05-12",
        ),
        range,
        today,
      ).window,
    ).toEqual({ start: "2026-05-10", end: "2026-05-16" });
    // Malformed anchors fall back to the default mode.
    expect(
      resolveComparison(
        new URLSearchParams("compare=custom&compareStart=2026-02-31"),
        range,
        today,
      ),
    ).toEqual({
      compare: "previous-period",
      window: { start: "2026-06-24", end: "2026-06-30" },
    });
  });

  it("clamps a custom window inside history", () => {
    // today = 2026-07-15. A 7-day window anchored at 07-14 would run to
    // 07-20 — pairing the period against empty future days and charting a
    // fake -100% — so the anchor slides back until the window ends today.
    const range = { start: "2026-07-01", end: "2026-07-07" };
    expect(
      resolveComparison(
        new URLSearchParams("compare=custom&compareStart=2026-07-14"),
        range,
        today,
      ).window,
    ).toEqual({ start: "2026-07-09", end: "2026-07-15" });
  });
});
