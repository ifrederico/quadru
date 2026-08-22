import { describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  attachComplianceDisclosureSummary,
  complianceDataRequestDueAt,
  complianceDataRequestMetrics,
  complianceDataRequestQueueNeedsAttention,
  listOpenComplianceDataRequests,
  markComplianceDataRequestFulfilled,
  normalizeRequestedOrderIds,
  normalizeShopifyDataRequestId,
  openComplianceDataRequest,
} from "../app/.server/compliance/data-requests";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

describe("compliance data request identity", () => {
  it("normalizes Shopify's request id and rejects a missing identity", () => {
    expect(normalizeShopifyDataRequestId(9999)).toBe("9999");
    expect(normalizeShopifyDataRequestId(" 9999 ")).toBe("9999");
    expect(() => normalizeShopifyDataRequestId(undefined)).toThrow(
      /missing data_request.id/,
    );
  });

  it("retains only valid, deduplicated order resource ids", () => {
    expect(
      normalizeRequestedOrderIds([
        299938,
        "299938",
        " gid://shopify/Order/280263 ",
        null,
        {},
        "",
      ]),
    ).toEqual(["299938", "gid://shopify/Order/280263"]);
  });
});

describe("openComplianceDataRequest", () => {
  it("creates a 30-day OPEN case without customer identity fields", async () => {
    const receivedAt = new Date("2026-07-28T01:00:00.000Z");

    await openComplianceDataRequest({
      shop: SHOP,
      shopifyRequestId: 9999,
      ordersRequested: [299938],
      receivedAt,
    });

    const args = db.complianceDataRequest.upsert.mock.calls[0][0];
    expect(args.where).toEqual({
      shop_shopifyRequestId: {
        shop: SHOP,
        shopifyRequestId: "9999",
      },
    });
    expect(args.create).toMatchObject({
      shop: SHOP,
      shopifyRequestId: "9999",
      requestedOrderIds: ["299938"],
      disclosureSummary: [],
      status: "OPEN",
      receivedAt,
      dueAt: new Date("2026-08-27T01:00:00.000Z"),
    });
    expect(Object.keys(args.create)).not.toContain("customer");
    expect(Object.keys(args.create)).not.toContain("email");
    expect(complianceDataRequestDueAt(receivedAt)).toEqual(args.create.dueAt);
  });

  it("uses one unique key on redelivery without moving the original clock or status", async () => {
    await openComplianceDataRequest({
      shop: SHOP,
      shopifyRequestId: "request-1",
      ordersRequested: [1],
      receivedAt: new Date("2026-07-28T01:00:00.000Z"),
    });
    await openComplianceDataRequest({
      shop: SHOP,
      shopifyRequestId: "request-1",
      ordersRequested: [1, 2],
      receivedAt: new Date("2026-07-29T01:00:00.000Z"),
    });

    const [first, second] = db.complianceDataRequest.upsert.mock.calls.map(
      (call: [{ where: unknown; update: Record<string, unknown> }]) => call[0],
    );
    expect(second.where).toEqual(first.where);
    expect(second.update).toEqual({});
    expect(second.update).not.toHaveProperty("requestedOrderIds");
    expect(second.update).not.toHaveProperty("receivedAt");
    expect(second.update).not.toHaveProperty("dueAt");
    expect(second.update).not.toHaveProperty("status");
    expect(second.update).not.toHaveProperty("completedAt");
  });

  it("attaches the minimal per-order count summary to the same case", async () => {
    const generatedAt = new Date("2026-07-28T01:01:00.000Z");

    await attachComplianceDisclosureSummary({
      shop: SHOP,
      shopifyRequestId: 9999,
      disclosures: [
        { orderId: "gid://shopify/Order/299938", lineCount: 4 },
      ],
      generatedAt,
    });

    expect(db.complianceDataRequest.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        shopifyRequestId: "9999",
        status: "OPEN",
      },
      data: {
        disclosureSummary: [
          { orderId: "gid://shopify/Order/299938", lineCount: 4 },
        ],
        summaryGeneratedAt: generatedAt,
      },
    });
  });

  it("does not restore disclosure data after completion wins a race", async () => {
    db.complianceDataRequest.updateMany.mockResolvedValue({ count: 0 });
    db.complianceDataRequest.findUnique.mockResolvedValue({
      status: "FULFILLED",
    });

    await expect(
      attachComplianceDisclosureSummary({
        shop: SHOP,
        shopifyRequestId: 9999,
        disclosures: [
          { orderId: "gid://shopify/Order/299938", lineCount: 4 },
        ],
      }),
    ).resolves.toMatchObject({ updated: false, summaryGeneratedAt: null });
    expect(db.complianceDataRequest.updateMany.mock.calls[0][0].where).toEqual({
      shop: SHOP,
      shopifyRequestId: "9999",
      status: "OPEN",
    });
  });

  it("fails when the durable case disappears before summary commit", async () => {
    db.complianceDataRequest.updateMany.mockResolvedValue({ count: 0 });
    db.complianceDataRequest.findUnique.mockResolvedValue(null);

    await expect(
      attachComplianceDisclosureSummary({
        shop: SHOP,
        shopifyRequestId: 9999,
        disclosures: [],
      }),
    ).rejects.toThrow(/disappeared before summary commit/);
  });
});

describe("compliance operator seam", () => {
  it("lists OPEN cases by deadline and marks overdue in the returned projection", async () => {
    db.complianceDataRequest.findMany.mockResolvedValue([
      {
        id: "case-1",
        shop: SHOP,
        shopifyRequestId: "9999",
        requestedOrderIds: ["299938"],
        disclosureSummary: [],
        summaryGeneratedAt: null,
        receivedAt: new Date("2026-06-01T00:00:00.000Z"),
        dueAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    ]);

    const result = await listOpenComplianceDataRequests({
      now: new Date("2026-07-28T00:00:00.000Z"),
      limit: 25,
    });

    expect(db.complianceDataRequest.findMany).toHaveBeenCalledWith({
      where: { status: "OPEN" },
      orderBy: [{ dueAt: "asc" }, { receivedAt: "asc" }],
      take: 25,
      select: expect.any(Object),
    });
    expect(result[0]).toMatchObject({ id: "case-1", overdue: true });
  });

  it("exposes open, overdue, and missing-summary counts", async () => {
    db.complianceDataRequest.count
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);

    await expect(
      complianceDataRequestMetrics(new Date("2026-07-28T00:00:00.000Z")),
    ).resolves.toEqual({ open: 5, overdue: 2, missingSummary: 1 });
  });

  it("alerts before the deadline while any case remains actionable", () => {
    expect(
      complianceDataRequestQueueNeedsAttention({
        open: 1,
        overdue: 0,
        missingSummary: 0,
      }),
    ).toBe(true);
    expect(
      complianceDataRequestQueueNeedsAttention({
        open: 0,
        overdue: 0,
        missingSummary: 0,
      }),
    ).toBe(false);
  });

  it("completes only an OPEN case whose summary is ready", async () => {
    db.complianceDataRequest.updateMany.mockResolvedValue({ count: 1 });
    const completedAt = new Date("2026-07-28T02:00:00.000Z");

    await expect(
      markComplianceDataRequestFulfilled("case-1", completedAt),
    ).resolves.toBe(true);
    expect(db.complianceDataRequest.updateMany).toHaveBeenCalledWith({
      where: {
        id: "case-1",
        status: "OPEN",
        summaryGeneratedAt: { not: null },
      },
      data: {
        status: "FULFILLED",
        completedAt,
        requestedOrderIds: [],
        disclosureSummary: [],
      },
    });
  });

  it("is idempotent when completion no longer matches an OPEN case", async () => {
    db.complianceDataRequest.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      markComplianceDataRequestFulfilled("case-1"),
    ).resolves.toBe(false);
  });
});
