import { describe, expect, it, vi } from "vitest";

import {
  buildShopVerification,
  classifyProductLink,
  productBreakStatus,
  runLinkVerification,
  verificationExitCode,
  VERIFICATION_REASONS,
  type GatheredShopVerification,
  type LinkRepairApplier,
  type LinkVerificationSource,
  type VerificationProductLinkRow,
  type VerificationVariantLinkRow,
} from "../app/.server/link-verification";

const API_VERSION = "2026-07";
const NOW = new Date("2026-07-23T12:00:00.000Z");

// -----------------------------------------------------------------------
// Fixtures + an in-memory read-only source (no Prisma, no providers).
// -----------------------------------------------------------------------

function pl(
  overrides: Partial<VerificationProductLinkRow> = {},
): VerificationProductLinkRow {
  return {
    id: "pl-1",
    shopifyProductId: "gid://shopify/Product/1",
    squareItemId: "SQ-ITEM-1",
    source: "EXPORT",
    ...overrides,
  };
}

function vl(
  overrides: Partial<VerificationVariantLinkRow> = {},
): VerificationVariantLinkRow {
  return {
    id: "vl-1",
    productLinkId: "pl-1",
    shopifyVariantId: "gid://shopify/ProductVariant/1",
    squareVariationId: "SQ-VAR-1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    ...overrides,
  };
}

interface FakeData {
  shops?: string[];
  productLinks?: Record<string, VerificationProductLinkRow[]>;
  variantLinks?: Record<string, VerificationVariantLinkRow[]>;
  // A failed existence read is expressed by parking the THROWN value here. It
  // is deliberately not narrowed to Error: the Shopify react-router helpers
  // throw a bare `Response`, which is the case that used to serialize as
  // "[object Response]".
  shopifyExisting?: Record<string, string[] | Error | Response>;
  squareExisting?: Record<string, string[] | Error | Response>;
  listShopsError?: Error;
}

function fakeSource(data: FakeData): LinkVerificationSource {
  return {
    async listShopsWithActiveLinks() {
      if (data.listShopsError) throw data.listShopsError;
      return data.shops ?? Object.keys(data.productLinks ?? {});
    },
    async listActiveProductLinks(shop) {
      return data.productLinks?.[shop] ?? [];
    },
    async listActiveVariantLinks(shop) {
      return data.variantLinks?.[shop] ?? [];
    },
    async checkShopifyObjectsExist(shop) {
      const value = data.shopifyExisting?.[shop];
      if (value !== undefined && !Array.isArray(value)) throw value;
      return new Set(value ?? []);
    },
    async checkSquareObjectsExist(shop) {
      const value = data.squareExisting?.[shop];
      if (value !== undefined && !Array.isArray(value)) throw value;
      return new Set(value ?? []);
    },
  };
}

function gathered(
  overrides: Partial<GatheredShopVerification> = {},
): GatheredShopVerification {
  return {
    shop: "shop-a.myshopify.com",
    productLinks: [],
    variantLinks: [],
    shopifyExisting: new Set<string>(),
    squareExisting: new Set<string>(),
    readErrors: [],
    ...overrides,
  };
}

// -----------------------------------------------------------------------
// productBreakStatus — orientation-aware deletion mapping.
// -----------------------------------------------------------------------

describe("productBreakStatus", () => {
  it("maps a deleted Shopify product on an EXPORT link to SOURCE_DELETED", () => {
    // EXPORT: Shopify is the SOURCE, so a Shopify deletion is a SOURCE_DELETED.
    expect(productBreakStatus("EXPORT", false, true)).toEqual({
      status: "SOURCE_DELETED",
      stamp: "source",
    });
  });

  it("maps a deleted Shopify product on an IMPORT link to TARGET_DELETED", () => {
    // IMPORT: Square is the SOURCE and Shopify the created TARGET.
    expect(productBreakStatus("IMPORT", false, true)).toEqual({
      status: "TARGET_DELETED",
      stamp: "target",
    });
  });

  it("maps a deleted Square item on an IMPORT link to SOURCE_DELETED", () => {
    expect(productBreakStatus("IMPORT", true, false)).toEqual({
      status: "SOURCE_DELETED",
      stamp: "source",
    });
  });

  it("attributes a both-gone break to the SOURCE side (SOURCE_DELETED)", () => {
    expect(productBreakStatus("CONFIRMED", false, false)).toEqual({
      status: "SOURCE_DELETED",
      stamp: "source",
    });
  });
});

// -----------------------------------------------------------------------
// DELETION — a vanished product-grain object tombstones the link + variants.
// -----------------------------------------------------------------------

describe("deletion: a product-grain object disappeared", () => {
  it("tombstones an EXPORT link whose Shopify product was deleted", () => {
    const product = pl({ source: "EXPORT" });
    const variant = vl();
    const result = classifyProductLink(product, [variant], {
      // Shopify product + variant + inventory item all gone; Square survives.
      shopifyExisting: new Set<string>(),
      squareExisting: new Set(["SQ-ITEM-1", "SQ-VAR-1"]),
    });

    expect(result.evidence.verdict).toBe("SHOPIFY_PRODUCT_MISSING");
    expect(result.evidence.targetStatus).toBe("SOURCE_DELETED");
    // Product transition + one variant (PARENT_DELETED) transition, same status.
    expect(result.transitions).toEqual([
      {
        grain: "product",
        id: "pl-1",
        toStatus: "SOURCE_DELETED",
        statusReason: VERIFICATION_REASONS.shopifyProductMissing,
        stamp: "source",
      },
      {
        grain: "variant",
        id: "vl-1",
        toStatus: "SOURCE_DELETED",
        statusReason: VERIFICATION_REASONS.parentDeleted,
        stamp: "source",
      },
    ]);
    // A tombstoned link is never counted healthy.
    expect(result.verifiedProductLinkIds).toEqual([]);
    expect(result.verifiedVariantLinkIds).toEqual([]);
    expect(result.evidence.variants[0].verdict).toBe("PARENT_DELETED");
  });

  it("tombstones an IMPORT link whose Square item was deleted (SOURCE_DELETED)", () => {
    const product = pl({ source: "IMPORT" });
    const variant = vl();
    const result = classifyProductLink(product, [variant], {
      shopifyExisting: new Set([
        "gid://shopify/Product/1",
        "gid://shopify/ProductVariant/1",
        "gid://shopify/InventoryItem/1",
      ]),
      squareExisting: new Set<string>(), // Square item + variation gone
    });

    expect(result.evidence.verdict).toBe("SQUARE_ITEM_MISSING");
    expect(result.evidence.targetStatus).toBe("SOURCE_DELETED");
    expect(result.transitions.map((t) => t.toStatus)).toEqual([
      "SOURCE_DELETED",
      "SOURCE_DELETED",
    ]);
  });

  it("classifies a both-sides-gone link as BOTH_MISSING", () => {
    const result = classifyProductLink(pl({ source: "AUTO" }), [vl()], {
      shopifyExisting: new Set<string>(),
      squareExisting: new Set<string>(),
    });
    expect(result.evidence.verdict).toBe("BOTH_MISSING");
    expect(result.transitions[0].statusReason).toBe(
      VERIFICATION_REASONS.bothMissing,
    );
  });
});

// -----------------------------------------------------------------------
// RE-EXPORT — a fresh ACTIVE link to a re-created object verifies clean and
// the verifier leaves it alone (it only ever sees ACTIVE links).
// -----------------------------------------------------------------------

describe("re-export: a healthy link is left ACTIVE and marked verified", () => {
  it("returns OK, no transition, and advances lastVerifiedAt", () => {
    // The old link to SQ-ITEM-OLD was tombstoned by a prior sweep and is NOT in
    // the ACTIVE set; the re-export created SQ-ITEM-2, which both sides have.
    const product = pl({ id: "pl-2", squareItemId: "SQ-ITEM-2" });
    const variant = vl({
      id: "vl-2",
      productLinkId: "pl-2",
      squareVariationId: "SQ-VAR-2",
    });
    const result = classifyProductLink(product, [variant], {
      shopifyExisting: new Set([
        "gid://shopify/Product/1",
        "gid://shopify/ProductVariant/1",
        "gid://shopify/InventoryItem/1",
      ]),
      squareExisting: new Set(["SQ-ITEM-2", "SQ-VAR-2"]),
    });

    expect(result.evidence.verdict).toBe("OK");
    expect(result.transitions).toEqual([]);
    expect(result.verifiedProductLinkIds).toEqual(["pl-2"]);
    expect(result.verifiedVariantLinkIds).toEqual(["vl-2"]);
  });
});

// -----------------------------------------------------------------------
// RELINK — a variant-grain divergence while both parents survive is BROKEN
// (the state the merchant relink UI acts on); the parent stays ACTIVE.
// -----------------------------------------------------------------------

describe("relink: a variant grain broke while both parents survive", () => {
  it("marks only the variant BROKEN and leaves the product ACTIVE + unverified", () => {
    const product = pl();
    const healthy = vl({ id: "vl-a", squareVariationId: "SQ-VAR-A" });
    const broken = vl({
      id: "vl-b",
      squareVariationId: "SQ-VAR-B", // this variation was deleted in Square
      shopifyVariantId: "gid://shopify/ProductVariant/2",
      inventoryItemId: "gid://shopify/InventoryItem/2",
    });
    const result = classifyProductLink(product, [healthy, broken], {
      shopifyExisting: new Set([
        "gid://shopify/Product/1",
        "gid://shopify/ProductVariant/1",
        "gid://shopify/InventoryItem/1",
        "gid://shopify/ProductVariant/2",
        "gid://shopify/InventoryItem/2",
      ]),
      squareExisting: new Set(["SQ-ITEM-1", "SQ-VAR-A"]), // SQ-VAR-B gone
    });

    expect(result.evidence.verdict).toBe("VARIANT_BREAKS");
    expect(result.evidence.targetStatus).toBeNull();
    // Only the broken grain transitions, to BROKEN with no deletion stamp.
    expect(result.transitions).toEqual([
      {
        grain: "variant",
        id: "vl-b",
        toStatus: "BROKEN",
        statusReason: VERIFICATION_REASONS.squareVariationMissing,
        stamp: null,
      },
    ]);
    // The product is NOT verified (a grain didn't match), but the healthy
    // sibling grain is.
    expect(result.verifiedProductLinkIds).toEqual([]);
    expect(result.verifiedVariantLinkIds).toEqual(["vl-a"]);
  });

  it("uses MULTIPLE_MISSING when more than one counterpart is gone", () => {
    const result = classifyProductLink(pl(), [vl()], {
      shopifyExisting: new Set(["gid://shopify/Product/1"]), // variant + item gid gone
      squareExisting: new Set(["SQ-ITEM-1"]), // variation gone
    });
    expect(result.evidence.variants[0].verdict).toBe("MULTIPLE_MISSING");
    expect(result.transitions[0].statusReason).toBe(
      VERIFICATION_REASONS.variantMultipleMissing,
    );
  });

  it("flags a missing inventory item even when the variant survives", () => {
    const result = classifyProductLink(pl(), [vl()], {
      shopifyExisting: new Set([
        "gid://shopify/Product/1",
        "gid://shopify/ProductVariant/1",
        // inventory item gid absent
      ]),
      squareExisting: new Set(["SQ-ITEM-1", "SQ-VAR-1"]),
    });
    expect(result.evidence.variants[0].verdict).toBe("INVENTORY_ITEM_MISSING");
    expect(result.evidence.variants[0].inventoryItemExists).toBe(false);
  });
});

// -----------------------------------------------------------------------
// FAIL CLOSED — an incomplete existence read transitions nothing.
// -----------------------------------------------------------------------

describe("buildShopVerification — fail closed on an incomplete read", () => {
  it("skips every link and produces an empty plan when Shopify read failed", () => {
    const { summary, plan } = buildShopVerification(
      gathered({
        productLinks: [pl()],
        variantLinks: [vl()],
        shopifyExisting: null, // read failed
        squareExisting: new Set(["SQ-ITEM-1", "SQ-VAR-1"]),
        readErrors: ["shopify-existence: boom"],
      }),
    );

    expect(summary.complete).toBe(false);
    expect(summary.productLinks[0].verdict).toBe("SKIPPED");
    expect(summary.productLinks[0].variants[0].verdict).toBe("SKIPPED");
    expect(plan.transitions).toEqual([]);
    expect(plan.verifiedProductLinkIds).toEqual([]);
  });
});

// -----------------------------------------------------------------------
// Orchestrator — report mode never touches an applier; repair mode applies
// each complete shop's plan and records the outcome.
// -----------------------------------------------------------------------

describe("runLinkVerification", () => {
  it("report mode: no applier is constructed or called, and reads are deterministic", async () => {
    const source = fakeSource({
      shops: ["shop-a.myshopify.com"],
      productLinks: { "shop-a.myshopify.com": [pl()] },
      variantLinks: { "shop-a.myshopify.com": [vl()] },
      shopifyExisting: { "shop-a.myshopify.com": [] }, // product gone
      squareExisting: { "shop-a.myshopify.com": ["SQ-ITEM-1", "SQ-VAR-1"] },
    });

    const report = await runLinkVerification(source, {
      generatedAt: "2026-07-23T12:00:00.000Z",
      apiVersion: API_VERSION,
      now: NOW,
    });

    expect(report.mode).toBe("report");
    expect(report.complete).toBe(true);
    expect(report.totals.productLinksToTransition).toBe(1);
    // Nothing applied in report mode.
    expect(report.totals.productLinksTransitioned).toBe(0);
    expect(report.shops[0].applied).toBeUndefined();
    expect(verificationExitCode(report)).toBe(0);
  });

  it("repair mode: applies each complete shop's plan through the applier", async () => {
    const source = fakeSource({
      shops: ["shop-a.myshopify.com"],
      productLinks: { "shop-a.myshopify.com": [pl()] },
      variantLinks: { "shop-a.myshopify.com": [vl()] },
      shopifyExisting: { "shop-a.myshopify.com": [] },
      squareExisting: { "shop-a.myshopify.com": ["SQ-ITEM-1", "SQ-VAR-1"] },
    });

    const applyShopRepairs = vi.fn<LinkRepairApplier["applyShopRepairs"]>(
      async () => ({
        productLinksTransitioned: 1,
        variantLinksTransitioned: 1,
        productLinksVerified: 0,
        variantLinksVerified: 0,
      }),
    );
    const repair: LinkRepairApplier = { applyShopRepairs };

    const report = await runLinkVerification(source, {
      generatedAt: "2026-07-23T12:00:00.000Z",
      apiVersion: API_VERSION,
      now: NOW,
      repair,
    });

    expect(report.mode).toBe("repair");
    expect(applyShopRepairs).toHaveBeenCalledTimes(1);
    const [shopArg, planArg, nowArg] = applyShopRepairs.mock.calls[0];
    expect(shopArg).toBe("shop-a.myshopify.com");
    expect(planArg.transitions).toHaveLength(2);
    expect(nowArg).toBe(NOW);
    expect(report.totals.productLinksTransitioned).toBe(1);
    expect(report.shops[0].applied?.variantLinksTransitioned).toBe(1);
  });

  it("repair mode: never applies to an incomplete shop (fail closed)", async () => {
    const source = fakeSource({
      shops: ["shop-a.myshopify.com"],
      productLinks: { "shop-a.myshopify.com": [pl()] },
      variantLinks: { "shop-a.myshopify.com": [vl()] },
      // Square existence read fails → shop incomplete.
      shopifyExisting: { "shop-a.myshopify.com": [] },
      squareExisting: { "shop-a.myshopify.com": new Error("square down") },
    });
    const applyShopRepairs = vi.fn<LinkRepairApplier["applyShopRepairs"]>(
      async () => ({
        productLinksTransitioned: 0,
        variantLinksTransitioned: 0,
        productLinksVerified: 0,
        variantLinksVerified: 0,
      }),
    );

    const report = await runLinkVerification(source, {
      apiVersion: API_VERSION,
      now: NOW,
      repair: { applyShopRepairs },
    });

    expect(applyShopRepairs).not.toHaveBeenCalled();
    expect(report.complete).toBe(false);
    expect(verificationExitCode(report)).toBe(1);
    expect(report.shops[0].errors.join()).toContain("square down");
  });

  it("serializes a thrown Response existence failure with its status and body, never [object Response]", async () => {
    // Regression: a production run reported `"shopify-existence: [object
    // Response]"`, because @shopify/shopify-app-react-router throws a bare
    // `Response` when a shop's offline session cannot be refreshed and the
    // report built its line with String(error). The operator learned nothing;
    // the actual cause (an expired Shopify session) was in the status/body.
    const report = await runLinkVerification(
      fakeSource({
        shops: ["shop-a.myshopify.com"],
        productLinks: { "shop-a.myshopify.com": [pl()] },
        shopifyExisting: {
          "shop-a.myshopify.com": new Response(
            JSON.stringify({ errors: [{ message: "Invalid access token" }] }),
            { status: 401, statusText: "Unauthorized" },
          ),
        },
        squareExisting: { "shop-a.myshopify.com": ["SQ-ITEM-1"] },
      }),
      { apiVersion: API_VERSION, now: NOW },
    );

    const shopifyError = report.shops[0].errors.find((entry) =>
      entry.startsWith("shopify-existence:"),
    );
    expect(shopifyError).toBeDefined();
    expect(shopifyError).not.toContain("[object Response]");
    expect(shopifyError).toContain("401");
    expect(shopifyError).toContain("Invalid access token");
    // Still fail-closed: an unreadable existence set transitions nothing.
    expect(report.complete).toBe(false);
    expect(report.totals.productLinksToTransition).toBe(0);
  });

  it("fails closed at the top when the shop list can't be read", async () => {
    const report = await runLinkVerification(
      fakeSource({ listShopsError: new Error("db unreachable") }),
      { apiVersion: API_VERSION },
    );
    expect(report.complete).toBe(false);
    expect(report.errors[0]).toContain("db unreachable");
  });
});
