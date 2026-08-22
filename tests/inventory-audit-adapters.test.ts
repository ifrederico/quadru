import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// See tests/inventory-sync-push.test.ts for why these are vi.hoisted.
const { adminGraphqlMock, squareFetchMock } = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  squareFetchMock: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));
// Keep the real Square client and spy only squareFetch, so the adapter's Square
// read runs through the real fetchInventoryByLocation while we assert it only
// ever hits the read endpoint.
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});

import prisma from "../app/db.server";
import { createReadOnlyAuditSource } from "../app/.server/inventory-audit-adapters";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const SQUARE_WRITE_ENDPOINT = "/v2/inventory/changes/batch-create";
const SQUARE_READ_ENDPOINT = "/v2/inventory/counts/batch-retrieve";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Every Prisma write method the audit must never call.
const PRISMA_WRITE_METHODS = [
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
];

function assertNoProviderOrDbWrites() {
  for (const model of Object.values(db as unknown as Record<string, unknown>)) {
    if (!model || typeof model !== "object") continue;
    for (const method of PRISMA_WRITE_METHODS) {
      const fn = (model as Record<string, unknown>)[method];
      if (fn && typeof fn === "function" && "mock" in fn) {
        expect(fn).not.toHaveBeenCalled();
      }
    }
  }
  // Raw write + transaction paths.
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(db.$transaction).not.toHaveBeenCalled();
  // Square: never the write endpoint.
  for (const [, path] of squareFetchMock.mock.calls) {
    expect(path).not.toBe(SQUARE_WRITE_ENDPOINT);
  }
  // Shopify: never a mutation document.
  for (const [document] of adminGraphqlMock.mock.calls) {
    expect(String(document)).not.toMatch(/\bmutation\b/);
  }
}

beforeEach(() => {
  adminGraphqlMock.mockResolvedValue(jsonResponse({ data: { nodes: [] } }));
  squareFetchMock.mockResolvedValue({ counts: [] });
});

describe("createReadOnlyAuditSource — DB reads", () => {
  it("lists only sync-enabled shops via a read query", async () => {
    db.shopSettings.findMany.mockResolvedValue([
      {
        shop: SHOP,
        inventorySyncEnabled: true,
        inventoryAuthority: "SQUARE",
        shopifyLocationGid: SHOPIFY_LOCATION_GID,
        squareSyncLocationId: SQUARE_LOCATION_ID,
      },
    ]);

    const source = createReadOnlyAuditSource();
    const shops = await source.listSyncEnabledShops();

    expect(db.shopSettings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { inventorySyncEnabled: true } }),
    );
    expect(shops).toEqual([
      {
        shop: SHOP,
        inventorySyncEnabled: true,
        inventoryAuthority: "SQUARE",
        shopifyLocationGid: SHOPIFY_LOCATION_GID,
        squareSyncLocationId: SQUARE_LOCATION_ID,
      },
    ]);
    assertNoProviderOrDbWrites();
  });

  it("enumerates historical repair shops from SyncEvent even when sync is disabled or settings are gone", async () => {
    const orphanShop = "removed-settings.myshopify.com";
    db.syncEvent.findMany.mockResolvedValue([
      { shop: SHOP },
      { shop: orphanShop },
    ]);
    db.shopSettings.findMany.mockResolvedValue([
      {
        shop: SHOP,
        inventorySyncEnabled: false,
        inventoryAuthority: "SHOPIFY",
        shopifyLocationGid: SHOPIFY_LOCATION_GID,
        squareSyncLocationId: SQUARE_LOCATION_ID,
      },
    ]);

    const source = createReadOnlyAuditSource();
    const shops = await source.listShopsWithSyncHistory();

    expect(db.syncEvent.findMany).toHaveBeenCalledWith({
      distinct: ["shop"],
      select: { shop: true },
      orderBy: { shop: "asc" },
    });
    expect(db.shopSettings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: { in: [SHOP, orphanShop] } },
      }),
    );
    expect(shops).toEqual([
      {
        shop: SHOP,
        inventorySyncEnabled: false,
        inventoryAuthority: "SHOPIFY",
        shopifyLocationGid: SHOPIFY_LOCATION_GID,
        squareSyncLocationId: SQUARE_LOCATION_ID,
      },
      {
        shop: orphanShop,
        inventorySyncEnabled: false,
        inventoryAuthority: null,
        shopifyLocationGid: null,
        squareSyncLocationId: null,
      },
    ]);
    assertNoProviderOrDbWrites();
  });

  it("joins variation metadata and marks variationMetadataFound=true when the row exists", async () => {
    db.variantLink.findMany.mockResolvedValue([
      {
        id: "link-1",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "VAR1",
        inventoryItemId: "gid://shopify/InventoryItem/1",
        lastSyncedQty: 5,
        lastSyncedAt: new Date("2026-07-20T00:00:00.000Z"),
      },
    ]);
    db.squareVariation.findMany.mockResolvedValue([
      {
        squareVariationId: "VAR1",
        sku: "SKU-1",
        measurementUnitId: null,
        unitName: null,
      },
    ]);

    const source = createReadOnlyAuditSource();
    const links = await source.listLinks(SHOP);

    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      variantLinkId: "link-1",
      squareVariationId: "VAR1",
      sku: "SKU-1",
      variationMetadataFound: true,
      measurementUnitId: null,
    });
    assertNoProviderOrDbWrites();
  });

  it("marks variationMetadataFound=false when the cached SquareVariation row is absent (regression)", async () => {
    db.variantLink.findMany.mockResolvedValue([
      {
        id: "link-1",
        shopifyVariantId: "gid://shopify/ProductVariant/1",
        squareVariationId: "VAR1",
        inventoryItemId: "gid://shopify/InventoryItem/1",
        lastSyncedQty: 5,
        lastSyncedAt: null,
      },
    ]);
    db.squareVariation.findMany.mockResolvedValue([]); // no cached row

    const source = createReadOnlyAuditSource();
    const links = await source.listLinks(SHOP);

    expect(links[0].variationMetadataFound).toBe(false);
    expect(links[0].measurementUnitId).toBeNull();
    assertNoProviderOrDbWrites();
  });
});

describe("createReadOnlyAuditSource — Shopify read", () => {
  it("reads available + tracked with a QUERY (never a mutation)", async () => {
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({
        data: {
          nodes: [
            {
              id: "gid://shopify/InventoryItem/1",
              tracked: true,
              inventoryLevel: {
                quantities: [{ name: "available", quantity: 7 }],
              },
            },
            {
              id: "gid://shopify/InventoryItem/2",
              tracked: false,
              inventoryLevel: null,
            },
          ],
        },
      }),
    );

    const source = createReadOnlyAuditSource();
    const result = await source.readShopifyAvailable(
      SHOP,
      ["gid://shopify/InventoryItem/1", "gid://shopify/InventoryItem/2"],
      SHOPIFY_LOCATION_GID,
    );

    expect(result.get("gid://shopify/InventoryItem/1")).toEqual({
      available: 7,
      tracked: true,
    });
    expect(result.get("gid://shopify/InventoryItem/2")).toEqual({
      available: null,
      tracked: false,
    });
    const [document] = adminGraphqlMock.mock.calls[0];
    expect(String(document)).toMatch(/\bquery\b/);
    assertNoProviderOrDbWrites();
  });

  it("fails closed on a non-200 Shopify response", async () => {
    // A 500 is AMBIGUOUS, and a read can never double-apply, so the shared
    // policy resends it (P2-9.3). The fail-closed ending is what must hold: once
    // the attempt budget is spent the read still throws, so the audit reports an
    // incomplete result rather than a silently empty one.
    adminGraphqlMock.mockImplementation(async () => jsonResponse({}, 500));
    const source = createReadOnlyAuditSource({
      throttle: { sleep: async () => {} },
    });
    await expect(
      source.readShopifyAvailable(
        SHOP,
        ["gid://shopify/InventoryItem/1"],
        SHOPIFY_LOCATION_GID,
      ),
    ).rejects.toThrow(/Shopify inventory read failed/);
    expect(adminGraphqlMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("reschedules a top-level THROTTLED over an HTTP 200 and resends", async () => {
    // Shopify reports rate limiting as a top-level THROTTLED error inside an
    // HTTP 200 body. Before P2-9.3 routed this read through the shared policy it
    // read as an ordinary GraphQL error and failed the whole audit.
    adminGraphqlMock
      .mockResolvedValueOnce(
        jsonResponse({
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
          extensions: {
            cost: {
              requestedQueryCost: 200,
              throttleStatus: {
                maximumAvailable: 2000,
                currentlyAvailable: 0,
                restoreRate: 100,
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            nodes: [
              {
                id: "gid://shopify/InventoryItem/1",
                tracked: true,
                inventoryLevel: {
                  quantities: [{ name: "available", quantity: 4 }],
                },
              },
            ],
          },
        }),
      );
    const waits: number[] = [];
    const source = createReadOnlyAuditSource({
      throttle: {
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    });

    const result = await source.readShopifyAvailable(
      SHOP,
      ["gid://shopify/InventoryItem/1"],
      SHOPIFY_LOCATION_GID,
    );

    expect(result.get("gid://shopify/InventoryItem/1")).toEqual({
      available: 4,
      tracked: true,
    });
    expect(adminGraphqlMock).toHaveBeenCalledTimes(2);
    // Cost-based reschedule: 200 units short at 100/s restore is a 2s wait.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    assertNoProviderOrDbWrites();
  });

  it("fails closed on a top-level GraphQL error", async () => {
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({ errors: [{ message: "Throttled" }] }),
    );
    const source = createReadOnlyAuditSource();
    await expect(
      source.readShopifyAvailable(
        SHOP,
        ["gid://shopify/InventoryItem/1"],
        SHOPIFY_LOCATION_GID,
      ),
    ).rejects.toThrow(/Throttled/);
  });
});

describe("createReadOnlyAuditSource — Square read", () => {
  it("reads IN_STOCK at the mapped location via the retrieve endpoint, preserving fractional", async () => {
    squareFetchMock.mockResolvedValue({
      counts: [
        {
          catalog_object_id: "VAR1",
          location_id: SQUARE_LOCATION_ID,
          state: "IN_STOCK",
          quantity: "2.5",
        },
        {
          catalog_object_id: "VAR1",
          location_id: "OTHER_LOC",
          state: "IN_STOCK",
          quantity: "9",
        },
        {
          catalog_object_id: "VAR2",
          location_id: SQUARE_LOCATION_ID,
          state: "IN_STOCK",
          quantity: "3",
        },
      ],
    });

    const source = createReadOnlyAuditSource();
    const result = await source.readSquareAvailable(
      SHOP,
      ["VAR1", "VAR2"],
      SQUARE_LOCATION_ID,
    );

    // Only the mapped location's value, fractional preserved.
    expect(result.get("VAR1")).toBe(2.5);
    expect(result.get("VAR2")).toBe(3);
    // The read hit the retrieve endpoint, never the write endpoint.
    const paths = squareFetchMock.mock.calls.map(([, path]) => path);
    expect(paths).toContain(SQUARE_READ_ENDPOINT);
    expect(paths).not.toContain(SQUARE_WRITE_ENDPOINT);
    assertNoProviderOrDbWrites();
  });

  it("returns an empty map for no variation ids without calling Square", async () => {
    const source = createReadOnlyAuditSource();
    const result = await source.readSquareAvailable(
      SHOP,
      [],
      SQUARE_LOCATION_ID,
    );
    expect(result.size).toBe(0);
    expect(squareFetchMock).not.toHaveBeenCalled();
  });
});
