import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// The live Square count read inside resolveSeedQuantities. Rejecting by default
// reproduces the "shop not connected" case, where the seed falls back to the
// cached per-location map; individual tests resolve it to assert on the LIVE
// value, which is the one actually written to Shopify.
const { fetchInventoryByLocationMock } = vi.hoisted(() => ({
  fetchInventoryByLocationMock: vi.fn(),
}));
vi.mock("../app/.server/square/inventory", () => ({
  fetchInventoryByLocation: fetchInventoryByLocationMock,
}));

import prisma from "../app/db.server";
import {
  buildImportVariantInput,
  importSquareItemToShopify,
  type ImportVariantSeed,
  type SquareVariationForImport,
} from "../app/.server/shopify/import-from-square";

const db = prisma as unknown as PrismaMock;

function variation(
  overrides: Partial<SquareVariationForImport> = {},
): SquareVariationForImport {
  return {
    squareVariationId: "VAR1",
    name: "Regular",
    sku: "TEA-001",
    priceCents: 1800,
    currency: "USD",
    inventory: null,
    // No measurement unit: the integer-safe default for these fixtures.
    measurementPrecision: null,
    ...overrides,
  };
}

const SEED: ImportVariantSeed = {
  shopifyLocationGid: "gid://shopify/Location/1",
  quantity: 5,
};

describe("buildImportVariantInput", () => {
  it("has no inventoryItem or inventoryQuantities keys when not seeding", () => {
    const input = buildImportVariantInput(variation(), "Regular", null);
    expect(Object.keys(input)).toEqual(["optionValues", "price", "sku"]);
    expect(input).toEqual({
      optionValues: [{ optionName: "Variation", name: "Regular" }],
      price: "18.00",
      sku: "TEA-001",
    });
  });

  it("tracks inventory and seeds the resolved quantity at the mapped location", () => {
    const input = buildImportVariantInput(variation(), "Regular", SEED);
    expect(input).toEqual({
      optionValues: [{ optionName: "Variation", name: "Regular" }],
      price: "18.00",
      sku: "TEA-001",
      inventoryItem: { tracked: true },
      inventoryQuantities: [
        { locationId: "gid://shopify/Location/1", name: "available", quantity: 5 },
      ],
    });
  });

  it("passes an explicit zero quantity through as zero", () => {
    const input = buildImportVariantInput(variation(), "Regular", {
      ...SEED,
      quantity: 0,
    });
    expect(input).toEqual(
      expect.objectContaining({
        inventoryQuantities: [
          { locationId: "gid://shopify/Location/1", name: "available", quantity: 0 },
        ],
      }),
    );
  });
});

// A weighted item: Square holds 7.6 lb under a unit that permits 3 decimals.
// Shopify's integer stock cannot represent either fact.
const CACHED_ITEM = {
  squareItemId: "sq-item-seed",
  name: "Loose Leaf Tea",
  description: null,
  imageUrl: null,
  variations: [
    {
      squareVariationId: "sq-var-seed",
      name: "Regular",
      sku: "TEA-SEED",
      priceCents: 1200,
      currency: null,
      inventory: { "SQ-LOC-1": 7.6 },
      measurementPrecision: 3,
    },
  ],
};

/** CACHED_ITEM's whole-unit sibling: an each-tracked item Shopify CAN hold, so
 *  seeding it is the supported happy path. */
function wholeItem(
  overrides: { quantity?: number; measurementPrecision?: number | null } = {},
) {
  return {
    ...CACHED_ITEM,
    variations: [
      {
        ...CACHED_ITEM.variations[0],
        inventory: { "SQ-LOC-1": overrides.quantity ?? 8 },
        measurementPrecision: overrides.measurementPrecision ?? 0,
      },
    ],
  };
}

/** importSquareItemToShopify signals a refusal with a 422 Response; this reads
 *  the body so a test can assert WHY it refused. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Response) {
      return { status: error.status, body: await error.text() };
    }
    throw error;
  }
  throw new Error("Expected the import to be refused, but it resolved");
}

const ACTIVE_SETTINGS = {
  autoRefreshEnabled: true,
  autoLinkEnabled: true,
  squareSyncLocationId: "SQ-LOC-1",
  shopifyLocationGid: "gid://shopify/Location/1",
  inventorySyncEnabled: true,
  // null = no operator hold. Every shop reads as this until an operator
  // suspends it during an incident (docs/deployment.md).
  inventorySyncSuspendedAt: null,
};

/** Same shape as tests/shopify-import-retry.test.ts's stand-in, extended to
 *  echo an inventoryItem id per variant so the import can thread it into the
 *  VariantLink it records. */
function makeAdmin(captured: Array<Record<string, unknown>>) {
  return {
    graphql: vi.fn(
      async (
        query: string,
        options?: { variables?: Record<string, unknown> },
      ) => {
        const respond = (data: unknown) =>
          new Response(JSON.stringify({ data }), {
            headers: { "Content-Type": "application/json" },
          });
        if (query.includes("QuadruEnsureCustomIdDefinition")) {
          return respond({
            metafieldDefinitionCreate: {
              createdDefinition: null,
              userErrors: [{ code: "TAKEN", message: "Key is in use" }],
            },
          });
        }
        if (query.includes("QuadruImportProductSet")) {
          captured.push(options?.variables ?? {});
          return respond({
            productSet: {
              product: {
                id: "gid://shopify/Product/501",
                legacyResourceId: "501",
                title: "Loose Leaf Tea",
                variants: {
                  nodes: [
                    {
                      id: "gid://shopify/ProductVariant/5001",
                      selectedOptions: [{ value: "Regular" }],
                      inventoryItem: { id: "gid://shopify/InventoryItem/9001" },
                    },
                  ],
                },
              },
              userErrors: [],
            },
          });
        }
        // The whole-store variant sweep behind the import preview.
        return respond({
          shop: { currencyCode: "USD" },
          productVariants: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        });
      },
    ),
  };
}

describe("importSquareItemToShopify with an active inventory sync mapping", () => {
  beforeEach(() => {
    fetchInventoryByLocationMock.mockReset();
    fetchInventoryByLocationMock.mockRejectedValue(new Error("not connected"));
  });

  it("seeds tracked inventory, records the InventoryItem id, and initializes the sync watermark", async () => {
    // A whole-unit variation holding 8: the supported case. The live-count
    // fetch fails (not connected), so the seed falls back to the cached map.
    db.squareItem.findUnique.mockResolvedValue(wholeItem({ quantity: 8 }));
    db.shopSettings.findUnique.mockResolvedValue(ACTIVE_SETTINGS);
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    await importSquareItemToShopify(
      admin,
      "import-seed-test.myshopify.com",
      "sq-item-seed",
      {},
    );

    expect(captured).toHaveLength(1);
    const input = captured[0].input as { variants: Array<Record<string, unknown>> };
    expect(input.variants).toEqual([
      {
        optionValues: [{ optionName: "Variation", name: "Regular" }],
        price: "12.00",
        sku: "TEA-SEED",
        inventoryItem: { tracked: true },
        inventoryQuantities: [
          {
            locationId: "gid://shopify/Location/1",
            name: "available",
            quantity: 8, // Square's whole count, passed through unrounded
          },
        ],
      },
    ]);

    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          shopifyProductId: "gid://shopify/Product/501",
          squareItemId: "sq-item-seed",
          variantLinks: {
            create: [
              {
                shop: "import-seed-test.myshopify.com",
                shopifyVariantId: "gid://shopify/ProductVariant/5001",
                squareVariationId: "sq-var-seed",
                inventoryItemId: "gid://shopify/InventoryItem/9001",
                // The seeded quantity doubles as the initial watermark: it
                // was just written to Shopify from Square's count, so it's
                // the first value both sides agree on.
                lastSyncedQty: 8,
                // A freshly created link is verified by construction (P1-4.1).
                lastVerifiedAt: expect.any(Date),
                lastSyncedAt: expect.any(Date),
              },
            ],
          },
        }),
      }),
    );
  });

  // -------------------------------------------------------------------
  // Fractional seeds are REFUSED, never rounded (to-do.md P1-5.2).
  //
  // Seeding is the one write no later fractional guard can undo: it rounds the
  // count into Shopify AND baselines VariantLink.lastSyncedQty at that rounded
  // value. Every other path stays inert on an unbaselined link, so if the
  // import baselines a weighted variation the corruption is already done.
  // Each test uses its own shop domain — catalog-compare's sweep cache is
  // per-shop and module-scoped.
  // -------------------------------------------------------------------

  it("refuses to seed a fractional Square count instead of rounding it into Shopify", async () => {
    // Square holds 7.6. The old behaviour wrote Math.round(7.6) = 8 to Shopify
    // and baselined the link at 8, silently losing 0.6 on the first write.
    db.squareItem.findUnique.mockResolvedValue(CACHED_ITEM);
    db.shopSettings.findUnique.mockResolvedValue(ACTIVE_SETTINGS);
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    const { status, body } = await refusal(
      importSquareItemToShopify(
        admin,
        "import-seed-fractional.myshopify.com",
        "sq-item-seed",
        {},
      ),
    );

    expect(status).toBe(422);
    expect(body).toContain("fractional units");
    // Nothing was created and nothing was baselined.
    expect(captured).toHaveLength(0);
    expect(db.productLink.create).not.toHaveBeenCalled();
  });

  it("refuses to seed a whole count whose unit still permits fractions", async () => {
    // Count 8 is integral today, but the unit allows two decimals — the
    // precision-only signal the reconcile preview already rejects on. Seeding
    // it would baseline a link that starts corrupting on its next 8.25.
    db.squareItem.findUnique.mockResolvedValue(
      wholeItem({ quantity: 8, measurementPrecision: 2 }),
    );
    db.shopSettings.findUnique.mockResolvedValue(ACTIVE_SETTINGS);
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    const { status } = await refusal(
      importSquareItemToShopify(
        admin,
        "import-seed-precision.myshopify.com",
        "sq-item-seed",
        {},
      ),
    );

    expect(status).toBe(422);
    expect(captured).toHaveLength(0);
    expect(db.productLink.create).not.toHaveBeenCalled();
  });

  it("refuses when the LIVE Square count is fractional though the cache says whole", async () => {
    // The preview judges the CACHED count, so a cache that has gone stale would
    // pass it. resolveSeedQuantities re-checks the live value it is actually
    // about to write, which is the authoritative gate.
    db.squareItem.findUnique.mockResolvedValue(
      wholeItem({ quantity: 8, measurementPrecision: 0 }),
    );
    db.shopSettings.findUnique.mockResolvedValue(ACTIVE_SETTINGS);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["sq-var-seed", new Map([["SQ-LOC-1", 7.5]])]]),
    );
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    const { status, body } = await refusal(
      importSquareItemToShopify(
        admin,
        "import-seed-live-fractional.myshopify.com",
        "sq-item-seed",
        {},
      ),
    );

    expect(status).toBe(422);
    expect(body).toContain("fractional units");
    expect(captured).toHaveLength(0);
    expect(db.productLink.create).not.toHaveBeenCalled();
  });

  it("builds a byte-identical variants shape when seeding is not active", async () => {
    // A distinct shop from the test above: catalog-compare's sweep cache is
    // per-shop and module-scoped, and the prior test's graft would otherwise
    // make this item's SKU look already-imported. The item is the WEIGHTED
    // one: with seeding off the import writes no inventory and baselines
    // nothing, so a fractional variation stays importable.
    db.squareItem.findUnique.mockResolvedValue(CACHED_ITEM);
    db.shopSettings.findUnique.mockResolvedValue({
      ...ACTIVE_SETTINGS,
      inventorySyncEnabled: false,
    });
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    await importSquareItemToShopify(
      admin,
      "import-seed-test-unseeded.myshopify.com",
      "sq-item-seed",
      {},
    );

    const input = captured[0].input as { variants: Array<Record<string, unknown>> };
    expect(input.variants).toEqual([
      {
        optionValues: [{ optionName: "Variation", name: "Regular" }],
        price: "12.00",
        sku: "TEA-SEED",
      },
    ]);
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantLinks: {
            create: [
              expect.objectContaining({
                lastSyncedQty: null,
              }),
            ],
          },
        }),
      }),
    );
  });
});

// -----------------------------------------------------------------------
// The OPERATOR suspension (ShopSettings.inventorySyncSuspendedAt) covers the
// IMPORT path too. See tests/inventory-write-gates.test.ts for the same column
// on the sync engine's paths.
//
// Import seeding is an inventory write and one of the more damaging ones: it
// reads LIVE Square counts and sends them to Shopify as inventoryQuantities,
// and the create is a productSet upsert keyed on the Square item id, so
// re-importing an already-imported item lands on the EXISTING product and
// overwrites its stock at the mapped location. Containment that stops the sync
// engine but leaves this open lets a merchant push a bad release's numbers into
// their own store by clicking Import.
//
// The refusal shape is a NULL seed, not an error: an untracked import is the
// ordinary no-mapping path, which the modal already renders. The merchant is
// not the one being contained.
// -----------------------------------------------------------------------

describe("importSquareItemToShopify while an operator has suspended the shop", () => {
  const SUSPENDED_AT = new Date("2026-07-24T12:00:00Z");

  beforeEach(() => {
    fetchInventoryByLocationMock.mockReset();
    fetchInventoryByLocationMock.mockRejectedValue(new Error("not connected"));
  });

  it("imports untracked and baselines no watermark, with the merchant toggle still ON", async () => {
    // The exact posture the runbook creates: the operator suspends the shop and
    // deliberately does NOT touch inventorySyncEnabled, because that column is
    // the merchant's record of which stores chose to sync. Every merchant-owned
    // gate here says "seed".
    db.squareItem.findUnique.mockResolvedValue(wholeItem({ quantity: 8 }));
    db.shopSettings.findUnique.mockResolvedValue({
      ...ACTIVE_SETTINGS,
      inventorySyncSuspendedAt: SUSPENDED_AT,
    });
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    await importSquareItemToShopify(
      admin,
      "import-seed-suspended.myshopify.com",
      "sq-item-seed",
      {},
    );

    // Byte-identical to the no-mapping shape: no inventoryItem key at all, so
    // nothing about this product's stock was asserted to Shopify.
    const input = captured[0].input as { variants: Array<Record<string, unknown>> };
    expect(input.variants).toEqual([
      {
        optionValues: [{ optionName: "Variation", name: "Regular" }],
        price: "12.00",
        sku: "TEA-SEED",
      },
    ]);
    // No live Square count was even read: the suspension is decided before the
    // fetch, so a contained shop makes no inventory round trip at all.
    expect(fetchInventoryByLocationMock).not.toHaveBeenCalled();
    // And no watermark: a baselined link is what makes later webhook traffic
    // start moving stock, so seeding one under containment would outlive it.
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantLinks: {
            create: [expect.objectContaining({ lastSyncedQty: null })],
          },
        }),
      }),
    );
  });

  it("respects a suspension thrown AFTER the preview resolved the seed", async () => {
    // The race the second read exists for. Eligibility is decided from a
    // settings read that happens before the whole-store variant sweep and
    // before the live Square count fetch, both network round trips. An operator
    // running the runbook lands inside that window, and a lever that only stops
    // writes which had not started resolving yet is not containment.
    //
    // The suspension is applied from inside the live-count fetch, which is
    // exactly the last thing that happens before the productSet mutation.
    let settingsRow: Record<string, unknown> = { ...ACTIVE_SETTINGS };
    db.squareItem.findUnique.mockResolvedValue(wholeItem({ quantity: 8 }));
    db.shopSettings.findUnique.mockImplementation(async () => settingsRow);
    fetchInventoryByLocationMock.mockImplementation(async () => {
      settingsRow = {
        ...ACTIVE_SETTINGS,
        inventorySyncSuspendedAt: SUSPENDED_AT,
      };
      return new Map([["sq-var-seed", new Map([["SQ-LOC-1", 8]])]]);
    });
    const captured: Array<Record<string, unknown>> = [];
    const admin = makeAdmin(captured);

    await importSquareItemToShopify(
      admin,
      "import-seed-suspended-midflight.myshopify.com",
      "sq-item-seed",
      {},
    );

    // The seed was resolved (the live fetch ran) and then dropped, so the
    // mutation carries no quantities.
    expect(fetchInventoryByLocationMock).toHaveBeenCalled();
    const input = captured[0].input as { variants: Array<Record<string, unknown>> };
    expect(input.variants).toEqual([
      {
        optionValues: [{ optionName: "Variation", name: "Regular" }],
        price: "12.00",
        sku: "TEA-SEED",
      },
    ]);
    expect(db.productLink.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          variantLinks: {
            create: [expect.objectContaining({ lastSyncedQty: null })],
          },
        }),
      }),
    );
  });
});
