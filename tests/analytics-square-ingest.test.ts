import type { SquareConnection } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  collectSquareSalesLines,
  type SalesLineRow,
} from "../app/.server/analytics/square-ingest";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

// Pages stream through onPage (buffering the window OOM'd production);
// tests gather the stream back into arrays.
function pageCollector() {
  const rows: SalesLineRow[] = [];
  const orderIds: string[] = [];
  const pages: number[] = [];
  const onPage = async (pageRows: SalesLineRow[], pageOrderIds: string[]) => {
    rows.push(...pageRows);
    orderIds.push(...pageOrderIds);
    pages.push(pageOrderIds.length);
  };
  return { rows, orderIds, pages, onPage };
}

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const ZONE = "America/New_York";

/** ORDERS_READ is the grant this file is about: the analytics ingest reads
 *  orders, so the shared helper's scope string would not describe the shop
 *  under test. */
function makeConnection(
  overrides: Partial<SquareConnection> = {},
): SquareConnection {
  return makeSquareConnection(SHOP, {
    id: "conn-1",
    scopes: "ITEMS_READ ORDERS_READ",
    ...overrides,
  });
}

// 21:30Z on Jul 2 is 17:30 EDT the SAME day; 02:30Z on Jul 3 is 22:30 EDT
// STILL Jul 2 — the pair the zone bucketing test hinges on.
const ORDER_FIXTURE = {
  orders: [
    {
      id: "order-1",
      location_id: "LOC1",
      state: "COMPLETED",
      closed_at: "2026-07-02T21:30:00Z",
      updated_at: "2026-07-02T21:31:00Z",
      line_items: [
        {
          uid: "line-1",
          catalog_object_id: "VAR1",
          name: "Oolong 2 oz",
          quantity: "2",
          gross_sales_money: { amount: 3000, currency: "USD" },
          total_discount_money: { amount: 500, currency: "USD" },
          total_tax_money: { amount: 200, currency: "USD" },
        },
        {
          uid: "gift-1",
          item_type: "GIFT_CARD",
          name: "Gift card",
          quantity: "1",
          gross_sales_money: { amount: 5000, currency: "USD" },
        },
      ],
      service_charges: [
        {
          uid: "service-1",
          name: "Service charge",
          total_money: { amount: 220, currency: "USD" },
          total_tax_money: { amount: 20, currency: "USD" },
        },
      ],
      returns: [
        {
          return_line_items: [
            {
              uid: "line-1",
              catalog_object_id: "VAR1",
              name: "Oolong 2 oz",
              quantity: "1",
              gross_return_money: { amount: 1500, currency: "USD" },
              total_discount_money: { amount: 250, currency: "USD" },
              total_tax_money: { amount: 100, currency: "USD" },
            },
          ],
        },
      ],
    },
    {
      id: "order-2",
      location_id: "LOC1",
      state: "COMPLETED",
      closed_at: "2026-07-03T02:30:00Z", // 22:30 EDT on Jul 2
      updated_at: "2026-07-03T02:31:00Z",
      line_items: [
        {
          uid: "line-2",
          quantity: "1",
          name: "Walk-in item",
          gross_sales_money: { amount: 1000, currency: "USD" },
        },
      ],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  db.squareConnection.findUnique.mockResolvedValue(makeConnection());
  db.squareLocation.findMany.mockResolvedValue([{ squareLocationId: "LOC1" }]);
  db.squareVariation.findMany.mockResolvedValue([
    {
      squareVariationId: "VAR1",
      sku: "2101",
      item: {
        squareItemId: "ITEM1",
        name: "Oolong",
        categorySquareId: "CAT1",
        categoryName: "Loose Leaf Tea",
      },
    },
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("collectSquareSalesLines", () => {
  it("shapes sales, returns and gift cards with signed cents and zone-local days", async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      jsonResponse(ORDER_FIXTURE),
    );
    const collected = pageCollector();

    const summary = await collectSquareSalesLines(
      SHOP,
      ZONE,
      {
        field: "closed_at",
        startAt: new Date("2026-07-01T00:00:00Z"),
        endAt: new Date("2026-07-04T00:00:00Z"),
      },
      null,
      collected.onPage,
    );

    expect(collected.orderIds).toEqual(["order-1", "order-2"]);
    expect(summary.orders).toBe(2);
    expect(summary.maxUpdatedAt?.toISOString()).toBe(
      "2026-07-03T02:31:00.000Z",
    );

    const sale = collected.rows.find((row) => row.lineId === "sale:line-1");
    expect(sale).toMatchObject({
      source: "SQUARE",
      kind: "sale",
      lineType: "PRODUCT",
      day: "2026-07-02",
      quantity: 2,
      grossCents: 3000,
      discountCents: 500,
      netCents: 2500,
      taxCents: 200,
      productKey: "2101",
      squareCategoryId: "CAT1",
      categoryName: "Loose Leaf Tea",
      squareLocationId: "LOC1",
    });

    const serviceCharge = collected.rows.find(
      (row) => row.lineId === "service-charge:service-1",
    );
    expect(serviceCharge).toMatchObject({
      lineType: "SERVICE_CHARGE",
      grossCents: 200,
      netCents: 200,
      taxCents: 20,
      productKey: null,
      squareLocationId: "LOC1",
    });

    // The return nets against the same category, booked negative.
    const returned = collected.rows.find(
      (row) => row.lineId === "return:line-1",
    );
    expect(returned).toMatchObject({
      kind: "return",
      quantity: -1,
      grossCents: -1500,
      netCents: -1250,
      taxCents: -100,
      categoryName: "Loose Leaf Tea",
    });

    // Gift card issuance is a liability, not a sale: no fact row at all —
    // the totals sum every row, so even a labeled row would still count.
    expect(
      collected.rows.find((row) => row.lineId === "sale:gift-1"),
    ).toBeUndefined();

    // 02:30Z lands on the PREVIOUS report-local day in New York.
    const walkIn = collected.rows.find((row) => row.lineId === "sale:line-2");
    expect(walkIn).toMatchObject({ day: "2026-07-02", categoryName: null });
  });

  it("drops rows outside the day filter but still reports their order ids", async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      jsonResponse(ORDER_FIXTURE),
    );
    const collected = pageCollector();

    await collectSquareSalesLines(
      SHOP,
      ZONE,
      {
        field: "closed_at",
        startAt: new Date("2026-07-01T00:00:00Z"),
        endAt: new Date("2026-07-04T00:00:00Z"),
      },
      { start: "2026-07-03", end: "2026-07-03" }, // both orders book to Jul 2 locally
      collected.onPage,
    );

    expect(collected.rows).toEqual([]);
    expect(collected.orderIds).toEqual(["order-1", "order-2"]);
  });

  it("keeps a zero service charge and rejects one without total_money", async () => {
    const zeroFixture = structuredClone(ORDER_FIXTURE);
    const zeroCharge = zeroFixture.orders[0]!.service_charges![0]!;
    zeroCharge.total_money.amount = 0;
    zeroCharge.total_tax_money.amount = 0;
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      jsonResponse(zeroFixture),
    );
    const zero = pageCollector();

    await collectSquareSalesLines(
      SHOP,
      ZONE,
      {
        field: "closed_at",
        startAt: new Date("2026-07-01T00:00:00Z"),
        endAt: new Date("2026-07-04T00:00:00Z"),
      },
      null,
      zero.onPage,
    );

    expect(
      zero.rows.find((row) => row.lineId === "service-charge:service-1"),
    ).toMatchObject({ grossCents: 0, netCents: 0, taxCents: 0 });

    const missingFixture = structuredClone(ORDER_FIXTURE);
    delete (
      missingFixture.orders[0]!.service_charges![0]! as {
        total_money?: unknown;
      }
    ).total_money;
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      jsonResponse(missingFixture),
    );

    await expect(
      collectSquareSalesLines(
        SHOP,
        ZONE,
        {
          field: "closed_at",
          startAt: new Date("2026-07-01T00:00:00Z"),
          endAt: new Date("2026-07-04T00:00:00Z"),
        },
        null,
        pageCollector().onPage,
      ),
    ).rejects.toThrow(/service charge without total_money/);
  });

  it("returns empty without calling Square when the shop has no locations", async () => {
    db.squareLocation.findMany.mockResolvedValue([]);
    const collected = pageCollector();

    const summary = await collectSquareSalesLines(
      SHOP,
      ZONE,
      { field: "updated_at", startAt: new Date("2026-07-01T00:00:00Z") },
      null,
      collected.onPage,
    );

    expect(summary).toEqual({ orders: 0, lines: 0, maxUpdatedAt: null });
    expect(collected.pages).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("streams one onPage call per cursor page", async () => {
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(
        jsonResponse({ orders: [ORDER_FIXTURE.orders[0]], cursor: "page-2" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ orders: [ORDER_FIXTURE.orders[1]] }),
      );
    const collected = pageCollector();

    const summary = await collectSquareSalesLines(
      SHOP,
      ZONE,
      { field: "updated_at", startAt: new Date("2026-07-01T00:00:00Z") },
      null,
      collected.onPage,
    );

    expect(fetch).toHaveBeenCalledTimes(2);
    // One page, one persist — the memory bound the streaming exists for.
    expect(collected.pages).toEqual([1, 1]);
    expect(collected.orderIds).toEqual(["order-1", "order-2"]);
    expect(summary.orders).toBe(2);
    const secondBody = JSON.parse(
      (fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body as string,
    );
    expect(secondBody.cursor).toBe("page-2");
    expect(secondBody.query.sort.sort_field).toBe("UPDATED_AT");
  });
});
