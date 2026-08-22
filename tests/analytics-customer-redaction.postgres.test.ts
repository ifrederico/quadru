import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import { redactShopifyOrderLines } from "../app/.server/analytics/customer-redaction";

// Real-PostgreSQL suite for the GDPR order redaction (audit finding
// "customers/redact ... hard-coded no-ops"). The mock suite asserts the WHERE
// shape; a mock cannot prove the two things that make running this inline in a
// webhook defensible:
//
//  1. THE DELETE IS AN INDEX SCAN, NOT A SEQUENTIAL SCAN. Shopify gives a
//     webhook five seconds; a shop with a two-year ledger has a large
//     AnalyticsSalesLine, and a sequential scan per redaction would eventually
//     miss that budget. The predicate is (shop, source, orderId IN (...)),
//     which is the leading three columns of @@unique([shop, source, orderId,
//     lineId]) — this test reads the planner's own answer via EXPLAIN rather
//     than trusting that reading.
//
//     Measured on 200k seeded rows while writing this: "Index Scan using
//     AnalyticsSalesLine_shop_source_orderId_lineId_key", 17 shared buffers,
//     0.077 ms execution.
//
//  2. SQUARE ROWS SURVIVE. Square-source rows are the merchant's own
//     point-of-sale history under a separate authorization; a Shopify customer
//     redaction says nothing about them. The source pin is what protects them,
//     and only a real delete against real rows proves it holds.
//
// Env-gated exactly like the other *.postgres.test.ts suites: a no-op unless
// REDACTION_POSTGRES_TESTS=1 and DATABASE_URL points at a throwaway Postgres
// with the migrations applied. Run locally via:
//   REDACTION_POSTGRES_TESTS=1 DATABASE_URL=... \
//     npx vitest run tests/analytics-customer-redaction.postgres.test.ts
const RUN_POSTGRES_TESTS = process.env.REDACTION_POSTGRES_TESTS === "1";
const SHOP = "redaction-postgres-test-shop.example";

// Enough rows that a sequential scan is never the planner's cheapest option —
// on a handful of rows Postgres correctly ignores every index, so a small
// fixture would make the EXPLAIN assertion meaningless.
const ROW_COUNT = 20_000;
// Both EVEN, because the seed puts even indexes on the SHOPIFY side: these
// two have to be Shopify orders for "one is erased, the other is not" to mean
// anything.
const REDACTED_ORDER = 242;
const KEPT_ORDER = 998;

const control = new PrismaClient();

async function deleteTestRows(): Promise<void> {
  await control.analyticsSalesLine.deleteMany({ where: { shop: SHOP } });
}

async function seed(): Promise<void> {
  await deleteTestRows();
  const rows = [];
  for (let i = 0; i < ROW_COUNT; i += 1) {
    // Alternating sources with COLLIDING order-id numbers on purpose: the
    // Square rows carry the same numeric suffix as the Shopify ones, so a
    // redaction that forgot the source pin would take them with it.
    const isShopify = i % 2 === 0;
    const orderNumber = i % 1000;
    rows.push({
      shop: SHOP,
      source: isShopify ? "SHOPIFY" : "SQUARE",
      orderId: isShopify
        ? `gid://shopify/Order/${orderNumber}`
        : `${orderNumber}`,
      lineId: `line-${i}`,
      kind: "sale",
      day: "2026-07-01",
      happenedAt: new Date("2026-07-01T12:00:00.000Z"),
      quantity: 1,
      grossCents: 100,
      discountCents: 0,
      netCents: 100,
      taxCents: 0,
      currency: "USD",
    });
  }
  await control.analyticsSalesLine.createMany({ data: rows });
  // Without fresh statistics the planner has no row estimates for a
  // just-populated table and its choice would say nothing about production.
  await control.$executeRawUnsafe('ANALYZE "AnalyticsSalesLine"');
}

describe.runIf(RUN_POSTGRES_TESTS)("GDPR order redaction (PostgreSQL)", () => {
  beforeEach(seed);

  afterAll(async () => {
    await deleteTestRows();
    await Promise.all([prisma.$disconnect(), control.$disconnect()]);
  });

  it("erases the named Shopify orders and leaves every Square row standing", async () => {
    const before = await control.analyticsSalesLine.count({ where: { shop: SHOP } });
    expect(before).toBe(ROW_COUNT);

    const result = await redactShopifyOrderLines(SHOP, [REDACTED_ORDER]);

    expect(result.deleted).toBeGreaterThan(0);
    expect(
      await control.analyticsSalesLine.count({
        where: { shop: SHOP, source: "SHOPIFY", orderId: `gid://shopify/Order/${REDACTED_ORDER}` },
      }),
    ).toBe(0);
    // The Square rows sharing that numeric order id are untouched.
    expect(
      await control.analyticsSalesLine.count({
        where: { shop: SHOP, source: "SQUARE" },
      }),
    ).toBe(ROW_COUNT / 2);
    // And an unrelated Shopify order is untouched too.
    expect(
      await control.analyticsSalesLine.count({
        where: { shop: SHOP, source: "SHOPIFY", orderId: `gid://shopify/Order/${KEPT_ORDER}` },
      }),
    ).toBeGreaterThan(0);
  });

  it("is idempotent — the second delivery removes nothing and still succeeds", async () => {
    await redactShopifyOrderLines(SHOP, [REDACTED_ORDER]);
    const second = await redactShopifyOrderLines(SHOP, [REDACTED_ORDER]);

    expect(second.deleted).toBe(0);
  });

  it("resolves the delete as an index scan on the identity key, not a table scan", async () => {
    // EXPLAIN without ANALYZE: the plan is what is being asserted, and running
    // the delete for real here would only shrink the fixture.
    const plan = await control.$queryRawUnsafe<{ "QUERY PLAN": string }[]>(
      `EXPLAIN DELETE FROM "AnalyticsSalesLine"
         WHERE shop = $1 AND source = 'SHOPIFY'
           AND "orderId" IN ('gid://shopify/Order/1', '1', 'gid://shopify/Order/2', '2')`,
      SHOP,
    );
    const text = plan.map((line) => line["QUERY PLAN"]).join("\n");

    expect(text).toMatch(/Index Scan/);
    expect(text).toContain(
      "AnalyticsSalesLine_shop_source_orderId_lineId_key",
    );
    expect(text).not.toMatch(/Seq Scan/);
  });
});
