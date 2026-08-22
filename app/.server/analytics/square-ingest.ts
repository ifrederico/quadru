// Square half of the Analytics sales ingest: search COMPLETED orders in a
// window and shape line items, returns, and service charges into local sales
// rows. READ-ONLY against Square; the caller persists.
//
// Category attribution happens HERE, at ingest time, from the local
// SquareVariation → SquareItem read model — not by re-asking Square per line.
// That is deliberate twice over: it costs one indexed IN() query per batch,
// and it snapshots the category AS SOLD, so a merchant reorganizing their
// Square categories later does not silently rewrite last quarter's report.
//
// Money is SIGNED integer cents. A return row carries negative quantity and
// negative money, so any window total is a plain SUM — the same convention
// the whole fact table is built on (see AnalyticsSalesLine in schema.prisma).

import type { PrismaClient } from "@prisma/client";

import prisma from "../../db.server";
import { squareFetch } from "../square/client";
import {
  dayInRange,
  toReportDay,
  type DayRange,
} from "../../lib/analytics-periods";

/** Square Money: integer amount in minor units. */
interface SquareMoney {
  amount?: number;
  currency?: string;
}

interface SquareOrderLine {
  uid?: string;
  catalog_object_id?: string;
  name?: string;
  variation_name?: string;
  item_type?: string;
  quantity?: string;
  gross_sales_money?: SquareMoney;
  gross_return_money?: SquareMoney;
  total_discount_money?: SquareMoney;
  total_tax_money?: SquareMoney;
}

interface SquareOrderServiceCharge {
  uid?: string;
  name?: string;
  total_money?: SquareMoney;
  total_tax_money?: SquareMoney;
}

interface SquareOrder {
  id: string;
  location_id?: string;
  state?: string;
  created_at?: string;
  closed_at?: string;
  updated_at?: string;
  line_items?: SquareOrderLine[];
  service_charges?: SquareOrderServiceCharge[];
  returns?: { return_line_items?: SquareOrderLine[] }[];
}

/** One AnalyticsSalesLine row, minus the DB-generated columns. */
export interface SalesLineRow {
  shop: string;
  source: "SQUARE";
  orderId: string;
  lineId: string;
  kind: "sale" | "return";
  lineType: "PRODUCT" | "SERVICE_CHARGE";
  day: string;
  happenedAt: Date;
  quantity: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  taxCents: number;
  currency: string;
  productKey: string | null;
  name: string | null;
  squareCategoryId: string | null;
  categoryName: string | null;
  squareLocationId: string | null;
}

export interface SquareCollectSummary {
  /** Every order the search returned, whether or not it produced rows. */
  orders: number;
  lines: number;
  /** Newest updated_at seen; the watermark candidate. */
  maxUpdatedAt: Date | null;
}

export type SquareIngestFilter =
  | { field: "closed_at"; startAt: Date; endAt: Date }
  | { field: "updated_at"; startAt: Date };

function cents(money: SquareMoney | undefined): number {
  return money?.amount ?? 0;
}

/** Variation catalog id → what the fact row needs to know about it. */
interface VariationInfo {
  sku: string | null;
  itemId: string | null;
  itemName: string | null;
  categorySquareId: string | null;
  categoryName: string | null;
}

async function loadVariationInfo(
  shop: string,
  catalogObjectIds: Set<string>,
  db: PrismaClient,
): Promise<Map<string, VariationInfo>> {
  if (catalogObjectIds.size === 0) return new Map();
  const variations = await db.squareVariation.findMany({
    where: { shop, squareVariationId: { in: [...catalogObjectIds] } },
    select: {
      squareVariationId: true,
      sku: true,
      item: {
        select: {
          squareItemId: true,
          name: true,
          categorySquareId: true,
          categoryName: true,
        },
      },
    },
  });
  return new Map(
    variations.map((variation) => [
      variation.squareVariationId,
      {
        sku: variation.sku,
        itemId: variation.item?.squareItemId ?? null,
        itemName: variation.item?.name ?? null,
        categorySquareId: variation.item?.categorySquareId ?? null,
        categoryName: variation.item?.categoryName ?? null,
      },
    ]),
  );
}

/**
 * Search COMPLETED Square orders and shape their lines into fact rows,
 * STREAMING one API page (≤200 orders) at a time through `onPage`.
 *
 * The streaming is load-bearing, not stylistic: a two-year POS backfill is
 * tens of thousands of orders, and an earlier version that accumulated the
 * whole window into one array OOM-crashed the single production process —
 * repeatedly, since the durable queue re-claimed the job after every crash.
 * Nothing here may hold more than one page plus the variation cache.
 *
 * `zone` is the shop's reporting timezone; `dayFilter` (when given) drops
 * rows whose report-local day falls outside it — the closed_at filter the
 * API accepts is instant-based and deliberately over-widened
 * (rangeToInstants), so precise membership is decided here, per row.
 *
 * Runs on the WORKER call surface (squareFetch's default): this is only ever
 * called from the durable ingest job, never from a request.
 */
export async function collectSquareSalesLines(
  shop: string,
  zone: string,
  filter: SquareIngestFilter,
  dayFilter: DayRange | null,
  onPage: (rows: SalesLineRow[], orderIds: string[]) => Promise<void>,
  db: PrismaClient = prisma,
): Promise<SquareCollectSummary> {
  const locations = await db.squareLocation.findMany({
    where: { shop },
    select: { squareLocationId: true },
  });
  if (locations.length === 0) {
    return { orders: 0, lines: 0, maxUpdatedAt: null };
  }

  const dateTimeFilter =
    filter.field === "closed_at"
      ? {
          closed_at: {
            start_at: filter.startAt.toISOString(),
            end_at: filter.endAt.toISOString(),
          },
        }
      : { updated_at: { start_at: filter.startAt.toISOString() } };
  const sortField = filter.field === "closed_at" ? "CLOSED_AT" : "UPDATED_AT";

  // Variation lookups are cached ACROSS pages (a catalog is small and repeat
  // sellers dominate), but orders themselves never outlive their page.
  const variationInfo = new Map<string, VariationInfo>();
  let orderCount = 0;
  let lineCount = 0;
  let maxUpdatedAt: Date | null = null;

  let cursor: string | undefined;
  do {
    const data = await squareFetch<{ orders?: SquareOrder[]; cursor?: string }>(
      shop,
      "/v2/orders/search",
      {
        method: "POST",
        body: JSON.stringify({
          location_ids: locations.map((location) => location.squareLocationId),
          limit: 200,
          return_entries: false,
          query: {
            filter: {
              state_filter: { states: ["COMPLETED"] },
              date_time_filter: dateTimeFilter,
            },
            sort: { sort_field: sortField, sort_order: "ASC" },
          },
          ...(cursor ? { cursor } : {}),
        }),
      },
    );
    cursor = data.cursor;
    const orders = data.orders ?? [];

    // Resolve only this page's not-yet-cached catalog objects.
    const missingIds = new Set<string>();
    for (const order of orders) {
      for (const line of order.line_items ?? []) {
        if (
          line.catalog_object_id &&
          !variationInfo.has(line.catalog_object_id)
        )
          missingIds.add(line.catalog_object_id);
      }
      for (const orderReturn of order.returns ?? []) {
        for (const line of orderReturn.return_line_items ?? []) {
          if (
            line.catalog_object_id &&
            !variationInfo.has(line.catalog_object_id)
          )
            missingIds.add(line.catalog_object_id);
        }
      }
    }
    for (const [id, info] of await loadVariationInfo(shop, missingIds, db)) {
      variationInfo.set(id, info);
    }

    const rows: SalesLineRow[] = [];
    const orderIds: string[] = [];

    for (const order of orders) {
      // One instant per order is CORRECT for returns too: in Square's model an
      // itemized refund creates a NEW order that carries the `returns` array
      // (referencing the source order), and that order's own closed_at IS the
      // day the return was booked. Return lines therefore land on the return
      // date, not retroactively on the sale date.
      const happenedAt = new Date(order.closed_at ?? order.created_at ?? 0);
      const day = toReportDay(happenedAt, zone);
      const updatedAt = order.updated_at ? new Date(order.updated_at) : null;
      if (updatedAt && (!maxUpdatedAt || updatedAt > maxUpdatedAt)) {
        maxUpdatedAt = updatedAt;
      }
      orderIds.push(order.id);
      if (dayFilter && !dayInRange(day, dayFilter)) continue;

      const pushLine = (
        line: SquareOrderLine,
        kind: "sale" | "return",
        index: number,
      ) => {
        // Gift card issuance is a liability, not a sale — Square's own
        // category reports exclude it. Shopify also excludes sold gift cards
        // from Home Total sales. Do not store a row for the gift card:
        // the totals sum every fact row, so a labeled row would still count.
        if (line.item_type === "GIFT_CARD") return;
        const info = line.catalog_object_id
          ? variationInfo.get(line.catalog_object_id)
          : undefined;
        const gross =
          kind === "return"
            ? cents(line.gross_return_money ?? line.gross_sales_money)
            : cents(line.gross_sales_money);
        const discount = cents(line.total_discount_money);
        const tax = cents(line.total_tax_money);
        const sign = kind === "return" ? -1 : 1;
        rows.push({
          shop,
          source: "SQUARE",
          orderId: order.id,
          // `kind` is folded into the id so a sale line and a return line that
          // happen to share a uid can never collide on the unique key.
          lineId: `${kind}:${line.uid ?? index}`,
          kind,
          lineType: "PRODUCT",
          day,
          happenedAt,
          quantity: sign * Math.round(parseFloat(line.quantity ?? "1")),
          grossCents: sign * gross,
          discountCents: sign * discount,
          netCents: sign * (gross - discount),
          taxCents: sign * tax,
          currency:
            line.gross_sales_money?.currency ??
            line.gross_return_money?.currency ??
            "USD",
          productKey:
            info?.sku ?? (info?.itemId ? `square-item:${info.itemId}` : null),
          name: line.name ?? info?.itemName ?? null,
          squareCategoryId: info?.categorySquareId ?? null,
          categoryName: info?.categoryName ?? null,
          squareLocationId: order.location_id ?? null,
        });
      };

      (order.line_items ?? []).forEach((line, i) => pushLine(line, "sale", i));
      for (const [index, charge] of (order.service_charges ?? []).entries()) {
        if (charge.total_money?.amount === undefined) {
          throw new Error(
            `completed Square order ${order.id} has a service charge without total_money`,
          );
        }
        const tax = cents(charge.total_tax_money);
        // A completed order includes total_money. Subtract tax to match
        // Square Gross sales for both additive and inclusive taxes.
        const gross = charge.total_money.amount - tax;
        rows.push({
          shop,
          source: "SQUARE",
          orderId: order.id,
          lineId: `service-charge:${charge.uid ?? index}`,
          kind: "sale",
          lineType: "SERVICE_CHARGE",
          day,
          happenedAt,
          quantity: 1,
          grossCents: gross,
          discountCents: 0,
          netCents: gross,
          taxCents: tax,
          currency: charge.total_money.currency ?? "USD",
          productKey: null,
          name: charge.name ?? "Service charge",
          squareCategoryId: null,
          categoryName: null,
          squareLocationId: order.location_id ?? null,
        });
      }
      for (const orderReturn of order.returns ?? []) {
        (orderReturn.return_line_items ?? []).forEach((line, i) =>
          pushLine(line, "return", i),
        );
      }
    }

    if (orderIds.length > 0) {
      await onPage(rows, orderIds);
    }
    orderCount += orderIds.length;
    lineCount += rows.length;
  } while (cursor);

  return { orders: orderCount, lines: lineCount, maxUpdatedAt };
}
