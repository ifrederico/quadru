import { describe, expect, it, vi } from "vitest";

const { runShopifyGraphqlRead } = vi.hoisted(() => ({
  runShopifyGraphqlRead: vi.fn(),
}));

vi.mock("../app/.server/shopify/call", () => ({
  runShopifyGraphqlRead,
}));

import { collectShopifyAgreementRows } from "../app/.server/analytics/shopify-ingest";

const SHOP = "shop-a.myshopify.com";
const ZONE = "America/New_York";
const admin = { graphql: vi.fn() } as never;

function salesPage(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      orders: {
        nodes: [
          {
            id: "gid://shopify/Order/1",
            test: false,
            agreements: {
              nodes: [
                {
                  id: "gid://shopify/SalesAgreement/1",
                  // 02:30Z on Jul 3 = 22:30 EDT on Jul 2.
                  happenedAt: "2026-07-03T02:30:00Z",
                  sales: {
                    nodes: [
                      {
                        id: "gid://shopify/Sale/1",
                        actionType: "ORDER",
                        lineType: "PRODUCT",
                        quantity: 2,
                        totalAmount: {
                          shopMoney: { amount: "32.00", currencyCode: "USD" },
                        },
                        totalDiscountAmountBeforeTaxes: {
                          shopMoney: { amount: "5.00" },
                        },
                        totalTaxAmount: { shopMoney: { amount: "2.00" } },
                        lineItem: {
                          id: "gid://shopify/LineItem/1",
                          name: "Oolong - 2 oz",
                          sku: "2101",
                          isGiftCard: false,
                          product: {
                            id: "gid://shopify/Product/1",
                            title: "Oolong",
                            productType: "Loose Leaf Tea",
                          },
                        },
                      },
                      {
                        id: "gid://shopify/Sale/2",
                        actionType: "ORDER",
                        lineType: "SHIPPING",
                        quantity: null,
                        totalAmount: { shopMoney: { amount: "10.00" } },
                        totalDiscountAmountBeforeTaxes: {
                          shopMoney: { amount: "0" },
                        },
                        totalTaxAmount: { shopMoney: { amount: "0" } },
                      },
                      {
                        id: "gid://shopify/Sale/gift",
                        actionType: "ORDER",
                        lineType: "PRODUCT",
                        quantity: 1,
                        totalAmount: { shopMoney: { amount: "25.00" } },
                        totalDiscountAmountBeforeTaxes: {
                          shopMoney: { amount: "0" },
                        },
                        totalTaxAmount: { shopMoney: { amount: "0" } },
                        lineItem: {
                          id: "gid://shopify/LineItem/gift",
                          name: "Gift card",
                          sku: null,
                          isGiftCard: true,
                          product: null,
                        },
                      },
                      {
                        id: "gid://shopify/Sale/tip",
                        actionType: "ORDER",
                        lineType: "TIP",
                        quantity: 1,
                        totalAmount: { shopMoney: { amount: "4.00" } },
                        totalDiscountAmountBeforeTaxes: {
                          shopMoney: { amount: "0" },
                        },
                        totalTaxAmount: { shopMoney: { amount: "0" } },
                      },
                    ],
                    pageInfo: { hasNextPage: false },
                  },
                },
                {
                  id: "gid://shopify/SalesAgreement/2",
                  happenedAt: "2026-07-10T15:00:00Z",
                  sales: {
                    nodes: [
                      {
                        id: "gid://shopify/Sale/3",
                        actionType: "RETURN",
                        lineType: "PRODUCT",
                        quantity: -1,
                        // Shopify signs refunds negative already.
                        totalAmount: {
                          shopMoney: { amount: "-17.00", currencyCode: "USD" },
                        },
                        totalDiscountAmountBeforeTaxes: {
                          shopMoney: { amount: "-2.50" },
                        },
                        totalTaxAmount: { shopMoney: { amount: "-1.00" } },
                        lineItem: {
                          id: "gid://shopify/LineItem/1",
                          name: "Oolong - 2 oz",
                          sku: "2101",
                          isGiftCard: false,
                          product: {
                            id: "gid://shopify/Product/1",
                            title: "Oolong",
                            productType: "Loose Leaf Tea",
                          },
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false },
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
          {
            id: "gid://shopify/Order/2",
            test: true,
            agreements: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
    ...overrides,
  };
}

// The collectors STREAM pages through onPage (the whole-window buffering
// version OOM-crashed production); tests gather the stream back into arrays.
import type { ShopifySalesLineRow } from "../app/.server/analytics/shopify-ingest";

function pageCollector() {
  const rows: ShopifySalesLineRow[] = [];
  const orderIds: string[] = [];
  const pages: number[] = [];
  const onPage = async (
    pageRows: ShopifySalesLineRow[],
    pageOrderIds: string[],
  ) => {
    rows.push(...pageRows);
    orderIds.push(...pageOrderIds);
    pages.push(pageOrderIds.length);
  };
  return { rows, orderIds, pages, onPage };
}

describe("collectShopifyAgreementRows", () => {
  it("keeps report components and skips gift cards and test orders", async () => {
    runShopifyGraphqlRead.mockResolvedValueOnce(salesPage());
    const collected = pageCollector();

    const summary = await collectShopifyAgreementRows(
      admin,
      SHOP,
      ZONE,
      "updated_at:>='2026-07-01T00:00:00Z'",
      "UPDATED_AT",
      null,
      collected.onPage,
    );

    // The test order still isn't in the replace scope; only real orders are.
    expect(collected.orderIds).toEqual(["gid://shopify/Order/1"]);
    expect(summary).toEqual({ orders: 1, lines: 3 });
    expect(collected.rows).toHaveLength(3);

    const sale = collected.rows.find(
      (row) => row.lineId === "gid://shopify/Sale/1",
    );
    expect(sale).toMatchObject({
      source: "SHOPIFY",
      kind: "sale",
      lineType: "PRODUCT",
      day: "2026-07-02", // 02:30Z buckets to the previous New York day
      quantity: 2,
      taxCents: 200,
      netCents: 3000, // 32.00 total − 2.00 tax
      grossCents: 3500, // net + 5.00 discount
      discountCents: 500,
      productKey: "2101",
      shopifyProductType: "Loose Leaf Tea",
    });

    const shipping = collected.rows.find(
      (row) => row.lineId === "gid://shopify/Sale/2",
    );
    expect(shipping).toMatchObject({
      kind: "sale",
      lineType: "SHIPPING",
      netCents: 1000,
      taxCents: 0,
      productKey: null,
      name: null,
    });
    expect(
      collected.rows.find((row) => row.lineId === "gid://shopify/Sale/gift"),
    ).toBeUndefined();
    expect(
      collected.rows.find((row) => row.lineId === "gid://shopify/Sale/tip"),
    ).toBeUndefined();

    const refund = collected.rows.find(
      (row) => row.lineId === "gid://shopify/Sale/3",
    );
    expect(refund).toMatchObject({
      kind: "return",
      day: "2026-07-10",
      quantity: -1,
      netCents: -1600, // −17.00 − (−1.00 tax)
      grossCents: -1850,
      taxCents: -100,
    });
  });

  it("keeps only in-window agreements from orders updated in the window", async () => {
    runShopifyGraphqlRead.mockResolvedValueOnce(salesPage());
    const collected = pageCollector();

    await collectShopifyAgreementRows(
      admin,
      SHOP,
      ZONE,
      "updated_at:>='2026-07-01T00:00:00Z'",
      "UPDATED_AT",
      { start: "2026-07-01", end: "2026-07-05" },
      collected.onPage,
    );

    // The Jul 10 refund agreement is outside the window; the order itself
    // still lands in the replace scope.
    expect(collected.rows.map((row) => row.lineId)).toEqual([
      "gid://shopify/Sale/1",
      "gid://shopify/Sale/2",
    ]);
    expect(collected.orderIds).toEqual(["gid://shopify/Order/1"]);
  });

  it("throws on GraphQL errors instead of reading them as end-of-data", async () => {
    runShopifyGraphqlRead.mockResolvedValueOnce({
      errors: [{ message: "boom" }],
    });

    await expect(
      collectShopifyAgreementRows(
        admin,
        SHOP,
        ZONE,
        "q",
        "UPDATED_AT",
        null,
        pageCollector().onPage,
      ),
    ).rejects.toThrow(/boom/);
  });

  it("streams pages through onPage, following cursors", async () => {
    const pageOne = salesPage();
    (pageOne.data.orders.pageInfo as {
      hasNextPage: boolean;
      endCursor: string | null;
    }) = {
      hasNextPage: true,
      endCursor: "cursor-2",
    };
    runShopifyGraphqlRead
      .mockResolvedValueOnce(pageOne)
      .mockResolvedValueOnce(salesPage());
    const collected = pageCollector();

    const summary = await collectShopifyAgreementRows(
      admin,
      SHOP,
      ZONE,
      "q",
      "UPDATED_AT",
      null,
      collected.onPage,
    );

    expect(runShopifyGraphqlRead).toHaveBeenCalledTimes(2);
    expect(runShopifyGraphqlRead.mock.calls[1][0].variables.after).toBe(
      "cursor-2",
    );
    // One onPage call per API page — the memory bound the streaming exists for.
    expect(collected.pages).toEqual([1, 1]);
    expect(summary).toEqual({ orders: 2, lines: 6 });
  });

  it("throws on a truncated nested connection BEFORE the page persists", async () => {
    const pageOne = salesPage();
    (
      pageOne.data.orders.nodes[0].agreements.pageInfo as {
        hasNextPage: boolean;
      }
    ).hasNextPage = true;
    runShopifyGraphqlRead.mockResolvedValueOnce(pageOne);
    const collected = pageCollector();

    await expect(
      collectShopifyAgreementRows(
        admin,
        SHOP,
        ZONE,
        "q",
        "UPDATED_AT",
        null,
        collected.onPage,
      ),
    ).rejects.toThrow(/nested agreement\/sale page limits/);

    // The partial order never reached persistence.
    expect(collected.pages).toEqual([]);
  });
});
