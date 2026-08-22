import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const {
  collectSquareSalesLines,
  collectShopifyAgreementRows,
  getReportZone,
  admin,
} = vi.hoisted(() => ({
  collectSquareSalesLines: vi.fn(),
  collectShopifyAgreementRows: vi.fn(),
  getReportZone: vi.fn(),
  admin: { graphql: vi.fn() },
}));

vi.mock("../app/.server/analytics/square-ingest", () => ({
  collectSquareSalesLines,
}));
vi.mock("../app/.server/analytics/shopify-ingest", async (importOriginal) => ({
  // The typed error class must be the REAL one: ingest-job classifies the
  // protected-data denial with instanceof against it.
  ...(await importOriginal<object>()),
  collectShopifyAgreementRows,
}));
vi.mock("../app/.server/analytics/report-zone", () => ({ getReportZone }));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: { admin: vi.fn(async () => ({ admin })) },
}));
vi.mock("../app/.server/shopify/access-scopes", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getShopifyGrantedScopes: vi.fn(async () => [
    "read_products",
    "read_orders",
    "read_all_orders",
  ]),
}));
vi.mock("../app/.server/square/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSquareConnection: vi.fn(async () => ({
    shop: SHOP,
    scopes: "ITEMS_READ ORDERS_READ",
    authFailedAt: null,
  })),
}));

import prisma from "../app/db.server";
import { ShopifyOrdersAccessDeniedError } from "../app/.server/analytics/shopify-ingest";
import { getSquareConnection } from "../app/.server/square/client";
import { getShopifyGrantedScopes } from "../app/.server/shopify/access-scopes";
import {
  ANALYTICS_BACKFILL_DAYS,
  ANALYTICS_LEDGER_VERSION,
  ANALYTICS_OVERLAP_MS,
  INGEST_STALE_MS,
  SHOPIFY_BACKFILL_DAYS,
  SHOPIFY_LIMITED_BACKFILL_DAYS,
  SHOPIFY_PCD_PENDING_PREFIX,
  SHOPIFY_PCD_REPROBE_MS,
  analyticsIngestDue,
  runAnalyticsIngestJob,
} from "../app/.server/analytics/ingest-job";
import type { SyncJobContext } from "../app/.server/sync-jobs";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const DAY_MS = 24 * 60 * 60 * 1000;

type AnalyticsSource = "SQUARE" | "SHOPIFY";

function dayDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

function mockSourceStates(
  states: Partial<Record<AnalyticsSource, Record<string, unknown>>>,
): void {
  db.analyticsSourceState.findUnique.mockImplementation(
    async (args: { where: { shop_source: { source: AnalyticsSource } } }) => {
      const source = args.where.shop_source.source;
      return (states[source] ?? null) as never;
    },
  );
}

function makeContext(): SyncJobContext {
  return {
    job: { shop: SHOP } as never,
    db: prisma as never,
    reportProgress: vi.fn(async () => true),
    recordLinkResults: vi.fn(async () => {}),
    alreadyRecordedLinkIds: vi.fn(async () => new Set<string>()),
    log: vi.fn(),
  };
}

beforeEach(() => {
  getReportZone.mockResolvedValue({
    zone: "America/New_York",
    currency: "USD",
  });
  collectSquareSalesLines.mockResolvedValue({
    orders: 0,
    lines: 0,
    maxUpdatedAt: null,
  });
  collectShopifyAgreementRows.mockResolvedValue({ orders: 0, lines: 0 });
  db.analyticsSourceState.findUnique.mockResolvedValue(null);
});

describe("runAnalyticsIngestJob", () => {
  it("backfills a capped window on first run and stamps the watermark from run start", async () => {
    const before = Date.now();
    await runAnalyticsIngestJob(makeContext());

    const squareFilter = collectSquareSalesLines.mock.calls[0][2];
    expect(squareFilter.field).toBe("closed_at");
    const windowDays =
      (squareFilter.endAt.getTime() - squareFilter.startAt.getTime()) /
      86_400_000;
    expect(Math.round(windowDays)).toBe(ANALYTICS_BACKFILL_DAYS);

    // Shopify searches updated orders. This includes refunds on older orders.
    const shopifySearch = collectShopifyAgreementRows.mock
      .calls[0][3] as string;
    expect(shopifySearch).toMatch(/^updated_at:>=/);
    expect(collectShopifyAgreementRows.mock.calls[0][4]).toBe("UPDATED_AT");
    const shopifySince = Date.parse(shopifySearch.match(/'(.+)'/)![1]);
    const shopifyWindowDays = (before - shopifySince) / 86_400_000;
    expect(Math.round(shopifyWindowDays)).toBe(SHOPIFY_BACKFILL_DAYS);
    expect(collectShopifyAgreementRows.mock.calls[0][5]).toEqual({
      start: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      end: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });

    // Watermark = run start (never a provider clock); backfilledAt and the
    // honest history start both recorded.
    const upserts = db.analyticsSourceState.upsert.mock.calls;
    expect(upserts).toHaveLength(2);
    for (const [args] of upserts) {
      expect(args.create.watermark.getTime()).toBeGreaterThanOrEqual(before);
      expect(args.create.backfilledAt).toBeInstanceOf(Date);
      expect(args.create.historyStartDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("caps the Shopify backfill at 60 days without read_all_orders", async () => {
    // The Quadru Dev app (and a shop that has not accepted the updated
    // permissions) holds only read_orders. Asking past its 60-day reach
    // would not error — it would silently return 60 days under a clean
    // watermark — so the window follows the grant.
    (
      getShopifyGrantedScopes as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(["read_products", "read_orders"]);
    const before = Date.now();

    await runAnalyticsIngestJob(makeContext());

    const search = collectShopifyAgreementRows.mock.calls[0][3] as string;
    const since = Date.parse(search.match(/'(.+)'/)![1]);
    expect(Math.round((before - since) / 86_400_000)).toBe(
      SHOPIFY_LIMITED_BACKFILL_DAYS,
    );
  });

  it("refuses to persist a truncated Shopify ledger", async () => {
    // The collector throws before the offending page reaches onPage.
    collectShopifyAgreementRows.mockRejectedValueOnce(
      new Error(
        "order gid://shopify/Order/1 exceeded nested agreement/sale page limits; refusing to persist a partial ledger",
      ),
    );

    await expect(runAnalyticsIngestJob(makeContext())).rejects.toThrow(
      /nested agreement\/sale page limits/,
    );

    // Nothing deleted, nothing inserted, no watermark for SHOPIFY: the
    // partial ledger never reaches the fact table.
    expect(db.analyticsSalesLine.deleteMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ source: "SHOPIFY" }),
      }),
    );
    const shopifyUpserts = db.analyticsSourceState.upsert.mock.calls.filter(
      ([args]: [{ create: { source: string } }]) =>
        args.create.source === "SHOPIFY",
    ) as Array<[{ create: { watermark?: Date; lastError?: string } }]>;
    expect(shopifyUpserts).toHaveLength(1);
    expect(shopifyUpserts[0][0].create.watermark).toBeUndefined();
    expect(shopifyUpserts[0][0].create.lastError).toMatch(/page limits/);
  });

  it("sweeps redacted orders even when the pass fails after persisting a page", async () => {
    // Both spellings of one order, exactly what redactShopifyOrderLines
    // tombstones — and deliberately a DIFFERENT id list from the page's own
    // replace below, so the sweep's delete is identifiable in the call log.
    db.analyticsRedactedOrder.findMany.mockResolvedValue([
      { orderId: "gid://shopify/Order/1" },
      { orderId: "1" },
    ]);
    db.analyticsSalesLine.deleteMany.mockResolvedValue({ count: 2 });

    // Page 1 persists (re-inserting the tombstoned order), page 2 hits the
    // nested page limit and throws — the same failure on every retry, so
    // without a guaranteed sweep the redacted rows sit in the ledger for as
    // long as the ingest stays broken.
    collectShopifyAgreementRows.mockImplementationOnce(
      async (...args: unknown[]) => {
        const onPage = args[6] as (
          rows: unknown[],
          orderIds: string[],
        ) => Promise<void>;
        await onPage(
          [
            {
              shop: SHOP,
              source: "SHOPIFY",
              orderId: "gid://shopify/Order/1",
              lineId: "line-1",
            },
          ],
          ["gid://shopify/Order/1"],
        );
        throw new Error(
          "order gid://shopify/Order/2 exceeded nested agreement/sale page limits; refusing to persist a partial ledger",
        );
      },
    );

    const context = makeContext();
    await expect(runAnalyticsIngestJob(context)).rejects.toThrow(/page limits/);

    // The sweep still ran, source-scoped and against the TOMBSTONED ids —
    // not the page's own id list.
    expect(db.analyticsRedactedOrder.findMany).toHaveBeenCalledWith({
      where: { shop: SHOP },
      select: { orderId: true },
    });
    expect(db.analyticsSalesLine.deleteMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        orderId: { in: ["gid://shopify/Order/1", "1"] },
      },
    });
    expect(context.log).toHaveBeenCalledWith({
      type: "analytics-ingest",
      source: "SHOPIFY",
      event: "redaction-sweep",
      shop: SHOP,
      swept: 2,
    });

    // ...and the failure is recorded exactly as it was before the sweep
    // moved: one SHOPIFY row carrying lastError, no watermark, job throws.
    const shopifyUpserts = db.analyticsSourceState.upsert.mock.calls.filter(
      ([args]: [{ create: { source: string } }]) =>
        args.create.source === "SHOPIFY",
    ) as Array<[{ create: { watermark?: Date; lastError?: string } }]>;
    expect(shopifyUpserts).toHaveLength(1);
    expect(shopifyUpserts[0][0].create.watermark).toBeUndefined();
    expect(shopifyUpserts[0][0].create.lastError).toMatch(/page limits/);
  });

  it("runs incrementally from watermark minus overlap once a watermark exists", async () => {
    const watermark = new Date("2026-07-20T00:00:00Z");
    mockSourceStates({
      SQUARE: {
        watermark,
        historyStartDay: "2024-07-01",
        ledgerVersion: ANALYTICS_LEDGER_VERSION,
      },
      SHOPIFY: {
        watermark,
        historyStartDay: "2024-07-01",
        ledgerVersion: ANALYTICS_LEDGER_VERSION,
      },
    });

    await runAnalyticsIngestJob(makeContext());

    const squareFilter = collectSquareSalesLines.mock.calls[0][2];
    expect(squareFilter.field).toBe("updated_at");
    expect(squareFilter.startAt.getTime()).toBe(
      watermark.getTime() - ANALYTICS_OVERLAP_MS,
    );

    expect(collectShopifyAgreementRows.mock.calls[0][3]).toBe(
      `updated_at:>='${new Date(watermark.getTime() - ANALYTICS_OVERLAP_MS).toISOString()}'`,
    );
    expect(collectShopifyAgreementRows.mock.calls[0][4]).toBe("UPDATED_AT");
  });

  it("recrawls a version 1 ledger despite a fresh watermark", async () => {
    const watermark = new Date();
    mockSourceStates({
      SQUARE: {
        watermark,
        historyStartDay: "2024-07-01",
        ledgerVersion: 1,
      },
      SHOPIFY: {
        watermark,
        historyStartDay: "2024-07-01",
        ledgerVersion: 1,
      },
    });

    await runAnalyticsIngestJob(makeContext());

    expect(collectSquareSalesLines.mock.calls[0][2].field).toBe("closed_at");
    expect(collectShopifyAgreementRows.mock.calls[0][5]).not.toBeNull();
    const completed = db.analyticsSourceState.upsert.mock.calls.filter(
      ([args]: [{ update: { ledgerVersion?: number } }]) =>
        args.update.ledgerVersion === ANALYTICS_LEDGER_VERSION,
    );
    expect(completed).toHaveLength(2);
  });

  it("expands an existing 60-day Shopify history after approval", async () => {
    const watermark = new Date("2026-07-20T00:00:00Z");
    mockSourceStates({
      SHOPIFY: {
        watermark,
        backfilledAt: new Date("2026-07-20T00:00:00Z"),
        historyStartDay: dayDaysAgo(60),
      },
    });

    const before = Date.now();
    await runAnalyticsIngestJob(makeContext());

    const search = collectShopifyAgreementRows.mock.calls[0][3] as string;
    expect(search).toMatch(/^updated_at:>=/);
    expect(collectShopifyAgreementRows.mock.calls[0][4]).toBe("UPDATED_AT");
    const since = Date.parse(search.match(/'(.+)'/)![1]);
    expect(Math.round((before - since) / 86_400_000)).toBe(
      SHOPIFY_BACKFILL_DAYS,
    );
    expect(collectShopifyAgreementRows.mock.calls[0][5]).toEqual({
      start: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      end: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });

    const shopifyFinish = db.analyticsSourceState.upsert.mock.calls.find(
      ([args]: [{ create: { source: string; watermark?: Date } }]) =>
        args.create.source === "SHOPIFY" && Boolean(args.create.watermark),
    );
    expect(shopifyFinish?.[0].update.historyStartDay).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    expect(shopifyFinish?.[0].update).not.toHaveProperty("backfilledAt");
  });

  it("records the first successful backfill after an earlier failure", async () => {
    mockSourceStates({
      SHOPIFY: {
        watermark: null,
        backfilledAt: null,
        historyStartDay: null,
        lastError: "Shopify order read failed: 500",
      },
    });

    await runAnalyticsIngestJob(makeContext());

    const shopifyFinish = db.analyticsSourceState.upsert.mock.calls.find(
      ([args]: [{ create: { source: string; watermark?: Date } }]) =>
        args.create.source === "SHOPIFY" && Boolean(args.create.watermark),
    );
    expect(shopifyFinish?.[0].update.backfilledAt).toBeInstanceOf(Date);
  });

  it("skips Square silently when the connection lacks ORDERS_READ", async () => {
    vi.mocked(getSquareConnection).mockResolvedValueOnce({
      shop: SHOP,
      scopes: "ITEMS_READ ITEMS_WRITE",
      authFailedAt: null,
    } as never);

    await runAnalyticsIngestJob(makeContext());

    expect(collectSquareSalesLines).not.toHaveBeenCalled();
    expect(collectShopifyAgreementRows).toHaveBeenCalled();
  });

  it("skips Shopify silently when read_orders is not granted, and clears a stale PCD marker", async () => {
    vi.mocked(getShopifyGrantedScopes).mockResolvedValueOnce(["read_products"]);

    await runAnalyticsIngestJob(makeContext());

    expect(collectShopifyAgreementRows).not.toHaveBeenCalled();
    expect(collectSquareSalesLines).toHaveBeenCalled();
    // The marker says "Shopify is withholding order data pending approval",
    // which presumes we can ASK for it. Without the scope we cannot, so a
    // marker left here is a fossil that the Analytics page would read back as
    // "pending approval, nothing needs doing" the moment the merchant
    // re-grants the scope. This pass is the one that learned the scope is
    // gone, so it is the one that clears it — and ONLY a PCD marker, never a
    // real error.
    expect(db.analyticsSourceState.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        source: "SHOPIFY",
        lastError: { startsWith: SHOPIFY_PCD_PENDING_PREFIX },
      },
      data: { lastError: null },
    });
  });

  it("treats Shopify's protected-data denial as a state, not a failure", async () => {
    // The collector classifies off extensions.code === ACCESS_DENIED and
    // throws this typed error; prose never decides.
    collectShopifyAgreementRows.mockRejectedValueOnce(
      new ShopifyOrdersAccessDeniedError(
        "Shopify sales-agreement search failed: This app is not approved to access the Order object.",
      ),
    );

    // Resolves — the denial must not consume the job's retry budget.
    await runAnalyticsIngestJob(makeContext());

    const upserts = db.analyticsSourceState.upsert.mock.calls as Array<
      [{ create: { source: string; lastError?: string } }]
    >;
    const pending = upserts.find(
      ([args]) =>
        args.create.source === "SHOPIFY" &&
        args.create.lastError?.startsWith(SHOPIFY_PCD_PENDING_PREFIX),
    );
    expect(pending).toBeTruthy();
    // Square still completed and kept its watermark.
    expect(
      upserts.find(
        ([args]) =>
          args.create.source === "SQUARE" && "watermark" in args.create,
      ),
    ).toBeTruthy();
  });

  it("keeps the healthy source's progress and still throws when the other fails", async () => {
    collectSquareSalesLines.mockRejectedValueOnce(new Error("square down"));

    await expect(runAnalyticsIngestJob(makeContext())).rejects.toThrow(
      /SQUARE: square down/,
    );

    // Shopify still ran and persisted; Square recorded its error.
    expect(collectShopifyAgreementRows).toHaveBeenCalled();
    const upserts = db.analyticsSourceState.upsert.mock.calls as Array<
      [{ create: { source: string; lastError?: string; watermark?: Date } }]
    >;
    const squareError = upserts.find(
      ([args]) => args.create.source === "SQUARE",
    );
    expect(squareError?.[0].create.lastError).toMatch(/square down/);
    const shopifyOk = upserts.find(
      ([args]) => args.create.source === "SHOPIFY" && args.create.watermark,
    );
    expect(shopifyOk).toBeTruthy();
  });
});

describe("analyticsIngestDue (the shared page-load staleness gate)", () => {
  const NOW = Date.parse("2026-08-01T12:00:00Z");
  const state = (overrides: {
    lastSyncedAt?: Date | null;
    lastError?: string | null;
    updatedAt?: Date;
    ledgerVersion?: number;
  }) => ({
    lastSyncedAt: null,
    lastError: null,
    updatedAt: new Date(NOW),
    ledgerVersion: ANALYTICS_LEDGER_VERSION,
    ...overrides,
  });

  it("is due when a ready source has never ingested", () => {
    expect(
      analyticsIngestDue(
        [{ ready: true, state: undefined }],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(true);
  });

  it("is quiet while the last pass is fresh, due once it ages out", () => {
    const fresh = state({ lastSyncedAt: new Date(NOW - 60_000) });
    const stale = state({
      lastSyncedAt: new Date(NOW - INGEST_STALE_MS - 1),
    });
    expect(
      analyticsIngestDue([{ ready: true, state: fresh }], INGEST_STALE_MS, NOW),
    ).toBe(false);
    expect(
      analyticsIngestDue([{ ready: true, state: stale }], INGEST_STALE_MS, NOW),
    ).toBe(true);
  });

  it("is due when the ledger version needs a recrawl", () => {
    const freshOldLedger = state({
      lastSyncedAt: new Date(NOW - 60_000),
      ledgerVersion: 1,
    });
    expect(
      analyticsIngestDue(
        [{ ready: true, state: freshOldLedger }],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(true);
  });

  it("a shorter staleness window (a range that includes today) fires sooner", () => {
    const aged = state({ lastSyncedAt: new Date(NOW - 20 * 60 * 1000) });
    expect(
      analyticsIngestDue([{ ready: true, state: aged }], INGEST_STALE_MS, NOW),
    ).toBe(false);
    expect(
      analyticsIngestDue([{ ready: true, state: aged }], 15 * 60 * 1000, NOW),
    ).toBe(true);
  });

  it("never fires for a source that is not ready", () => {
    expect(
      analyticsIngestDue(
        [{ ready: false, state: undefined }],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(false);
  });

  it("a fresh approval-pending marker keeps its daily cadence, a stale one re-probes", () => {
    const pendingFresh = state({
      lastError: `${SHOPIFY_PCD_PENDING_PREFIX}ACCESS_DENIED`,
      lastSyncedAt: new Date(NOW - INGEST_STALE_MS - 1),
      updatedAt: new Date(NOW - 60_000),
    });
    const pendingStale = state({
      lastError: `${SHOPIFY_PCD_PENDING_PREFIX}ACCESS_DENIED`,
      lastSyncedAt: new Date(NOW - INGEST_STALE_MS - 1),
      updatedAt: new Date(NOW - SHOPIFY_PCD_REPROBE_MS - 1),
    });
    expect(
      analyticsIngestDue(
        [{ ready: true, state: pendingFresh }],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(false);
    expect(
      analyticsIngestDue(
        [{ ready: true, state: pendingStale }],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(true);
  });

  it("one due source is enough", () => {
    expect(
      analyticsIngestDue(
        [
          { ready: false, state: undefined },
          { ready: true, state: undefined },
        ],
        INGEST_STALE_MS,
        NOW,
      ),
    ).toBe(true);
  });
});
