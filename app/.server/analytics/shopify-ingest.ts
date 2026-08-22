// Shopify half of the Analytics sales ingest: read the SALES-AGREEMENT
// ledger (initial order, edits, refunds) and shape each reportable sale into
// an AnalyticsSalesLine row. READ-ONLY against Shopify; the caller persists.
//
// Agreements, not order totals, on purpose: an edit or refund lands on the
// day Shopify BOOKS it (happenedAt), which is how the admin's own analytics
// report — so our numbers reconcile against the merchant's. Refund amounts
// arrive already signed negative, so the signed-cents convention costs
// nothing here.
//
// Requires read_orders. Records older than 60 days also require read_all_orders.
// The caller checks both scopes before it invokes this module.
// A scope-shaped GraphQL error propagates to the ingest job.

import { runShopifyGraphqlRead } from "../shopify/call";
import type { AdminGraphqlClient } from "../shopify-products";

/** Shopify refused Order data with a STRUCTURED access-denied signal —
 *  `errors[].extensions.code === "ACCESS_DENIED"` — despite the granted
 *  read_orders scope. For a listed app that means the protected-customer-data
 *  approval is pending; retrying cannot change it, so the ingest job treats
 *  this class as a state, not a failure. */
export class ShopifyOrdersAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyOrdersAccessDeniedError";
  }
}
import {
  dayInRange,
  toReportDay,
  type DayRange,
} from "../../lib/analytics-periods";

const AGREEMENTS_QUERY = `#graphql
  query QuadruAnalyticsAgreements($first: Int!, $after: String, $search: String!, $sortKey: OrderSortKeys!) {
    orders(first: $first, after: $after, query: $search, sortKey: $sortKey) {
      nodes {
        id
        test
        agreements(first: 10) {
          nodes {
            id
            happenedAt
            sales(first: 50) {
              nodes {
                id
                actionType
                lineType
                quantity
                totalAmount { shopMoney { amount currencyCode } }
                totalDiscountAmountBeforeTaxes { shopMoney { amount } }
                totalTaxAmount { shopMoney { amount } }
                ... on ProductSale {
                  lineItem {
                    id
                    name
                    sku
                    isGiftCard
                    product { id title productType }
                  }
                }
              }
              pageInfo { hasNextPage }
            }
          }
          pageInfo { hasNextPage }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

interface AgreementsQueryBody {
  data?: {
    orders?: {
      nodes: Array<{
        id: string;
        test: boolean;
        agreements: {
          nodes: Array<{
            id: string;
            happenedAt: string;
            sales: {
              nodes: Array<{
                id: string;
                actionType?: string;
                lineType?: string;
                quantity?: number | null;
                totalAmount: {
                  shopMoney: { amount: string; currencyCode?: string };
                };
                totalDiscountAmountBeforeTaxes: {
                  shopMoney: { amount: string };
                };
                totalTaxAmount: { shopMoney: { amount: string } };
                lineItem?: {
                  id: string;
                  name?: string | null;
                  sku?: string | null;
                  isGiftCard: boolean;
                  product?: {
                    id: string;
                    title?: string | null;
                    productType?: string | null;
                  } | null;
                } | null;
              }>;
              pageInfo: { hasNextPage: boolean };
            };
          }>;
          pageInfo: { hasNextPage: boolean };
        };
      }>;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  };
  errors?: { message?: string; extensions?: { code?: string } }[];
}

/** One AnalyticsSalesLine row, minus the DB-generated columns. */
export interface ShopifySalesLineRow {
  shop: string;
  source: "SHOPIFY";
  orderId: string;
  lineId: string;
  kind: "sale" | "return";
  lineType: string;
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
  shopifyProductType: string | null;
}

export interface ShopifyCollectSummary {
  /** Every non-test order the search returned. */
  orders: number;
  lines: number;
}

function toCents(amount: string): number {
  return Math.round(parseFloat(amount) * 100);
}

/**
 * Paginate the order search and shape each reportable sale agreement into a
 * fact row, STREAMING one API page (≤100 orders) at a time through `onPage`
 * — the same memory rule as the Square collector: nothing here may hold
 * more than one page. `dayFilter` (backfill mode) keeps only agreements
 * whose bucketed day falls in the window; null (incremental mode) keeps
 * every agreement of a touched order so the stored order is always complete.
 *
 * A truncated nested connection (an order with >10 agreements or an
 * agreement with >50 sales) THROWS before that page reaches `onPage`:
 * persisting a partially-read order and advancing the watermark would
 * undercount it silently and permanently. Pages already persisted held only
 * complete orders, and the watermark has not moved, so the failed pass
 * re-reads cleanly.
 *
 * THROTTLED handling, backoff and retry live in runShopifyGraphqlRead's
 * shared policy — an error here is one that policy already gave up on.
 */
export async function collectShopifyAgreementRows(
  admin: AdminGraphqlClient,
  shop: string,
  zone: string,
  search: string,
  sortKey: "PROCESSED_AT" | "UPDATED_AT",
  dayFilter: DayRange | null,
  onPage: (rows: ShopifySalesLineRow[], orderIds: string[]) => Promise<void>,
): Promise<ShopifyCollectSummary> {
  let orderCount = 0;
  let lineCount = 0;
  let after: string | null = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const json: AgreementsQueryBody =
      await runShopifyGraphqlRead<AgreementsQueryBody>({
        admin,
        query: AGREEMENTS_QUERY,
        variables: { first: 100, after, search, sortKey },
        operation: "QuadruAnalyticsAgreements",
        shop,
        surface: "WORKER",
        failureLabel: "Shopify sales-agreement search",
      });
    // Errors must never read as "no more data": the caller deletes the
    // returned orders' old rows before inserting, so a silent truncation
    // would wipe orders it never re-fetched.
    if (json.errors?.length) {
      const message = `Shopify sales-agreement search failed: ${json.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ")}`;
      // Classified by the STRUCTURED code, never by prose: extensions.code
      // is Shopify's stable surface (returned over HTTP 200 as readily as
      // over a 4xx), and the human message is free to change under us.
      if (
        json.errors.some((error) => error.extensions?.code === "ACCESS_DENIED")
      ) {
        throw new ShopifyOrdersAccessDeniedError(message);
      }
      throw new Error(message);
    }
    const orders = json.data?.orders;
    if (!orders) {
      throw new Error(
        "Shopify sales-agreement search returned no data and no errors",
      );
    }

    const rows: ShopifySalesLineRow[] = [];
    const orderIds: string[] = [];

    for (const order of orders.nodes) {
      if (order.test) continue;
      orderIds.push(order.id);
      if (order.agreements.pageInfo.hasNextPage) {
        throw new Error(
          `order ${order.id} exceeded nested agreement/sale page limits; refusing to persist a partial ledger`,
        );
      }

      for (const agreement of order.agreements.nodes) {
        const happenedAt = new Date(agreement.happenedAt);
        const day = toReportDay(happenedAt, zone);
        if (dayFilter && !dayInRange(day, dayFilter)) continue;
        if (agreement.sales.pageInfo.hasNextPage) {
          throw new Error(
            `order ${order.id} exceeded nested agreement/sale page limits; refusing to persist a partial ledger`,
          );
        }

        for (const sale of agreement.sales.nodes) {
          const lineType = sale.lineType ?? "UNKNOWN";
          // A sold gift card records a liability. Shopify excludes it from
          // Home Total sales. ProductSale reports gift cards on lineItem.
          if (lineType === "GIFT_CARD" || sale.lineItem?.isGiftCard) continue;
          // Shopify reports tips separately from Total sales.
          if (lineType === "TIP") continue;
          // totalAmount includes discounts and taxes. Refund agreements
          // arrive with the amounts already negative.
          const tax = toCents(sale.totalTaxAmount.shopMoney.amount);
          const net = toCents(sale.totalAmount.shopMoney.amount) - tax;
          const discount = toCents(
            sale.totalDiscountAmountBeforeTaxes.shopMoney.amount,
          );
          rows.push({
            shop,
            source: "SHOPIFY",
            orderId: order.id,
            // A sale id is unique across the whole ledger, so it alone
            // carries the event identity.
            lineId: sale.id,
            kind: sale.actionType === "RETURN" ? "return" : "sale",
            lineType,
            day,
            happenedAt,
            quantity: sale.quantity ?? 0,
            grossCents: net + discount,
            discountCents: discount,
            netCents: net,
            taxCents: tax,
            currency: sale.totalAmount.shopMoney.currencyCode ?? "USD",
            productKey:
              lineType === "PRODUCT"
                ? sale.lineItem?.sku ||
                  (sale.lineItem?.product
                    ? `shopify-product:${sale.lineItem.product.id}`
                    : null)
                : null,
            name:
              lineType === "PRODUCT"
                ? (sale.lineItem?.name ?? sale.lineItem?.product?.title ?? null)
                : null,
            shopifyProductType:
              lineType === "PRODUCT"
                ? sale.lineItem?.product?.productType || null
                : null,
          });
        }
      }
    }

    if (orderIds.length > 0) {
      await onPage(rows, orderIds);
    }
    orderCount += orderIds.length;
    lineCount += rows.length;

    hasNextPage = orders.pageInfo.hasNextPage;
    after = orders.pageInfo.endCursor;
  }

  return { orders: orderCount, lines: lineCount };
}
