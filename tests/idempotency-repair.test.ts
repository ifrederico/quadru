// P1-1.6 — the read-only historical idempotency-outcome repair REPORT. Drives
// the pure builders and the orchestrator against fixtures + a fake read-only
// source (production has zero SyncEvent rows, so fixtures are the coverage). It
// asserts: SUCCESS-after-idempotency-ERROR windows are found and re-read;
// CONVERGED vs DIVERGENT vs UNVERIFIABLE verdicts; fail-closed completeness and
// exit codes; the focused "no suspect windows → zero provider IO" behavior; and
// structural write-safety (the port exposes only reads).
import { describe, expect, it, vi } from "vitest";

import type {
  AuditLinkRow,
  AuditShopRow,
  AuditSyncEventRow,
  HistoricalAuditDataSource,
  ShopifyAvailableRead,
} from "../app/.server/inventory-audit";
import {
  buildIdempotencyRepairReport,
  buildRepairFinding,
  buildRepairShopSummary,
  repairExitCode,
  runIdempotencyRepairReport,
  type GatheredRepairLink,
  type GatheredRepairShop,
} from "../app/.server/idempotency-repair";

const API_VERSION = "2026-07";
const IDEMPOTENT_ERROR = "IDEMPOTENCY_KEY_REUSED: replay of a prior attempt";

// -----------------------------------------------------------------------
// Fixtures.
// -----------------------------------------------------------------------

function repairLink(
  overrides: Partial<GatheredRepairLink> = {},
): GatheredRepairLink {
  return {
    variantLinkId: "link-1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    squareVariationId: "VAR1",
    lastSyncedQty: 5,
    shopify: { status: "ok", available: 5, tracked: true },
    square: { status: "ok", available: 5 },
    ...overrides,
  };
}

function gatheredShop(
  overrides: Partial<GatheredRepairShop> = {},
): GatheredRepairShop {
  return {
    shop: "shop-a.myshopify.com",
    authorityRaw: "SQUARE",
    mappingComplete: true,
    suspiciousEvents: [],
    links: {},
    readErrors: [],
    ...overrides,
  };
}

/** An ERROR then a SUCCESS in the same scope (link+direction) => one window. */
function idempotencyWindowEvents(
  variantLinkId: string | null,
): GatheredRepairShop["suspiciousEvents"] {
  return [
    {
      id: "err-1",
      direction: "SQUARE_TO_SHOPIFY",
      status: "ERROR",
      variantLinkId,
      error: IDEMPOTENT_ERROR,
      createdAt: "2026-07-20T00:00:00.000Z",
    },
    {
      id: "ok-1",
      direction: "SQUARE_TO_SHOPIFY",
      status: "SUCCESS",
      variantLinkId,
      error: null,
      createdAt: "2026-07-20T00:01:00.000Z",
    },
  ];
}

// -----------------------------------------------------------------------
// buildRepairFinding — the per-window verdict classifier (table-driven).
// -----------------------------------------------------------------------

const windowInput = {
  errorEventId: "err-1",
  successEventId: "ok-1",
  variantLinkId: "link-1" as string | null,
  direction: "SQUARE_TO_SHOPIFY",
  errorAt: "2026-07-20T00:00:00.000Z",
  successAt: "2026-07-20T00:01:00.000Z",
  errorMessage: IDEMPOTENT_ERROR,
};

describe("buildRepairFinding — determined verdicts", () => {
  it("both providers agree → CONVERGED, no repair indicated", () => {
    const finding = buildRepairFinding(windowInput, {
      mappingComplete: true,
      link: repairLink({
        shopify: { status: "ok", available: 7, tracked: true },
        square: { status: "ok", available: 7 },
      }),
    });
    expect(finding.verdict).toBe("CONVERGED");
    expect(finding.shopifyVsSquare).toBe(0);
    expect(finding.shopifyAvailable).toBe(7);
    expect(finding.squareAvailable).toBe(7);
  });

  it("providers disagree → DIVERGENT, a repair candidate; delta never rounded", () => {
    const finding = buildRepairFinding(windowInput, {
      mappingComplete: true,
      link: repairLink({
        shopify: { status: "ok", available: 5, tracked: true },
        square: { status: "ok", available: 2.5 },
      }),
    });
    expect(finding.verdict).toBe("DIVERGENT");
    expect(finding.shopifyVsSquare).toBe(2.5);
    expect(finding.note).toMatch(/reviewed sync path/);
  });
});

describe("buildRepairFinding — fail-closed UNVERIFIABLE cases", () => {
  it("link-less batch event (variantLinkId null) → UNVERIFIABLE", () => {
    const finding = buildRepairFinding(
      { ...windowInput, variantLinkId: null },
      { mappingComplete: true, link: undefined },
    );
    expect(finding.verdict).toBe("UNVERIFIABLE");
    expect(finding.note).toMatch(/link-less batch/);
  });

  it("affected link missing → UNVERIFIABLE", () => {
    const finding = buildRepairFinding(windowInput, {
      mappingComplete: true,
      link: undefined,
    });
    expect(finding.verdict).toBe("UNVERIFIABLE");
    expect(finding.note).toMatch(/no longer exists/);
  });

  it("mapping incomplete → UNVERIFIABLE (no comparison attempted)", () => {
    const finding = buildRepairFinding(windowInput, {
      mappingComplete: false,
      link: repairLink({
        shopify: { status: "skipped", available: null, tracked: null },
        square: { status: "skipped", available: null },
      }),
    });
    expect(finding.verdict).toBe("UNVERIFIABLE");
    expect(finding.note).toMatch(/mapping incomplete/);
  });

  it.each([
    [
      "shopify",
      { status: "error" as const, available: null, tracked: null },
      { status: "ok" as const, available: 5 },
    ],
    [
      "square",
      { status: "ok" as const, available: 5, tracked: true },
      { status: "missing" as const, available: null },
    ],
  ])(
    "an incomplete %s read → UNVERIFIABLE, landing undetermined",
    (_side, shopify, square) => {
      const finding = buildRepairFinding(windowInput, {
        mappingComplete: true,
        link: repairLink({ shopify, square }),
      });
      expect(finding.verdict).toBe("UNVERIFIABLE");
      expect(finding.note).toMatch(/incomplete read/);
    },
  );
});

// -----------------------------------------------------------------------
// buildRepairShopSummary — window discovery + completeness.
// -----------------------------------------------------------------------

describe("buildRepairShopSummary", () => {
  it("pairs a SUCCESS after an idempotency ERROR and re-reads its link", () => {
    const summary = buildRepairShopSummary(
      gatheredShop({
        suspiciousEvents: idempotencyWindowEvents("link-1"),
        links: {
          "link-1": repairLink({
            shopify: { status: "ok", available: 9, tracked: true },
            square: { status: "ok", available: 4 },
          }),
        },
      }),
    );
    expect(summary.counts.suspiciousWindows).toBe(1);
    expect(summary.counts.divergent).toBe(1);
    expect(summary.findings[0].verdict).toBe("DIVERGENT");
    // A DIVERGENT (but determined) window keeps the shop COMPLETE.
    expect(summary.complete).toBe(true);
  });

  it("a SUCCESS NOT preceded by an idempotency error is not a window", () => {
    const summary = buildRepairShopSummary(
      gatheredShop({
        suspiciousEvents: [
          {
            id: "ok-1",
            direction: "SQUARE_TO_SHOPIFY",
            status: "SUCCESS",
            variantLinkId: "link-1",
            error: null,
            createdAt: "2026-07-20T00:01:00.000Z",
          },
        ],
      }),
    );
    expect(summary.counts.suspiciousWindows).toBe(0);
    expect(summary.complete).toBe(true);
  });

  it("an UNVERIFIABLE window keeps the shop INCOMPLETE (fail closed)", () => {
    const summary = buildRepairShopSummary(
      gatheredShop({
        suspiciousEvents: idempotencyWindowEvents("link-1"),
        mappingComplete: false,
        links: {},
      }),
    );
    expect(summary.counts.unverifiable).toBe(1);
    expect(summary.complete).toBe(false);
  });

  it("an unresolvable authority is a hard error → incomplete", () => {
    const summary = buildRepairShopSummary(
      gatheredShop({ authorityRaw: "BANANAS" }),
    );
    expect(summary.authority).toBeNull();
    expect(summary.complete).toBe(false);
    expect(summary.errors.some((e) => /BANANAS/.test(e))).toBe(true);
  });

  it("a shop with no settings row resolves to the SHOPIFY default", () => {
    const summary = buildRepairShopSummary(
      gatheredShop({ authorityRaw: null }),
    );
    expect(summary.authority).toBe("SHOPIFY");
  });
});

// -----------------------------------------------------------------------
// buildIdempotencyRepairReport — totals, determinism, exit codes.
// -----------------------------------------------------------------------

describe("buildIdempotencyRepairReport", () => {
  it("is report-mode, aggregates totals, and sorts shops deterministically", () => {
    const report = buildIdempotencyRepairReport({
      generatedAt: "2026-07-22T00:00:00.000Z",
      apiVersion: API_VERSION,
      shops: [
        gatheredShop({
          shop: "z.myshopify.com",
          suspiciousEvents: idempotencyWindowEvents("link-1"),
          links: {
            "link-1": repairLink({
              shopify: { status: "ok", available: 1, tracked: true },
              square: { status: "ok", available: 9 },
            }),
          },
        }),
        gatheredShop({ shop: "a.myshopify.com" }),
      ],
    });
    expect(report.mode).toBe("report");
    expect(report.shops.map((s) => s.shop)).toEqual([
      "a.myshopify.com",
      "z.myshopify.com",
    ]);
    expect(report.totals.divergent).toBe(1);
    expect(report.totals.suspiciousWindows).toBe(1);
  });

  it("a fatal gathering error is surfaced and marks the report incomplete", () => {
    const report = buildIdempotencyRepairReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [],
      errors: ["list-shops: db down"],
    });
    expect(report.complete).toBe(false);
    expect(repairExitCode(report)).toBe(1);
  });
});

describe("repairExitCode — nonzero on incomplete, distinct on divergent", () => {
  const complete = (divergent: number, unverifiable: number) =>
    buildIdempotencyRepairReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [
        gatheredShop({
          suspiciousEvents: idempotencyWindowEvents(
            unverifiable > 0 ? null : "link-1",
          ),
          links:
            divergent > 0
              ? {
                  "link-1": repairLink({
                    shopify: { status: "ok", available: 1, tracked: true },
                    square: { status: "ok", available: 2 },
                  }),
                }
              : {
                  "link-1": repairLink(),
                },
        }),
      ],
    });

  it("clean (all converged) → 0", () => {
    expect(repairExitCode(complete(0, 0))).toBe(0);
  });
  it("complete but divergent → 2", () => {
    const report = complete(1, 0);
    expect(report.complete).toBe(true);
    expect(repairExitCode(report)).toBe(2);
  });
  it("unverifiable → incomplete → 1", () => {
    const report = complete(0, 1);
    expect(report.complete).toBe(false);
    expect(repairExitCode(report)).toBe(1);
  });
});

// -----------------------------------------------------------------------
// runIdempotencyRepairReport — orchestrator write-safety + focus + fail-closed.
// -----------------------------------------------------------------------

function shopRow(overrides: Partial<AuditShopRow> = {}): AuditShopRow {
  return {
    shop: "shop-a.myshopify.com",
    inventorySyncEnabled: true,
    inventoryAuthority: "SQUARE",
    shopifyLocationGid: "gid://shopify/Location/1",
    squareSyncLocationId: "LOC1",
    ...overrides,
  };
}

function linkRow(overrides: Partial<AuditLinkRow> = {}): AuditLinkRow {
  return {
    variantLinkId: "link-1",
    shopifyVariantId: "gid://shopify/ProductVariant/1",
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    sku: "SKU-1",
    lastSyncedQty: 5,
    lastSyncedAt: new Date("2026-07-20T00:00:00.000Z"),
    variationMetadataFound: true,
    measurementUnitId: null,
    unitName: null,
    ...overrides,
  };
}

function eventRow(
  overrides: Partial<AuditSyncEventRow> = {},
): AuditSyncEventRow {
  return {
    id: "e1",
    direction: "SQUARE_TO_SHOPIFY",
    status: "SUCCESS",
    variantLinkId: "link-1",
    error: null,
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    ...overrides,
  };
}

function windowEventRows(): AuditSyncEventRow[] {
  return [
    eventRow({
      id: "err-1",
      status: "ERROR",
      error: IDEMPOTENT_ERROR,
      createdAt: new Date("2026-07-20T00:00:00.000Z"),
    }),
    eventRow({
      id: "ok-1",
      status: "SUCCESS",
      createdAt: new Date("2026-07-20T00:01:00.000Z"),
    }),
  ];
}

/** The port exposes ONLY reads — the entire surface the orchestrator can touch.
 *  A write is structurally impossible. */
function spySource(
  overrides: Partial<HistoricalAuditDataSource> = {},
): HistoricalAuditDataSource {
  return {
    listSyncEnabledShops: vi.fn(async () => [shopRow()]),
    listShopsWithSyncHistory: vi.fn(async () => [shopRow()]),
    listSquareLocations: vi.fn(async () => [
      { squareLocationId: "LOC1", name: "Main" },
    ]),
    listLinks: vi.fn(async () => [linkRow()]),
    listSyncEvents: vi.fn(async () => windowEventRows()),
    readShopifyAvailable: vi.fn(
      async () =>
        new Map<string, ShopifyAvailableRead>([
          ["gid://shopify/InventoryItem/1", { available: 5, tracked: true }],
        ]),
    ),
    readSquareAvailable: vi.fn(async () => new Map([["VAR1", 2]])),
    ...overrides,
  };
}

describe("runIdempotencyRepairReport", () => {
  it("audits a disabled shop when retained SyncEvent history names it", async () => {
    const source = spySource({
      listSyncEnabledShops: vi.fn(async () => []),
      listShopsWithSyncHistory: vi.fn(async () => [
        shopRow({ inventorySyncEnabled: false }),
      ]),
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(source.listShopsWithSyncHistory).toHaveBeenCalledTimes(1);
    expect(source.listSyncEnabledShops).not.toHaveBeenCalled();
    expect(report.totals.shops).toBe(1);
    expect(report.totals.suspiciousWindows).toBe(1);
  });

  it("re-reads both providers for a suspect window and reports DIVERGENT", async () => {
    const source = spySource();
    const report = await runIdempotencyRepairReport(source, {
      generatedAt: "2026-07-22T00:00:00.000Z",
      apiVersion: API_VERSION,
    });

    // Only reads were made — the port has no write method to call.
    expect(Object.keys(source).every((name) => /^(list|read)/.test(name))).toBe(
      true,
    );
    expect(source.readShopifyAvailable).toHaveBeenCalledTimes(1);
    expect(source.readSquareAvailable).toHaveBeenCalledTimes(1);

    expect(report.complete).toBe(true);
    expect(report.totals.divergent).toBe(1);
    const finding = report.shops[0].findings[0];
    expect(finding.verdict).toBe("DIVERGENT");
    expect(finding.shopifyAvailable).toBe(5);
    expect(finding.squareAvailable).toBe(2);
    expect(finding.shopifyVsSquare).toBe(3);
  });

  it("makes ZERO provider IO when a shop has no suspect windows (focused)", async () => {
    const readShopifyAvailable = vi.fn(async () => new Map());
    const readSquareAvailable = vi.fn(async () => new Map());
    const listLinks = vi.fn(async () => [linkRow()]);
    const source = spySource({
      // A lone SUCCESS with no preceding idempotency error → no window.
      listSyncEvents: vi.fn(async () => [eventRow()]),
      listLinks,
      readShopifyAvailable,
      readSquareAvailable,
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(readShopifyAvailable).not.toHaveBeenCalled();
    expect(readSquareAvailable).not.toHaveBeenCalled();
    expect(listLinks).not.toHaveBeenCalled();
    expect(report.totals.suspiciousWindows).toBe(0);
    expect(report.complete).toBe(true);
  });

  it("fails closed when a provider read throws — incomplete, error recorded", async () => {
    const source = spySource({
      readShopifyAvailable: vi.fn(async () => {
        throw new Error("429 throttled");
      }),
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(report.complete).toBe(false);
    const shopSummary = report.shops[0];
    expect(
      shopSummary.errors.some((e) =>
        /shopify-inventory: 429 throttled/.test(e),
      ),
    ).toBe(true);
    expect(shopSummary.findings[0].verdict).toBe("UNVERIFIABLE");
  });

  it("names the HTTP status when a re-read throws a bare Response, not [object Response]", async () => {
    // The Shopify re-read goes through the admin client, which throws a BARE
    // Response for a dead offline token. String()ing one wrote
    // "[object Response]" into the UNVERIFIABLE row's readErrors, so the
    // operator could not tell WHY the window could not be verified.
    const source = spySource({
      readShopifyAvailable: vi.fn(async () => {
        throw new Response(undefined, {
          status: 401,
          statusText: "Unauthorized",
        });
      }),
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    const shopifyError = report.shops[0].errors.find((entry) =>
      entry.startsWith("shopify-inventory:"),
    );
    expect(shopifyError).toBeDefined();
    expect(shopifyError).not.toContain("[object Response]");
    expect(shopifyError).toBe("shopify-inventory: HTTP 401 Unauthorized");
    expect(report.shops[0].findings[0].verdict).toBe("UNVERIFIABLE");
    expect(report.complete).toBe(false);
  });

  it("fails closed at the top when the shop enumeration fails", async () => {
    const source = spySource({
      listShopsWithSyncHistory: vi.fn(async () => {
        throw new Error("db down");
      }),
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(report.complete).toBe(false);
    expect(report.shops).toEqual([]);
    expect(report.errors.some((e) => /list-shops: db down/.test(e))).toBe(true);
  });

  it("a link-less batch window re-reads nothing and is UNVERIFIABLE", async () => {
    const readShopifyAvailable = vi.fn(async () => new Map());
    const readSquareAvailable = vi.fn(async () => new Map());
    const source = spySource({
      listSyncEvents: vi.fn(async () => [
        eventRow({
          id: "err-1",
          status: "ERROR",
          variantLinkId: null,
          error: IDEMPOTENT_ERROR,
          createdAt: new Date("2026-07-20T00:00:00.000Z"),
        }),
        eventRow({
          id: "ok-1",
          status: "SUCCESS",
          variantLinkId: null,
          createdAt: new Date("2026-07-20T00:01:00.000Z"),
        }),
      ]),
      readShopifyAvailable,
      readSquareAvailable,
    });

    const report = await runIdempotencyRepairReport(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    // No affected link id to read by → zero provider IO, and fail closed.
    expect(readShopifyAvailable).not.toHaveBeenCalled();
    expect(readSquareAvailable).not.toHaveBeenCalled();
    expect(report.totals.unverifiable).toBe(1);
    expect(report.complete).toBe(false);
  });
});
