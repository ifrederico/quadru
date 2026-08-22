import type { LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// THE ONE WORKER-BUDGET WRITE WITH NO REPLAY BEHIND IT
// (to-do.md retired item: advisory-lock budgets).
//
// The Catalog loader's lazy ghost eviction is the fallback for a products/delete
// Shopify never delivered. It defaulted to the "worker" write path, which BLOCKS
// on sidekick:SHOPIFY:<shop> — the same key an index flip holds for up to
// SIDEKICK_FLIP_TIMEOUT_MS. Every other worker-path caller survives that because
// a WebhookInbox row replays it; this one is a merchant page load, so a decline
// or a P2028 here is simply lost. Hence "inline" (try the lock, decline in
// milliseconds), a log line naming the missing replay, and a try/catch so a
// failure cannot turn the whole Catalog into a 500.
const {
  authenticateMock,
  getComparisonContextWithAutomaticLinksMock,
  listBrokenProductLinksMock,
  evictProductsFromSweepMock,
  getVariantSweepMock,
  getShopifyProductsByIdsMock,
  getSquareConnectionMock,
  getShopSettingsMock,
  buildCatalogMetricsMock,
  deleteSidekickShopifyProductsMock,
} = vi.hoisted(() => ({
  authenticateMock: vi.fn(),
  getComparisonContextWithAutomaticLinksMock: vi.fn(),
  listBrokenProductLinksMock: vi.fn(async () => []),
  evictProductsFromSweepMock: vi.fn(),
  getVariantSweepMock: vi.fn(async () => ({ variants: [] })),
  getShopifyProductsByIdsMock: vi.fn(),
  getSquareConnectionMock: vi.fn(async () => null),
  getShopSettingsMock: vi.fn(async () => ({ autoLinkEnabled: false })),
  buildCatalogMetricsMock: vi.fn(async () => []),
  deleteSidekickShopifyProductsMock: vi.fn(async () => true),
}));

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateMock },
}));
vi.mock("../app/.server/catalog-links", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-links")>();
  return {
    ...actual,
    getComparisonContextWithAutomaticLinks:
      getComparisonContextWithAutomaticLinksMock,
    listBrokenProductLinks: listBrokenProductLinksMock,
  };
});
vi.mock("../app/.server/catalog-compare", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-compare")>();
  return {
    ...actual,
    evictProductsFromSweep: evictProductsFromSweepMock,
    getVariantSweep: getVariantSweepMock,
  };
});
vi.mock("../app/.server/shopify-products", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/shopify-products")>();
  return { ...actual, getShopifyProductsByIds: getShopifyProductsByIdsMock };
});
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, getSquareConnection: getSquareConnectionMock };
});
vi.mock("../app/.server/shop-settings", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/shop-settings")>();
  return { ...actual, getShopSettings: getShopSettingsMock };
});
vi.mock("../app/.server/catalog-overview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-overview")>();
  return { ...actual, buildCatalogMetrics: buildCatalogMetricsMock };
});
vi.mock("../app/.server/sidekick-read-model", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/sidekick-read-model")>();
  return {
    ...actual,
    deleteSidekickShopifyProducts: deleteSidekickShopifyProductsMock,
  };
});

// Imported by the route module for its components; irrelevant to the loader.
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({}) }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

import { loader as catalogLoader } from "../app/routes/app.catalog";

const SHOP = "shop-a.myshopify.com";
const MISSING_ID = "gid://shopify/Product/404";

/** The narrowest ComparisonContext the Shopify view actually reads: one summary
 *  whose product the display fetch will fail to return, which is exactly the
 *  "deleted since the sweep" shape the eviction path exists for. */
function contextWithOneGhost() {
  return {
    context: {
      summaries: new Map([
        [
          MISSING_ID,
          {
            id: MISSING_ID,
            title: "Ghost",
            skus: ["GHOST-001"],
            status: "ACTIVE",
            totalInventory: 0,
            priceMinCents: 0,
            createdAtMs: 0,
          },
        ],
      ]),
      comparisons: new Map([[MISSING_ID, { kind: "only_shopify" }]]),
      onlySquare: [],
      squareRuleCovered: new Set<string>(),
      stats: {
        matched: 0,
        differences: 0,
        suggested: 0,
        onlyShopify: 1,
        onlySquare: 0,
      },
      shopCurrency: "USD",
      sweepSnapshotAt: new Date("2026-07-24T00:00:00.000Z"),
      sweepSyncing: false,
      sweepRebuildDeferredByFailure: false,
    },
    linkedCount: 0,
  };
}

function loaderArgs(): LoaderFunctionArgs {
  return {
    request: new Request("https://example.test/app/catalog"),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  authenticateMock.mockResolvedValue({
    admin: { graphql: vi.fn() },
    session: { shop: SHOP },
  });
  getComparisonContextWithAutomaticLinksMock.mockImplementation(async () =>
    contextWithOneGhost(),
  );
  // The display fetch returns nothing for the ghost, which is what makes
  // loadShopifyView report it in missingProductIds.
  getShopifyProductsByIdsMock.mockResolvedValue([]);
  getVariantSweepMock.mockResolvedValue({ variants: [] });
  listBrokenProductLinksMock.mockResolvedValue([]);
  deleteSidekickShopifyProductsMock.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the Catalog loader's missing-product eviction", () => {
  it("evicts on the INLINE write path, so a page load never queues behind an index flip", async () => {
    await catalogLoader(loaderArgs());

    expect(evictProductsFromSweepMock).toHaveBeenCalledWith(SHOP, [MISSING_ID]);
    expect(deleteSidekickShopifyProductsMock).toHaveBeenCalledWith(
      SHOP,
      [MISSING_ID],
      expect.any(Date),
      "inline",
    );
  });

  /** The one sidekick-write envelope this loader emits, parsed back out of the
   *  console lines. */
  function envelopeFrom(logged: string[]): Record<string, unknown> | undefined {
    return logged
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(
        (parsed) => parsed?.event === "inline-write-declined-without-replay",
      ) ?? undefined;
  }

  it("logs the declined write as one with NO replay, and still renders the page", async () => {
    // The distinction the log line carries is the whole point. The webhook path
    // logs "inline-write-deferred-to-inbox-replay" because a durable row will
    // apply the same delivery later; nothing will apply this one, so the event
    // name and the detail have to say so or the divergence gets misdiagnosed as
    // a missed webhook.
    deleteSidekickShopifyProductsMock.mockResolvedValue(false);
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logged.push(String(line));
    });

    const result = await catalogLoader(loaderArgs());

    const envelope = envelopeFrom(logged);
    expect(envelope).toMatchObject({
      type: "sidekick-write",
      shop: SHOP,
      write: "catalog-missing-product-eviction",
      products: 1,
      // A DECLINE is the only failure that may claim the flip: the try-lock
      // reported false, so something really is holding sidekick:SHOPIFY:<shop>.
      cause: "writer-lock-held",
    });
    expect(String(envelope?.detail)).toMatch(/holds the writer lock/);
    expect(String(envelope?.detail)).toMatch(/next full sweep/);
    expect(result).toHaveProperty("rows");
  });

  it("does not 500 the page when the eviction throws, and does not blame the flip for it", async () => {
    // Ghost rows for one render beat an error page: the sweep repairs them
    // authoritatively, and the merchant can still use every other row.
    //
    // AND THE ENVELOPE MUST NOT MISATTRIBUTE THE CAUSE. This path is "inline",
    // so it never waits for the writer lock; a P2028, a pool timeout or a
    // dropped connection reaches here as a THROW, and the envelope used to
    // report it in the same words as a try-lock decline ("index flip holds the
    // writer lock"). That sends the next reader to the rebuild's flipMs
    // telemetry for a failure that had nothing to do with contention.
    deleteSidekickShopifyProductsMock.mockRejectedValue(
      new Error("Transaction already closed"),
    );
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logged.push(String(line));
    });

    const result = await catalogLoader(loaderArgs());

    expect(result).toHaveProperty("rows");
    expect(console.error).toHaveBeenCalled();
    const envelope = envelopeFrom(logged);
    expect(envelope).toMatchObject({
      type: "sidekick-write",
      shop: SHOP,
      write: "catalog-missing-product-eviction",
      products: 1,
      cause: "write-failed",
      error: "Transaction already closed",
    });
    expect(String(envelope?.detail)).not.toMatch(/holds the writer lock/);
    // The divergence itself is still reported: only the attribution changed.
    expect(String(envelope?.detail)).toMatch(/next full sweep/);
  });
});
