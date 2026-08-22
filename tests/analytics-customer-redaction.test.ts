// Unit tests for the order-scoped GDPR primitives the compliance webhook
// calls. The route tests (tests/webhooks.test.ts) prove the topic branching;
// these prove the two properties the branching depends on: a numeric payload
// id has to be translated into the global id the ledger actually stores, and
// no statement may ever be able to reach a SQUARE row.

import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  redactShopifyOrderLines,
  summarizeShopifyOrderLines,
  sweepRedactedShopifyOrders,
  toShopifyOrderIdCandidates,
} from "../app/.server/analytics/customer-redaction";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

describe("toShopifyOrderIdCandidates", () => {
  it("maps a bare numeric payload id to the stored global id, keeping both spellings", () => {
    // analytics/shopify-ingest.ts persists `order.id` straight from the Admin
    // GraphQL response, so the GID is the form that actually matches. The bare
    // id is kept as the defensive second spelling.
    expect(toShopifyOrderIdCandidates([299938])).toEqual([
      "gid://shopify/Order/299938",
      "299938",
    ]);
  });

  it("accepts an id that already arrived as a global id", () => {
    expect(
      toShopifyOrderIdCandidates(["gid://shopify/Order/299938"]),
    ).toEqual(["gid://shopify/Order/299938", "299938"]);
  });

  it("drops junk and de-duplicates rather than widening the match", () => {
    // A malformed payload must not be able to turn into an empty-string or
    // null match that could sweep in unrelated rows.
    expect(
      toShopifyOrderIdCandidates([null, undefined, "", "  ", {}, 1, "1"]),
    ).toEqual(["gid://shopify/Order/1", "1"]);
  });
});

describe("redactShopifyOrderLines", () => {
  it("issues one source-scoped delete and reports how many rows went", async () => {
    db.analyticsSalesLine.deleteMany.mockResolvedValue({ count: 7 });

    const result = await redactShopifyOrderLines(SHOP, [299938, 280263]);

    expect(result.deleted).toBe(7);
    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        orderId: {
          in: [
            "gid://shopify/Order/299938",
            "299938",
            "gid://shopify/Order/280263",
            "280263",
          ],
        },
      },
    });
  });

  it("chunks a very large redaction instead of building one unbounded IN list", async () => {
    // 400 orders => 800 candidate ids => two statements at the 500 chunk.
    const orders = Array.from({ length: 400 }, (_, i) => 1000 + i);

    await redactShopifyOrderLines(SHOP, orders);

    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledTimes(2);
    const sizes = db.analyticsSalesLine.deleteMany.mock.calls.map(
      (call: [{ where: { orderId: { in: string[] } } }]) =>
        call[0].where.orderId.in.length,
    );
    expect(sizes).toEqual([500, 300]);
  });

  it("does nothing when the payload names no orders", async () => {
    const result = await redactShopifyOrderLines(SHOP, []);

    expect(result).toEqual({ deleted: 0, matchedOrderIds: [] });
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
  });
});

describe("summarizeShopifyOrderLines", () => {
  it("returns per-order row counts for the requested orders only", async () => {
    db.analyticsSalesLine.groupBy.mockResolvedValue([
      { orderId: "gid://shopify/Order/299938", _count: { _all: 4 } },
      { orderId: "gid://shopify/Order/280263", _count: { _all: 1 } },
    ]);

    const disclosures = await summarizeShopifyOrderLines(SHOP, [299938, 280263]);

    expect(disclosures).toEqual([
      { orderId: "gid://shopify/Order/299938", lineCount: 4 },
      { orderId: "gid://shopify/Order/280263", lineCount: 1 },
    ]);
    const args = db.analyticsSalesLine.groupBy.mock.calls[0][0];
    expect(args.where.source).toBe("SHOPIFY");
    expect(args.by).toEqual(["orderId"]);
  });

  it("is read-only — a disclosure request never deletes", async () => {
    await summarizeShopifyOrderLines(SHOP, [299938]);

    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
  });
});

describe("redaction durability (tombstone ordering)", () => {
  it("commits the tombstones BEFORE the delete — the webhook half of the ordering proof", async () => {
    const order: string[] = [];
    db.analyticsRedactedOrder.createMany.mockImplementation(async () => {
      order.push("tombstone");
      return { count: 2 };
    });
    db.analyticsSalesLine.deleteMany.mockImplementation(async () => {
      order.push("delete");
      return { count: 2 };
    });

    await redactShopifyOrderLines(SHOP, [299938]);

    // Ingest sweeps against tombstones it reads after committing its pages;
    // that only closes the race if the webhook's tombstones land before its
    // delete. Reversing this order silently reopens the resurrection window.
    expect(order).toEqual(["tombstone", "delete"]);
    expect(db.analyticsRedactedOrder.createMany).toHaveBeenCalledWith({
      data: [
        { shop: SHOP, orderId: "gid://shopify/Order/299938" },
        { shop: SHOP, orderId: "299938" },
      ],
      skipDuplicates: true,
    });
  });
});

describe("sweepRedactedShopifyOrders", () => {
  it("deletes only source-scoped rows for tombstoned orders and reports the count", async () => {
    db.analyticsRedactedOrder.findMany.mockResolvedValue([
      { orderId: "gid://shopify/Order/299938" },
      { orderId: "299938" },
    ]);
    db.analyticsSalesLine.deleteMany.mockResolvedValue({ count: 3 });

    await expect(sweepRedactedShopifyOrders(SHOP)).resolves.toBe(3);
    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        orderId: { in: ["gid://shopify/Order/299938", "299938"] },
      },
    });
  });

  it("costs one read and issues no delete when the shop has no tombstones", async () => {
    db.analyticsRedactedOrder.findMany.mockResolvedValue([]);

    await expect(sweepRedactedShopifyOrders(SHOP)).resolves.toBe(0);
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalled();
  });
});
