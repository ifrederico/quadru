// Read-side of the Analytics fact table: one indexed query over both the
// current and the comparison window, folded into daily chart points. All
// money stays integer cents; the client formats with the shop currency.
//
// Comparison alignment is BY INDEX, not by date (skuweld-proven UX): point i
// of the current window pairs with point i of the comparison window, so
// "previous period" overlays day-for-day even when the calendar dates
// differ. The x-axis always labels the CURRENT window; each point carries
// its comparisonDay for the tooltip.

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { normalizeSku } from "../catalog-compare";
import {
  comparisonRange,
  dayInRange,
  daysInRange,
  percentChange,
  type ComparisonMode,
  type DayRange,
} from "../../lib/analytics-periods";

export interface ChartPoint {
  day: string;
  comparisonDay: string;
  /** Short x-axis label for the current window's day ("Jun 22"). */
  label: string;
  /** Current-window value. The unit depends on the series. */
  ty: number;
  /** Comparison-window value for the aligned day. */
  ly: number;
}

export interface SalesOverTime {
  points: ChartPoint[];
  totalTy: number;
  totalLy: number;
  /** (ty − ly) / |ly|, or null when the comparison total is 0. */
  changePct: number | null;
  range: DayRange;
  comparison: DayRange;
}

/** The union of columns every dashboard fold reads. The Analytics loader
 *  fetches these rows ONCE over range ∪ comparison and hands them to every
 *  compute below (their `prefetched` parameter), so one page load holds one
 *  materialized copy of the window instead of eight concurrent ones. */
export interface SalesLedgerRow {
  day: string;
  source: string;
  kind: string;
  lineType?: string;
  orderId: string;
  grossCents: number;
  netCents: number;
  taxCents: number;
  productKey: string | null;
  name: string | null;
  shopifyProductType: string | null;
  squareCategoryId: string | null;
  categoryName: string | null;
  squareLocationId: string | null;
  happenedAt?: Date;
}

export async function loadSalesLedgerWindow(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  source?: "SQUARE" | "SHOPIFY",
  /** Fetch happenedAt too — only the one-day (hourly) chart reads it. */
  hourly = false,
  db: PrismaClient = prisma,
): Promise<SalesLedgerRow[]> {
  return db.analyticsSalesLine.findMany({
    where: {
      shop,
      currency,
      ...(source ? { source } : {}),
      OR: [
        { day: { gte: range.start, lte: range.end } },
        { day: { gte: comparison.start, lte: comparison.end } },
      ],
    },
    select: {
      day: true,
      source: true,
      kind: true,
      lineType: true,
      orderId: true,
      grossCents: true,
      netCents: true,
      taxCents: true,
      productKey: true,
      name: true,
      shopifyProductType: true,
      squareCategoryId: true,
      categoryName: true,
      squareLocationId: true,
      ...(hourly ? { happenedAt: true } : {}),
    },
  });
}

// "2026-06-22" -> "Jun 22". Pinned to UTC because the day string is already
// report-local; any zone here could shift the printed date.
export function shortDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

interface ReportedSalesRow {
  source: string;
  kind: string;
  grossCents: number;
  netCents: number;
  taxCents: number;
}

/** Match the main number in each provider dashboard. */
function reportedSalesCents(row: ReportedSalesRow): number {
  if (row.source === "SQUARE") {
    // Square Gross sales is sales before discounts and refunds.
    return row.kind === "return" ? 0 : row.grossCents;
  }
  // Shopify Total sales includes discounts, returns, taxes, shipping, duties,
  // and fees. The ingest excludes sold gift cards and tips.
  return row.netCents + row.taxCents;
}

const isProductLine = (row: { lineType?: string }): boolean =>
  !row.lineType || row.lineType === "PRODUCT";

/** Sum reported sales per day. Seed quiet days with zero. */
function reportedByDay(
  rows: (ReportedSalesRow & { day: string })[],
  range: DayRange,
): Map<string, number> {
  const byDay = new Map<string, number>(
    daysInRange(range).map((day) => [day, 0]),
  );
  for (const row of rows) {
    const current = byDay.get(row.day);
    if (current !== undefined) {
      byDay.set(row.day, current + reportedSalesCents(row));
    }
  }
  return byDay;
}

export interface ChannelSales {
  source: "SHOPIFY" | "SQUARE";
  /** The provider dashboard metric for this source. */
  metricLabel: "Total sales" | "Gross sales";
  /** Reported sales in the window, in integer cents. */
  sales: number;
  /** Distinct orders in the window. */
  orders: number;
}

/** Per-channel totals for ONE window (no comparison): the segment bar and
 *  the per-platform cards read these. Both channels always return, zero-
 *  filled, so the cards render for a store that sells on one side only. */
export async function computeSalesByChannel(
  shop: string,
  range: DayRange,
  currency: string,
  db: PrismaClient = prisma,
  /** Pre-fetched ledger rows (may span more than `range`; filtered here). */
  prefetched?: SalesLedgerRow[],
): Promise<ChannelSales[]> {
  const rows =
    prefetched?.filter((row) => dayInRange(row.day, range)) ??
    (await db.analyticsSalesLine.findMany({
      where: { shop, currency, day: { gte: range.start, lte: range.end } },
      select: {
        netCents: true,
        taxCents: true,
        grossCents: true,
        orderId: true,
        source: true,
        kind: true,
        lineType: true,
      },
    }));

  const bySource = new Map<string, { sales: number; orders: Set<string> }>();
  for (const row of rows) {
    let acc = bySource.get(row.source);
    if (!acc) {
      acc = { sales: 0, orders: new Set() };
      bySource.set(row.source, acc);
    }
    acc.sales += reportedSalesCents(row);
    // Sale lines only, the same definition as computeSalesSummary's orders,
    // so the per-channel counts sum to the headline Orders number — a
    // refund-only order in the window is a reversal, not an order.
    if (isProductLine(row) && row.kind !== "return") {
      acc.orders.add(row.orderId);
    }
  }

  return (["SHOPIFY", "SQUARE"] as const).map((source) => ({
    source,
    metricLabel: source === "SHOPIFY" ? "Total sales" : "Gross sales",
    sales: bySource.get(source)?.sales ?? 0,
    orders: bySource.get(source)?.orders.size ?? 0,
  }));
}

/** A charted metric series, shaped exactly like SalesOverTime so the same
 *  card renders it. */
export interface MetricOverTime {
  points: ChartPoint[];
  totalTy: number;
  totalLy: number;
  changePct: number | null;
  range: DayRange;
  comparison: DayRange;
}

interface OrderBucket {
  cents: number;
  orders: Set<string>;
}

const newOrderBucket = (): OrderBucket => ({ cents: 0, orders: new Set() });

function foldOrderBucket(
  bucket: OrderBucket,
  row: {
    orderId: string;
    kind: string;
    lineType?: string;
    netCents: number;
  },
): void {
  if (!isProductLine(row)) return;
  bucket.cents += row.netCents;
  // Sale lines only — a refund-only bucket has reversals, not orders.
  if (row.kind !== "return") bucket.orders.add(row.orderId);
}

const bucketAov = (bucket: OrderBucket): number =>
  bucket.orders.size > 0 ? Math.round(bucket.cents / bucket.orders.size) : 0;

/** Orders and average order value over time, from one query. Buckets use the
 *  same daily or hourly intervals as the sales chart. Orders count DISTINCT
 *  orders with a sale line in the bucket; AOV is the bucket's net sales over
 *  its orders. Window totals are window-distinct (an order selling on
 *  two days counts once), the same definition as the summary cards. */
export async function computeOrdersAndAovOverTime(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  source?: "SQUARE" | "SHOPIFY",
  zone: string = "UTC",
  db: PrismaClient = prisma,
  prefetched?: SalesLedgerRow[],
): Promise<{ orders: MetricOverTime; aov: MetricOverTime }> {
  const hourly = range.start === range.end;
  const rows =
    prefetched ??
    (await db.analyticsSalesLine.findMany({
      where: {
        shop,
        currency,
        ...(source ? { source } : {}),
        OR: [
          { day: { gte: range.start, lte: range.end } },
          { day: { gte: comparison.start, lte: comparison.end } },
        ],
      },
      select: {
        day: true,
        orderId: true,
        kind: true,
        lineType: true,
        netCents: true,
        taxCents: true,
        ...(hourly ? { happenedAt: true } : {}),
      },
    }));

  const tyWindow = newOrderBucket();
  const lyWindow = newOrderBucket();

  let base: { day: string; comparisonDay: string; label: string }[];
  let tyBuckets: OrderBucket[];
  let lyBuckets: OrderBucket[];

  if (hourly) {
    const hourFormat = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "numeric",
      hourCycle: "h23",
    });
    const hourOf = (instant: Date) => Number(hourFormat.format(instant)) % 24;
    tyBuckets = Array.from({ length: 24 }, newOrderBucket);
    lyBuckets = Array.from({ length: 24 }, newOrderBucket);
    for (const row of rows) {
      const hour = hourOf(
        (row as { happenedAt?: Date }).happenedAt ?? new Date(0),
      );
      if (dayInRange(row.day, range)) {
        foldOrderBucket(tyBuckets[hour], row);
        foldOrderBucket(tyWindow, row);
      }
      if (dayInRange(row.day, comparison)) {
        foldOrderBucket(lyBuckets[hour], row);
        foldOrderBucket(lyWindow, row);
      }
    }
    base = tyBuckets.map((_, hour) => ({
      day: range.start,
      comparisonDay: comparison.start,
      label: hourLabel(hour),
    }));
  } else {
    const tyDays = daysInRange(range);
    const lyDays = daysInRange(comparison);
    const tyByDay = new Map(tyDays.map((day) => [day, newOrderBucket()]));
    const lyByDay = new Map(lyDays.map((day) => [day, newOrderBucket()]));
    for (const row of rows) {
      if (dayInRange(row.day, range)) {
        foldOrderBucket(tyByDay.get(row.day)!, row);
        foldOrderBucket(tyWindow, row);
      }
      if (dayInRange(row.day, comparison)) {
        foldOrderBucket(lyByDay.get(row.day)!, row);
        foldOrderBucket(lyWindow, row);
      }
    }
    base = tyDays.map((day, index) => ({
      day,
      // A shorter comparison window reuses its last day, same as the sales
      // chart.
      comparisonDay: lyDays[Math.min(index, lyDays.length - 1)],
      label: shortDay(day),
    }));
    tyBuckets = tyDays.map((day) => tyByDay.get(day)!);
    lyBuckets = base.map((point) => lyByDay.get(point.comparisonDay)!);
  }

  const series = (value: (bucket: OrderBucket) => number): ChartPoint[] =>
    base.map((point, index) => ({
      ...point,
      ty: value(tyBuckets[index]),
      ly: value(lyBuckets[index]),
    }));

  const ordersTy = tyWindow.orders.size;
  const ordersLy = lyWindow.orders.size;
  const aovTy = bucketAov(tyWindow);
  const aovLy = bucketAov(lyWindow);

  return {
    orders: {
      points: series((bucket) => bucket.orders.size),
      totalTy: ordersTy,
      totalLy: ordersLy,
      changePct: percentChange(ordersTy, ordersLy),
      range,
      comparison,
    },
    aov: {
      points: series(bucketAov),
      totalTy: aovTy,
      totalLy: aovLy,
      changePct: percentChange(aovTy, aovLy),
      range,
      comparison,
    },
  };
}

/** One labeled slice of a top-N list (product or category): net-sales cents
 *  for the current and the aligned comparison window. */
export interface BreakdownRow {
  key: string;
  label: string;
  metricLabel?: string;
  ty: number;
  ly: number;
}

function topRows(
  groups: ReadonlyMap<
    string,
    { label: string; metricLabel?: string; ty: number; ly: number }
  >,
  limit: number,
): BreakdownRow[] {
  return [...groups.entries()]
    .map(([key, group]) => ({ key, ...group }))
    .sort((a, b) => b.ty - a.ty)
    .slice(0, limit);
}

/** Top products by current-window net sales. Grouping key is the ledger's
 *  cross-source productKey (normalized SKU, else provider-prefixed catalog
 *  id) so the same good sold on both platforms folds into one row; a line
 *  with no key falls back to its display name. */
export async function computeTopProducts(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  source?: "SQUARE" | "SHOPIFY",
  limit = 5,
  db: PrismaClient = prisma,
  prefetched?: SalesLedgerRow[],
): Promise<BreakdownRow[]> {
  const rows =
    prefetched ??
    (await db.analyticsSalesLine.findMany({
      where: {
        shop,
        currency,
        ...(source ? { source } : {}),
        OR: [
          { day: { gte: range.start, lte: range.end } },
          { day: { gte: comparison.start, lte: comparison.end } },
        ],
      },
      select: {
        day: true,
        lineType: true,
        netCents: true,
        taxCents: true,
        productKey: true,
        name: true,
      },
    }));

  const groups = new Map<string, { label: string; ty: number; ly: number }>();
  for (const row of rows) {
    if (!isProductLine(row)) continue;
    // normalizeSku (trim + uppercase) is the SAME matcher variant pairing
    // uses, so "2101 " on Square folds with "2101" on Shopify here exactly
    // when the catalogs would pair them. Provider-prefixed fallback ids
    // pass through it unharmed — uppercasing is consistent per id.
    const key =
      normalizeSku(row.productKey) ??
      (row.name ? `name:${row.name}` : "unknown");
    let group = groups.get(key);
    if (!group) {
      group = {
        label: row.name ?? row.productKey ?? "Unnamed product",
        ty: 0,
        ly: 0,
      };
      groups.set(key, group);
    }
    // A later row's name wins so renames show the current title.
    if (row.name) group.label = row.name;
    const value = row.netCents;
    if (dayInRange(row.day, range)) group.ty += value;
    if (dayInRange(row.day, comparison)) group.ly += value;
  }
  return topRows(groups, limit);
}

/** Top reporting groups by current-window net sales. A Shopify row groups
 *  by its product Type, a Square row by its category, and a merchant-drawn
 *  Reporting-groups link (analyticsCategoryLink) folds a linked pair into
 *  ONE row labeled with the Shopify type — the merchant's own term. Rows
 *  with no type/category collect under "Uncategorized". */
export async function computeSalesByCategory(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  links: { shopifyProductType: string; squareCategoryId: string }[],
  source?: "SQUARE" | "SHOPIFY",
  limit = 5,
  db: PrismaClient = prisma,
  prefetched?: SalesLedgerRow[],
): Promise<BreakdownRow[]> {
  const rows =
    prefetched ??
    (await db.analyticsSalesLine.findMany({
      where: {
        shop,
        currency,
        ...(source ? { source } : {}),
        OR: [
          { day: { gte: range.start, lte: range.end } },
          { day: { gte: comparison.start, lte: comparison.end } },
        ],
      },
      select: {
        day: true,
        lineType: true,
        netCents: true,
        taxCents: true,
        source: true,
        shopifyProductType: true,
        squareCategoryId: true,
        categoryName: true,
      },
    }));

  // The combined group's identity is the CATEGORY: every Shopify type
  // linked to it joins the same group, so two types pointed at one Square
  // category merge with it into one row instead of the last link winning.
  // The label lists the merchant's types in link order.
  const typeToCategory = new Map<string, string>();
  const combinedLabel = new Map<string, string>();
  for (const link of links) {
    typeToCategory.set(link.shopifyProductType, link.squareCategoryId);
    const existing = combinedLabel.get(link.squareCategoryId);
    combinedLabel.set(
      link.squareCategoryId,
      existing
        ? `${existing} + ${link.shopifyProductType}`
        : link.shopifyProductType,
    );
  }

  const groups = new Map<string, { label: string; ty: number; ly: number }>();
  for (const row of rows) {
    if (!isProductLine(row)) continue;
    let key: string;
    let label: string;
    if (row.source === "SHOPIFY" && row.shopifyProductType) {
      const linkedCategory = typeToCategory.get(row.shopifyProductType);
      key = linkedCategory
        ? `cat:${linkedCategory}`
        : `type:${row.shopifyProductType}`;
      label = linkedCategory
        ? combinedLabel.get(linkedCategory)!
        : row.shopifyProductType;
    } else if (row.source === "SQUARE" && row.squareCategoryId) {
      key = `cat:${row.squareCategoryId}`;
      label =
        combinedLabel.get(row.squareCategoryId) ??
        row.categoryName ??
        "Unnamed category";
    } else {
      key = "uncategorized";
      label = "Uncategorized";
    }
    let group = groups.get(key);
    if (!group) {
      group = { label, ty: 0, ly: 0 };
      groups.set(key, group);
    }
    const value = row.netCents;
    if (dayInRange(row.day, range)) group.ty += value;
    if (dayInRange(row.day, comparison)) group.ly += value;
  }
  return topRows(groups, limit);
}

/** Reported sales by location. Shopify uses Total sales. Square locations
 *  use Gross sales. Location names resolve
 *  through the caller-supplied map (SquareLocation rows); a Square row
 *  ingested before locations were recorded, or whose location has since
 *  vanished, collects under "Square (other)". */
export async function computeSalesByLocation(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  locationNames: Map<string, string>,
  source?: "SQUARE" | "SHOPIFY",
  db: PrismaClient = prisma,
  prefetched?: SalesLedgerRow[],
): Promise<BreakdownRow[]> {
  const rows =
    prefetched ??
    (await db.analyticsSalesLine.findMany({
      where: {
        shop,
        currency,
        ...(source ? { source } : {}),
        OR: [
          { day: { gte: range.start, lte: range.end } },
          { day: { gte: comparison.start, lte: comparison.end } },
        ],
      },
      select: {
        day: true,
        kind: true,
        grossCents: true,
        netCents: true,
        taxCents: true,
        source: true,
        squareLocationId: true,
      },
    }));

  const groups = new Map<
    string,
    { label: string; metricLabel: string; ty: number; ly: number }
  >();
  for (const row of rows) {
    let key: string;
    let label: string;
    if (row.source === "SHOPIFY") {
      key = "shopify-online";
      label = "Shopify";
    } else {
      // The BUCKET follows the resolved name, not just the label: every
      // row whose location cannot be named — null (pre-location history)
      // or an id whose SquareLocation row is gone (closed location, or no
      // catalog refresh yet) — folds into ONE "Square (other)", never
      // several identically-labelled slices.
      const name = row.squareLocationId
        ? locationNames.get(row.squareLocationId)
        : undefined;
      key = name ? `loc:${row.squareLocationId}` : "square-other";
      label = name ?? "Square (other)";
    }
    let group = groups.get(key);
    if (!group) {
      group = {
        label,
        metricLabel: row.source === "SHOPIFY" ? "Total sales" : "Gross sales",
        ty: 0,
        ly: 0,
      };
      groups.set(key, group);
    }
    const value = reportedSalesCents(row);
    if (dayInRange(row.day, range)) group.ty += value;
    if (dayInRange(row.day, comparison)) group.ly += value;
  }
  // Locations are few — no top-N cut; every bucket with money shows.
  return topRows(groups, groups.size);
}

/** One window's totals for the summary cards and the sales calculation.
 *  All values are integer cents, DISPLAY-SIGNED the way the breakdown reads:
 *  discounts and reversals are ≤ 0, so the rows add up on sight —
 *  gross + discounts + reversals = net, and net + taxes = total. */
export interface SalesSummaryWindow {
  /** Product sales before discounts, returns, and taxes (sale lines only). */
  grossCents: number;
  /** Discounts on the window's sales, as a negative number. */
  discountCents: number;
  /** Returned amounts (return lines' net), negative in practice. */
  reversalCents: number;
  /** Net sales: every line's net, both kinds. */
  netCents: number;
  /** Taxes, with returns subtracting. */
  taxCents: number;
  /** Net plus taxes. The summary query selects product lines only. */
  totalCents: number;
  /** Distinct orders with a sale line in the window. */
  orders: number;
}

export interface SalesSummary {
  current: SalesSummaryWindow;
  comparison: SalesSummaryWindow;
}

/** The summary cards' read: both windows in one indexed query, folded into
 *  display-signed totals. Ingest sign conventions make this a pure fold —
 *  sale lines carry positive money, return lines arrive fully negated
 *  (shopify-ingest.ts, square-ingest.ts), so returns subtract from net and
 *  taxes without special cases here. A row inside BOTH windows (overlapping
 *  comparison) counts in both, same as the chart. */
export async function computeSalesSummary(
  shop: string,
  range: DayRange,
  comparison: DayRange,
  currency: string,
  source?: "SQUARE" | "SHOPIFY",
  db: PrismaClient = prisma,
): Promise<SalesSummary> {
  // NOT served by the shared ledger window: this is the one fold that
  // reads gross/discount cents, and widening every prefetched row for one
  // consumer costs more than its own narrow query.
  const rows = await db.analyticsSalesLine.findMany({
    where: {
      shop,
      currency,
      lineType: "PRODUCT",
      ...(source ? { source } : {}),
      OR: [
        { day: { gte: range.start, lte: range.end } },
        { day: { gte: comparison.start, lte: comparison.end } },
      ],
    },
    select: {
      day: true,
      kind: true,
      orderId: true,
      grossCents: true,
      discountCents: true,
      netCents: true,
      taxCents: true,
    },
  });

  const fold = (window: DayRange): SalesSummaryWindow => {
    let gross = 0;
    let discounts = 0;
    let reversals = 0;
    let net = 0;
    let tax = 0;
    const orders = new Set<string>();
    for (const row of rows) {
      if (row.day < window.start || row.day > window.end) continue;
      if (row.kind === "return") {
        reversals += row.netCents;
      } else {
        gross += row.grossCents;
        discounts -= row.discountCents;
        orders.add(row.orderId);
      }
      net += row.netCents;
      tax += row.taxCents;
    }
    return {
      grossCents: gross,
      discountCents: discounts,
      reversalCents: reversals,
      netCents: net,
      taxCents: tax,
      totalCents: net + tax,
      orders: orders.size,
    };
  };

  return { current: fold(range), comparison: fold(comparison) };
}

export async function computeSalesOverTime(
  shop: string,
  range: DayRange,
  /** A derived comparison mode, or an already-resolved window (the custom
   *  comparison the loader validated from compareStart/compareEnd). */
  mode: ComparisonMode | DayRange,
  /** The shop's reporting currency. Rows in any OTHER currency are excluded
   *  rather than summed: minor units of different currencies do not add, and
   *  a mixed Square/Shopify currency pair is a supported condition elsewhere
   *  in this app (see shopify/import-from-square.ts) — presenting
   *  USD 100 + CAD 100 as USD 200 would be a lie with a currency symbol. */
  currency: string,
  /** Limit to one channel's ledger rows (Home's channel filter); undefined
   *  sums both. */
  source?: "SQUARE" | "SHOPIFY",
  /** The shop's reporting IANA zone. Only single-day ranges read it: their
   *  points bucket by HOUR of `happenedAt`, and the hour of an instant
   *  depends on the zone. */
  zone: string = "UTC",
  db: PrismaClient = prisma,
  prefetched?: SalesLedgerRow[],
): Promise<SalesOverTime> {
  const comparison =
    typeof mode === "string" ? comparisonRange(mode, range) : mode;

  // A single-day range charts by hour — a one-point daily line is just a
  // dot. Multi-day ranges keep daily points.
  const hourly = range.start === range.end;

  // Both windows in ONE query: they are usually adjacent or a year apart,
  // and the (shop, day) index serves each OR branch. happenedAt is only
  // needed to hour-bucket, so daily charts skip fetching it.
  const rows =
    prefetched ??
    (await db.analyticsSalesLine.findMany({
      where: {
        shop,
        currency,
        ...(source ? { source } : {}),
        OR: [
          { day: { gte: range.start, lte: range.end } },
          { day: { gte: comparison.start, lte: comparison.end } },
        ],
      },
      select: {
        day: true,
        source: true,
        kind: true,
        grossCents: true,
        netCents: true,
        taxCents: true,
        ...(hourly ? { happenedAt: true } : {}),
      },
    }));

  if (hourly) {
    return hourlySalesOverTime(
      rows as (ReportedSalesRow & { day: string; happenedAt: Date })[],
      range,
      comparison,
      zone,
    );
  }

  const tyByDay = reportedByDay(rows, range);
  const lyByDay = reportedByDay(rows, comparison);
  const tyDays = daysInRange(range);
  const lyDays = daysInRange(comparison);

  const points: ChartPoint[] = tyDays.map((day, index) => {
    // A shorter comparison window (months of different lengths) reuses its
    // last day rather than inventing dates past its end.
    const comparisonDay = lyDays[Math.min(index, lyDays.length - 1)];
    return {
      day,
      comparisonDay,
      label: shortDay(day),
      ty: tyByDay.get(day) ?? 0,
      ly: lyByDay.get(comparisonDay) ?? 0,
    };
  });

  let totalTy = 0;
  for (const value of tyByDay.values()) totalTy += value;
  let totalLy = 0;
  for (const value of lyByDay.values()) totalLy += value;

  return {
    points,
    totalTy,
    totalLy,
    changePct: percentChange(totalTy, totalLy),
    range,
    comparison,
  };
}

// "13" -> "1 PM", "0" -> "12 AM" — the hourly x-axis labels.
function hourLabel(hour: number): string {
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve} ${hour < 12 ? "AM" : "PM"}`;
}

/** The single-day variant of the chart: 24 hour buckets in the shop's
 *  reporting zone, comparison aligned hour-for-hour. A multi-day CUSTOM
 *  comparison still folds onto the 24 hours (its rows sum per hour of day) —
 *  the derived comparisons of a one-day range are always one day, so this
 *  only concerns a merchant who deliberately compared a day against a
 *  span. */
function hourlySalesOverTime(
  rows: (ReportedSalesRow & { day: string; happenedAt: Date })[],
  range: DayRange,
  comparison: DayRange,
  zone: string,
): SalesOverTime {
  const hourFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    hourCycle: "h23",
  });
  const hourOf = (instant: Date) => Number(hourFormat.format(instant)) % 24;

  const tyByHour = new Array(24).fill(0);
  const lyByHour = new Array(24).fill(0);
  for (const row of rows) {
    // A row can belong to both windows only if the windows overlap, in
    // which case it counts in both — same behavior as the daily chart.
    if (row.day >= range.start && row.day <= range.end) {
      tyByHour[hourOf(row.happenedAt)] += reportedSalesCents(row);
    }
    if (row.day >= comparison.start && row.day <= comparison.end) {
      lyByHour[hourOf(row.happenedAt)] += reportedSalesCents(row);
    }
  }

  const points: ChartPoint[] = tyByHour.map((ty, hour) => ({
    day: range.start,
    comparisonDay: comparison.start,
    label: hourLabel(hour),
    ty,
    ly: lyByHour[hour],
  }));

  const totalTy = tyByHour.reduce((sum, value) => sum + value, 0);
  const totalLy = lyByHour.reduce((sum, value) => sum + value, 0);

  return {
    points,
    totalTy,
    totalLy,
    changePct: percentChange(totalTy, totalLy),
    range,
    comparison,
  };
}
