import { describe, expect, it, vi } from "vitest";

import {
  auditExitCode,
  buildInventoryExposureReport,
  buildLinkEvidence,
  buildShopSummary,
  classifyPrecision,
  findSuspiciousIdempotencyEvents,
  isIdempotencyRelatedError,
  resolveAuthority,
  runInventoryExposureAudit,
  type AuditDataSource,
  type AuditLinkRow,
  type AuditShopRow,
  type GatheredLink,
  type GatheredShop,
  type GatheredSyncEvent,
} from "../app/.server/inventory-audit";

const API_VERSION = "2026-07";

// -----------------------------------------------------------------------
// Fixtures.
// -----------------------------------------------------------------------

function link(overrides: Partial<GatheredLink> = {}): GatheredLink {
  return {
    variantLinkId: "link-1",
    shopifyVariantId: "gid://shopify/ProductVariant/1",
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    sku: "SKU-1",
    lastSyncedQty: 5,
    lastSyncedAt: "2026-07-20T00:00:00.000Z",
    variationMetadataFound: true,
    measurementUnitId: null,
    unitName: null,
    shopify: { status: "ok", available: 5, tracked: true },
    square: { status: "ok", available: 5 },
    ...overrides,
  };
}

function shop(overrides: Partial<GatheredShop> = {}): GatheredShop {
  return {
    shop: "shop-a.myshopify.com",
    inventorySyncEnabled: true,
    authorityRaw: "SQUARE",
    shopifyLocationGid: "gid://shopify/Location/1",
    squareLocationId: "LOC1",
    squareLocationName: "Main",
    mappingComplete: true,
    links: [link()],
    syncEvents: [],
    readErrors: [],
    ...overrides,
  };
}

function event(overrides: Partial<GatheredSyncEvent> = {}): GatheredSyncEvent {
  return {
    id: "e1",
    direction: "SQUARE_TO_SHOPIFY",
    status: "SUCCESS",
    variantLinkId: "link-1",
    error: null,
    createdAt: "2026-07-20T00:00:00.000Z",
    ...overrides,
  };
}

// -----------------------------------------------------------------------
// classifyPrecision
// -----------------------------------------------------------------------

describe("classifyPrecision", () => {
  it("PERMITS_FRACTIONAL when a live count is non-integral (proof of fractions)", () => {
    expect(classifyPrecision(true, null, true)).toBe("PERMITS_FRACTIONAL");
    // even with a measurement unit present, a fractional count is proof
    expect(classifyPrecision(true, "unit-1", true)).toBe("PERMITS_FRACTIONAL");
  });

  it("INTEGER_SAFE only when the row was found AND has no measurement unit", () => {
    expect(classifyPrecision(true, null, false)).toBe("INTEGER_SAFE");
  });

  it("UNKNOWN when a measurement unit exists but the count is integral", () => {
    expect(classifyPrecision(true, "unit-1", false)).toBe("UNKNOWN");
  });

  it("UNKNOWN when the cached variation row is missing — never guesses integer-safe", () => {
    // Missing metadata must NOT collapse to INTEGER_SAFE.
    expect(classifyPrecision(false, null, false)).toBe("UNKNOWN");
    expect(classifyPrecision(false, null, null)).toBe("UNKNOWN");
  });
});

// -----------------------------------------------------------------------
// isIdempotencyRelatedError
// -----------------------------------------------------------------------

describe("isIdempotencyRelatedError", () => {
  it("matches both IDEMPOTENT and IDEMPOTENCY, case-insensitively", () => {
    expect(isIdempotencyRelatedError("IDEMPOTENCY_KEY_PARAMETER_MISMATCH")).toBe(true);
    expect(isIdempotencyRelatedError("some idempotent replay")).toBe(true);
    expect(isIdempotencyRelatedError("CHANGE_FROM_QUANTITY_STALE")).toBe(false);
    expect(isIdempotencyRelatedError(null)).toBe(false);
    expect(isIdempotencyRelatedError("")).toBe(false);
  });
});

// -----------------------------------------------------------------------
// findSuspiciousIdempotencyEvents
// -----------------------------------------------------------------------

describe("findSuspiciousIdempotencyEvents", () => {
  it("pairs an idempotency ERROR directly followed by a SUCCESS in the same direction+link", () => {
    const result = findSuspiciousIdempotencyEvents([
      event({ id: "err", status: "ERROR", error: "IDEMPOTENCY_KEY_REUSED", createdAt: "2026-07-20T00:00:00.000Z" }),
      event({ id: "ok", status: "SUCCESS", createdAt: "2026-07-20T00:01:00.000Z" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      errorEventId: "err",
      successEventId: "ok",
      variantLinkId: "link-1",
      direction: "SQUARE_TO_SHOPIFY",
    });
    // Never asserts the write landed.
    expect(result[0].note).toMatch(/UNVERIFIED/);
  });

  it("does NOT pair an ERROR in one direction with a SUCCESS in the opposite direction (regression)", () => {
    const result = findSuspiciousIdempotencyEvents([
      event({
        id: "err",
        status: "ERROR",
        direction: "SHOPIFY_TO_SQUARE",
        error: "IDEMPOTENCY conflict",
        createdAt: "2026-07-20T00:00:00.000Z",
      }),
      event({
        id: "ok",
        status: "SUCCESS",
        direction: "SQUARE_TO_SHOPIFY",
        createdAt: "2026-07-20T00:01:00.000Z",
      }),
    ]);
    expect(result).toEqual([]);
  });

  it("keeps the window open across a CONFLICT between the error and the success", () => {
    const result = findSuspiciousIdempotencyEvents([
      event({ id: "err", status: "ERROR", error: "idempotency", createdAt: "2026-07-20T00:00:00.000Z" }),
      event({ id: "conf", status: "CONFLICT", createdAt: "2026-07-20T00:00:30.000Z" }),
      event({ id: "ok", status: "SUCCESS", createdAt: "2026-07-20T00:01:00.000Z" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ errorEventId: "err", successEventId: "ok" });
  });

  it("ignores a non-idempotency error, and a SUCCESS that precedes the error", () => {
    expect(
      findSuspiciousIdempotencyEvents([
        event({ id: "err", status: "ERROR", error: "network timeout", createdAt: "2026-07-20T00:00:00.000Z" }),
        event({ id: "ok", status: "SUCCESS", createdAt: "2026-07-20T00:01:00.000Z" }),
      ]),
    ).toEqual([]);
    expect(
      findSuspiciousIdempotencyEvents([
        event({ id: "ok", status: "SUCCESS", createdAt: "2026-07-20T00:00:00.000Z" }),
        event({ id: "err", status: "ERROR", error: "idempotency", createdAt: "2026-07-20T00:01:00.000Z" }),
      ]),
    ).toEqual([]);
  });

  it("pairs the SUCCESS with the most recent idempotency error in scope", () => {
    const result = findSuspiciousIdempotencyEvents([
      event({ id: "err1", status: "ERROR", error: "idempotency", createdAt: "2026-07-20T00:00:00.000Z" }),
      event({ id: "err2", status: "ERROR", error: "idempotency again", createdAt: "2026-07-20T00:00:30.000Z" }),
      event({ id: "ok", status: "SUCCESS", createdAt: "2026-07-20T00:01:00.000Z" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].errorEventId).toBe("err2");
  });

  it("scopes link-less batch events by direction", () => {
    const result = findSuspiciousIdempotencyEvents([
      event({ id: "err", status: "ERROR", variantLinkId: null, direction: "RECONCILE", error: "idempotency", createdAt: "2026-07-20T00:00:00.000Z" }),
      event({ id: "okOther", status: "SUCCESS", variantLinkId: null, direction: "SHOPIFY_TO_SQUARE", createdAt: "2026-07-20T00:00:30.000Z" }),
      event({ id: "ok", status: "SUCCESS", variantLinkId: null, direction: "RECONCILE", createdAt: "2026-07-20T00:01:00.000Z" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ errorEventId: "err", successEventId: "ok", direction: "RECONCILE" });
  });
});

// -----------------------------------------------------------------------
// resolveAuthority (fail closed)
// -----------------------------------------------------------------------

describe("resolveAuthority", () => {
  it("resolves null (no ShopSettings row) to the SHOPIFY default with no error", () => {
    expect(resolveAuthority(null)).toEqual({
      authority: "SHOPIFY",
      error: null,
    });
  });

  it("passes SQUARE and SHOPIFY through", () => {
    expect(resolveAuthority("SQUARE")).toEqual({ authority: "SQUARE", error: null });
    expect(resolveAuthority("SHOPIFY")).toEqual({ authority: "SHOPIFY", error: null });
  });

  it("fails closed on an unexpected value — null authority + error, never coerced to SQUARE", () => {
    const resolved = resolveAuthority("EBAY");
    expect(resolved.authority).toBeNull();
    expect(resolved.error).toMatch(/unexpected inventoryAuthority/);
  });
});

// -----------------------------------------------------------------------
// buildLinkEvidence
// -----------------------------------------------------------------------

describe("buildLinkEvidence", () => {
  it("in-sync link: no mismatch, complete, integer-safe", () => {
    const evidence = buildLinkEvidence(link());
    expect(evidence.mismatch).toBe(false);
    expect(evidence.complete).toBe(true);
    expect(evidence.precisionStatus).toBe("INTEGER_SAFE");
    expect(evidence.shopifyVsWatermark).toBe(0);
    expect(evidence.squareVsWatermark).toBe(0);
  });

  it("computes all three deltas and flags a mismatch", () => {
    const evidence = buildLinkEvidence(
      link({ shopify: { status: "ok", available: 7, tracked: true }, square: { status: "ok", available: 5 } }),
    );
    expect(evidence.shopifyVsWatermark).toBe(2);
    expect(evidence.squareVsWatermark).toBe(0);
    expect(evidence.shopifyVsSquare).toBe(2);
    expect(evidence.mismatch).toBe(true);
  });

  it("flags a non-integral Square quantity WITHOUT rounding the delta", () => {
    const evidence = buildLinkEvidence(link({ square: { status: "ok", available: 2.5 } }));
    expect(evidence.squareQuantityNonIntegral).toBe(true);
    expect(evidence.precisionStatus).toBe("PERMITS_FRACTIONAL");
    expect(evidence.squareVsWatermark).toBe(-2.5); // 2.5 - 5, never rounded
    expect(evidence.mismatch).toBe(true);
  });

  it("fails closed on a missing Square read: no square delta, incomplete", () => {
    const evidence = buildLinkEvidence(
      link({ square: { status: "missing", available: null } }),
    );
    expect(evidence.squareAvailable).toBeNull();
    expect(evidence.squareVsWatermark).toBeNull();
    expect(evidence.shopifyVsSquare).toBeNull();
    expect(evidence.complete).toBe(false);
    expect(evidence.warnings).toContain("square-read:missing");
  });

  it("missing variation metadata → precision UNKNOWN + incomplete + warning (regression)", () => {
    const evidence = buildLinkEvidence(
      link({ variationMetadataFound: false, measurementUnitId: null }),
    );
    // Reads succeeded, but the cached row was absent — never integer-safe.
    expect(evidence.precisionStatus).toBe("UNKNOWN");
    expect(evidence.complete).toBe(false);
    expect(evidence.warnings).toContain("variation-metadata-missing");
  });

  it("null watermark: watermark comparisons null, cross-platform delta still computed", () => {
    const evidence = buildLinkEvidence(
      link({ lastSyncedQty: null, shopify: { status: "ok", available: 7, tracked: true }, square: { status: "ok", available: 5 } }),
    );
    expect(evidence.shopifyVsWatermark).toBeNull();
    expect(evidence.squareVsWatermark).toBeNull();
    expect(evidence.shopifyVsSquare).toBe(2);
    expect(evidence.warnings).toContain("no-watermark");
  });
});

// -----------------------------------------------------------------------
// buildShopSummary
// -----------------------------------------------------------------------

describe("buildShopSummary", () => {
  it("summarizes counts and marks a clean shop complete", () => {
    const summary = buildShopSummary(
      shop({
        links: [
          link({ variantLinkId: "b" }),
          link({ variantLinkId: "a", square: { status: "ok", available: 2.5 } }),
        ],
      }),
    );
    // Deterministic order by variantLinkId.
    expect(summary.links.map((l) => l.variantLinkId)).toEqual(["a", "b"]);
    expect(summary.counts.links).toBe(2);
    expect(summary.counts.nonIntegralSquare).toBe(1);
    expect(summary.counts.precisionPermitsFractional).toBe(1);
    expect(summary.authority).toBe("SQUARE");
    // One link is non-integral (a real mismatch), so the shop still completes
    // its reads but reports the exposure.
    expect(summary.complete).toBe(true);
  });

  it("fails closed on an unexpected authority: null authority, error, incomplete (regression)", () => {
    const summary = buildShopSummary(shop({ authorityRaw: "EBAY" }));
    expect(summary.authority).toBeNull();
    expect(summary.errors.some((e) => /unexpected inventoryAuthority/.test(e))).toBe(true);
    expect(summary.complete).toBe(false);
  });

  it("missing metadata makes the shop incomplete and counts it", () => {
    const summary = buildShopSummary(
      shop({ links: [link({ variationMetadataFound: false })] }),
    );
    expect(summary.counts.incompleteReads).toBe(1);
    expect(summary.counts.precisionUnknown).toBe(1);
    expect(summary.complete).toBe(false);
  });

  it("incomplete mapping: not complete, warned, and provider comparisons skipped", () => {
    const summary = buildShopSummary(
      shop({
        mappingComplete: false,
        links: [link({ shopify: { status: "skipped", available: null, tracked: null }, square: { status: "skipped", available: null } })],
      }),
    );
    expect(summary.complete).toBe(false);
    expect(summary.warnings.some((w) => /mapping-incomplete/.test(w))).toBe(true);
  });
});

// -----------------------------------------------------------------------
// buildInventoryExposureReport
// -----------------------------------------------------------------------

describe("buildInventoryExposureReport", () => {
  it("is deterministic and sorts shops", () => {
    const input = {
      generatedAt: "2026-07-22T00:00:00.000Z",
      apiVersion: API_VERSION,
      shops: [shop({ shop: "z.myshopify.com" }), shop({ shop: "a.myshopify.com" })],
    };
    const first = buildInventoryExposureReport(input);
    const second = buildInventoryExposureReport(input);
    expect(first).toEqual(second);
    expect(first.shops.map((s) => s.shop)).toEqual(["a.myshopify.com", "z.myshopify.com"]);
  });

  it("aggregates totals and stamps provenance without secrets", () => {
    const report = buildInventoryExposureReport({
      generatedAt: "2026-07-22T00:00:00.000Z",
      apiVersion: API_VERSION,
      shops: [
        shop({
          links: [
            link({ variantLinkId: "a", square: { status: "ok", available: 2.5 } }),
            link({ variantLinkId: "b", shopify: { status: "ok", available: 9, tracked: true } }),
          ],
        }),
      ],
    });
    expect(report.totals.links).toBe(2);
    expect(report.totals.nonIntegralSquareLinks).toBe(1);
    expect(report.totals.mismatchedLinks).toBe(2);
    expect(report.apiVersion).toBe(API_VERSION);
    expect(report.sources.shopify).toMatch(/query only/);
    // No secrets: the serialized report mentions no token/secret/key fields.
    const json = JSON.stringify(report).toLowerCase();
    expect(json).not.toMatch(/token|secret|password|encryption/);
  });

  it("is incomplete when a shop is incomplete", () => {
    const report = buildInventoryExposureReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [shop({ readErrors: ["shopify-inventory: boom"] })],
    });
    expect(report.complete).toBe(false);
  });

  it("is incomplete and carries a fatal error when gathering itself failed", () => {
    const report = buildInventoryExposureReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [],
      errors: ["list-shops: db down"],
    });
    expect(report.complete).toBe(false);
    expect(report.errors).toEqual(["list-shops: db down"]);
  });
});

describe("auditExitCode", () => {
  it("is 0 for a complete report and 1 (fail closed) for an incomplete one", () => {
    const complete = buildInventoryExposureReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [shop()],
    });
    expect(complete.complete).toBe(true);
    expect(auditExitCode(complete)).toBe(0);

    const incomplete = buildInventoryExposureReport({
      generatedAt: null,
      apiVersion: API_VERSION,
      shops: [],
      errors: ["list-shops: db down"],
    });
    expect(auditExitCode(incomplete)).toBe(1);
  });
});

// -----------------------------------------------------------------------
// runInventoryExposureAudit — orchestrator write-safety + fail-closed.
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

// The port exposes ONLY reads; these are the entire surface the orchestrator
// can touch. A write is structurally impossible — there is no write method.
function spySource(overrides: Partial<AuditDataSource> = {}): AuditDataSource {
  return {
    listSyncEnabledShops: vi.fn(async () => [shopRow()]),
    listSquareLocations: vi.fn(async () => [{ squareLocationId: "LOC1", name: "Main" }]),
    listLinks: vi.fn(async () => [linkRow()]),
    listSyncEvents: vi.fn(async () => []),
    readShopifyAvailable: vi.fn(async () =>
      new Map([["gid://shopify/InventoryItem/1", { available: 5, tracked: true }]]),
    ),
    readSquareAvailable: vi.fn(async () => new Map([["VAR1", 5]])),
    ...overrides,
  };
}

describe("runInventoryExposureAudit", () => {
  it("interacts with the world only through the injected read-only port", async () => {
    const source = spySource();
    const report = await runInventoryExposureAudit(source, {
      generatedAt: "2026-07-22T00:00:00.000Z",
      apiVersion: API_VERSION,
    });

    // Only reads were made — the port has no write method to call.
    expect(source.listSyncEnabledShops).toHaveBeenCalledTimes(1);
    expect(source.readShopifyAvailable).toHaveBeenCalledTimes(1);
    expect(source.readSquareAvailable).toHaveBeenCalledTimes(1);
    expect(Object.keys(source).every((name) => /^(list|read)/.test(name))).toBe(true);

    expect(report.complete).toBe(true);
    expect(report.shops[0].links[0]).toMatchObject({
      shopifyAvailable: 5,
      squareAvailable: 5,
      mismatch: false,
      complete: true,
    });
  });

  it("fails closed when a provider read throws — incomplete, error recorded, other side still read", async () => {
    const readSquareAvailable = vi.fn(async () => new Map([["VAR1", 5]]));
    const source = spySource({
      readShopifyAvailable: vi.fn(async () => {
        throw new Error("429 throttled");
      }),
      readSquareAvailable,
    });

    const report = await runInventoryExposureAudit(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(report.complete).toBe(false);
    const shopSummary = report.shops[0];
    expect(shopSummary.errors.some((e) => /shopify-inventory: 429 throttled/.test(e))).toBe(true);
    expect(shopSummary.links[0].shopifyReadStatus).toBe("error");
    // Square was still read; the failure of one side doesn't abort the run.
    expect(readSquareAvailable).toHaveBeenCalledTimes(1);
    expect(shopSummary.links[0].squareReadStatus).toBe("ok");
  });

  it("serializes a thrown Response read failure with its status and body, never [object Response]", async () => {
    // Same regression the link verifier hit: the Shopify react-router helpers
    // throw a bare `Response` (an unrefreshable offline session, a converted
    // HttpResponseError), and String(error) on one is the literal text
    // "[object Response]" — a report line an operator cannot act on.
    const source = spySource({
      readShopifyAvailable: vi.fn(async () => {
        throw new Response(
          JSON.stringify({ errors: [{ message: "Invalid access token" }] }),
          { status: 401, statusText: "Unauthorized" },
        );
      }),
    });

    const report = await runInventoryExposureAudit(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    const shopifyError = report.shops[0].errors.find((entry) =>
      entry.startsWith("shopify-inventory:"),
    );
    expect(shopifyError).toBeDefined();
    expect(shopifyError).not.toContain("[object Response]");
    expect(shopifyError).toContain("401");
    expect(shopifyError).toContain("Invalid access token");
    expect(report.complete).toBe(false);
  });

  it("fails closed at the top when the shop enumeration fails", async () => {
    const source = spySource({
      listSyncEnabledShops: vi.fn(async () => {
        throw new Error("db down");
      }),
    });

    const report = await runInventoryExposureAudit(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    expect(report.complete).toBe(false);
    expect(report.shops).toEqual([]);
    expect(report.errors.some((e) => /list-shops: db down/.test(e))).toBe(true);
  });

  it("skips provider comparison for an unmapped shop but still lists links + watermarks", async () => {
    const readShopifyAvailable = vi.fn(async () => new Map());
    const readSquareAvailable = vi.fn(async () => new Map());
    const source = spySource({
      listSyncEnabledShops: vi.fn(async () => [shopRow({ shopifyLocationGid: null })]),
      readShopifyAvailable,
      readSquareAvailable,
    });

    const report = await runInventoryExposureAudit(source, {
      generatedAt: null,
      apiVersion: API_VERSION,
    });

    // No live comparison was attempted.
    expect(readShopifyAvailable).not.toHaveBeenCalled();
    expect(readSquareAvailable).not.toHaveBeenCalled();
    const shopSummary = report.shops[0];
    expect(shopSummary.mappingComplete).toBe(false);
    expect(shopSummary.complete).toBe(false);
    // The link and its watermark are still reported (C0.2 items 1–2).
    expect(shopSummary.links[0]).toMatchObject({
      variantLinkId: "link-1",
      lastSyncedQty: 5,
      shopifyReadStatus: "skipped",
      squareReadStatus: "skipped",
    });
  });
});
