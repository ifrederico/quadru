// -----------------------------------------------------------------------
// The Analytics LOADER decides which of two very different things a shop
// without working Shopify sales is told, and it got that wrong for two days in
// production.
//
// AnalyticsSourceState.lastError carries a stored marker
// ("SHOPIFY_PROTECTED_DATA_PENDING: ...") the day Shopify withholds order data
// pending its protected-customer-data approval. The page rendered "pending
// approval — nothing is broken and nothing needs doing here" off that marker
// ALONE. read_orders was an optional scope then, so every reinstall silently
// dropped it, and the pilot shop sat there being reassured about an approval
// while the real problem was a permission it no longer held.
//
// So "pending approval" now additionally requires the scope to be granted.
// The subtlety this file exists to pin down is the second half: the marker
// must STILL suppress the critical "Last sync hit a problem" banner even when
// the shop is not pending, or the fix would trade a falsely calm banner for a
// raw ACCESS_DENIED string shouted at a merchant.
// -----------------------------------------------------------------------
import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const SHOP = "shop-a.myshopify.com";

const { grantedScopesMock, squareConnectionMock, enqueueAnalyticsIngest } =
  vi.hoisted(() => ({
    grantedScopesMock: vi.fn(async () => [] as string[]),
    squareConnectionMock: vi.fn(async () => null as unknown),
    enqueueAnalyticsIngest: vi.fn(async () => ({ isDuplicate: false })),
  }));

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({
      admin: { graphql: vi.fn() },
      session: { shop: SHOP },
    })),
  },
  unauthenticated: { admin: vi.fn() },
}));

// Only the grant lookup is driven; shopifyReauthorizeUrl and hasShopifyScopes
// are the real implementations, because the URL shape is part of what is
// asserted here.
vi.mock("../app/.server/shopify/access-scopes", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/shopify/access-scopes")
    >();
  return { ...actual, getShopifyGrantedScopes: grantedScopesMock };
});

// The marker prefix has to keep its real value — the loader matches on it.
vi.mock("../app/.server/analytics/ingest-job", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/analytics/ingest-job")
    >();
  return { ...actual, enqueueAnalyticsIngest };
});

vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, getSquareConnection: squareConnectionMock };
});

vi.mock("../app/.server/analytics/report-zone", () => ({
  FALLBACK_REPORT_ZONE: { zone: "UTC", currency: "USD" },
  getReportZone: vi.fn(async () => ({ zone: "UTC", currency: "USD" })),
}));

vi.mock("../app/.server/analytics/aggregate", () => {
  const emptyWindow = {
    grossCents: 0,
    discountCents: 0,
    reversalCents: 0,
    netCents: 0,
    taxCents: 0,
    totalCents: 0,
    orders: 0,
  };
  return {
    computeSalesOverTime: vi.fn(async () => ({
      range: { start: "2026-07-01", end: "2026-07-28" },
      comparison: { start: "2025-07-01", end: "2025-07-28" },
      points: [],
      totalTy: 0,
      totalLy: 0,
      changePct: null,
    })),
    computeSalesSummary: vi.fn(async () => ({
      current: emptyWindow,
      comparison: emptyWindow,
    })),
    computeSalesByChannel: vi.fn(async () => [
      { source: "SHOPIFY", sales: 0, orders: 0 },
      { source: "SQUARE", sales: 0, orders: 0 },
    ]),
    computeOrdersAndAovOverTime: vi.fn(async () => {
      const emptySeries = {
        points: [],
        totalTy: 0,
        totalLy: 0,
        changePct: null,
        range: { start: "2026-07-01", end: "2026-07-28" },
        comparison: { start: "2025-07-01", end: "2025-07-28" },
      };
      return { orders: emptySeries, aov: emptySeries };
    }),
    computeTopProducts: vi.fn(async () => []),
    computeSalesByCategory: vi.fn(async () => []),
    computeSalesByLocation: vi.fn(async () => []),
    loadSalesLedgerWindow: vi.fn(async () => []),
  };
});

vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: vi.fn() }));

import prisma from "../app/db.server";
import { SHOPIFY_PCD_PENDING_PREFIX } from "../app/.server/analytics/ingest-job";
import { loader } from "../app/routes/app.analytics";

const db = prisma as unknown as PrismaMock;
const DAY_MS = 24 * 60 * 60 * 1000;

const PCD_MARKER = `${SHOPIFY_PCD_PENDING_PREFIX}Access denied for orders field: ACCESS_DENIED`;

function dayDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

function shopifyStateWithError(lastError: string) {
  return [
    {
      shop: SHOP,
      source: "SHOPIFY",
      watermark: null,
      lastSyncedAt: null,
      historyStartDay: null,
      lastError,
      updatedAt: new Date(),
    },
  ];
}

function get(query = "") {
  return loader({
    request: new Request(`https://app.example.com/app/analytics${query}`),
    params: {},
    context: {},
  } as LoaderFunctionArgs);
}

beforeEach(() => {
  grantedScopesMock.mockResolvedValue([]);
  squareConnectionMock.mockResolvedValue(null);
  enqueueAnalyticsIngest.mockClear();
  db.analyticsSourceState.findMany.mockResolvedValue([]);
  db.shopSettings.findUnique.mockResolvedValue(null);
});

describe("app.analytics loader — the Shopify order-access states", () => {
  it("restores the saved range unless the URL selects another range", async () => {
    db.shopSettings.findUnique.mockResolvedValue({
      analyticsRangePreset: "yesterday",
      analyticsRangeStart: null,
      analyticsRangeEnd: null,
    });

    await expect(get()).resolves.toMatchObject({ preset: "yesterday" });
    await expect(get("?preset=today")).resolves.toMatchObject({
      preset: "today",
    });
  });

  it("does not call a shop 'pending approval' when it no longer holds read_orders", async () => {
    // The te-company case exactly: the marker was written the day the scope
    // WAS held, then a reinstall dropped the scope and nothing rewrote it.
    grantedScopesMock.mockResolvedValue([
      "read_products",
      "write_products",
      "read_inventory",
      "write_inventory",
      "read_locations",
    ]);
    db.analyticsSourceState.findMany.mockResolvedValue(
      shopifyStateWithError(PCD_MARKER),
    );

    const data = await get();

    expect(data.shopify.ready).toBe(false);
    expect(data.shopify.approvalPending).toBe(false);
    // And the marker still must not reach the critical banner: its raw text is
    // an internal classification, not a sentence for a merchant.
    expect(data.shopify.lastError).toBeNull();
  });

  it("calls a shop that DOES hold read_orders pending approval", async () => {
    grantedScopesMock.mockResolvedValue([
      "read_products",
      "write_products",
      "read_inventory",
      "write_inventory",
      "read_locations",
      "read_orders",
      "read_all_orders",
    ]);
    db.analyticsSourceState.findMany.mockResolvedValue(
      shopifyStateWithError(PCD_MARKER),
    );

    const data = await get();

    expect(data.shopify.ready).toBe(true);
    expect(data.shopify.approvalPending).toBe(true);
    expect(data.shopify.lastError).toBeNull();
    expect(data.shopify.pendingSince).not.toBeNull();
  });

  it("does not resurrect the banner when a shop RE-GRANTS the scope against an old marker", async () => {
    // The path te-company takes out of this bug, and the one `&& ready` alone
    // did not cover: the merchant accepts the updated permissions, `ready`
    // flips back to true, and the marker nobody rewrote is still sitting on
    // the row. Without the freshness guard the page would greet them with the
    // same "nothing needs doing here" the moment they did the thing it asked
    // for — and, because awaitingFirstSync excludes approvalPending, it would
    // suppress the first-sync banner and its poller too, so the lie would sit
    // there until a manual reload.
    grantedScopesMock.mockResolvedValue([
      "read_products",
      "write_products",
      "read_inventory",
      "write_inventory",
      "read_locations",
      "read_orders",
      "read_all_orders",
    ]);
    const state = shopifyStateWithError(PCD_MARKER);
    state[0].updatedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    db.analyticsSourceState.findMany.mockResolvedValue(state);

    const data = await get();

    expect(data.shopify.ready).toBe(true);
    expect(data.shopify.approvalPending).toBe(false);
    expect(data.shopify.lastError).toBeNull();
  });

  it("still reports an ordinary failure in the error banner", async () => {
    // Suppression is keyed to the PCD marker, not to every Shopify error —
    // a real failure must keep surfacing whether or not the scope is held.
    grantedScopesMock.mockResolvedValue(["read_orders", "read_all_orders"]);
    db.analyticsSourceState.findMany.mockResolvedValue(
      shopifyStateWithError("Shopify order read failed: 500"),
    );

    const data = await get();

    expect(data.shopify.approvalPending).toBe(false);
    expect(data.shopify.lastError).toBe("Shopify order read failed: 500");
  });

  it("starts the full backfill after the shop grants all-orders access", async () => {
    grantedScopesMock.mockResolvedValue(["read_orders", "read_all_orders"]);
    db.analyticsSourceState.findMany.mockResolvedValue([
      {
        shop: SHOP,
        source: "SHOPIFY",
        watermark: new Date(),
        lastSyncedAt: new Date(),
        historyStartDay: dayDaysAgo(60),
        lastError: null,
        updatedAt: new Date(),
      },
    ]);

    await get();

    expect(enqueueAnalyticsIngest).toHaveBeenCalledWith(SHOP, { auto: true });
  });

  it("waits six hours before retrying a failed history expansion", async () => {
    grantedScopesMock.mockResolvedValue(["read_orders", "read_all_orders"]);
    const state = [
      {
        shop: SHOP,
        source: "SHOPIFY",
        watermark: new Date(Date.now() - DAY_MS),
        lastSyncedAt: new Date(Date.now() - DAY_MS),
        historyStartDay: dayDaysAgo(60),
        lastError: "Shopify order read failed: 500",
        updatedAt: new Date(),
      },
    ];
    db.analyticsSourceState.findMany.mockResolvedValue(state);

    await get();

    expect(enqueueAnalyticsIngest).not.toHaveBeenCalled();

    state[0].updatedAt = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await get();

    expect(enqueueAnalyticsIngest).toHaveBeenCalledWith(SHOP, { auto: true });
  });

  it("exposes the reauthorize URL the 'Add Shopify sales' banner links to", async () => {
    // Both order scopes are required.
    // Use Shopify's managed-installation update screen.
    const data = await get();

    expect(data.reauthorizeUrl).toContain("admin.shopify.com/store/shop-a");
    expect(data.reauthorizeUrl).toContain("/apps/");
  });
});
