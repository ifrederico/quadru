import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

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
// existence read runs through the real batchRetrieveCatalogObjects while we
// assert it only ever hits the read (batch-retrieve) endpoint.
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});

import prisma from "../app/db.server";
import { unauthenticated } from "../app/shopify.server";
import { applyLinkVerificationRepairs } from "../app/.server/catalog-links";
import {
  createLinkRepairApplier,
  createReadOnlyVerificationSource,
} from "../app/.server/link-verification-adapters";
import {
  applyShopifyLevelToSquare,
  invalidateSyncConfig,
  type InventoryLevelsUpdatePayload,
} from "../app/.server/shopify/inventory-sync";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const CATALOG_BATCH_RETRIEVE = "/v2/catalog/batch-retrieve";
const SQUARE_INVENTORY_WRITE = "/v2/inventory/changes/batch-create";

// Every Prisma write method a read-only pass must never call.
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

function assertNoDbWrites() {
  for (const model of Object.values(db as unknown as Record<string, unknown>)) {
    if (!model || typeof model !== "object") continue;
    for (const method of PRISMA_WRITE_METHODS) {
      const fn = (model as Record<string, unknown>)[method];
      if (typeof fn === "function" && "mock" in fn) {
        expect(fn as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
      }
    }
  }
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
});

// -----------------------------------------------------------------------
// Read-only source — proves it only ever reads.
// -----------------------------------------------------------------------

describe("createReadOnlyVerificationSource — reads only", () => {
  it("lists shops, product links and variant links scoped to ACTIVE", async () => {
    db.productLink.findMany.mockResolvedValue([{ shop: SHOP }]);
    db.variantLink.findMany.mockResolvedValue([]);
    const source = createReadOnlyVerificationSource();

    await source.listShopsWithActiveLinks();
    await source.listActiveProductLinks(SHOP);
    await source.listActiveVariantLinks(SHOP);

    expect(db.productLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "ACTIVE" },
        distinct: ["shop"],
      }),
    );
    // Both per-shop reads are ACTIVE-scoped: a tombstoned link is history, not
    // a live pair the verifier should re-examine.
    expect(db.productLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shop: SHOP, status: "ACTIVE" } }),
    );
    expect(db.variantLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { shop: SHOP, status: "ACTIVE" } }),
    );
    assertNoDbWrites();
  });

  it("checkShopifyObjectsExist returns only the ids nodes resolved", async () => {
    // Two of three ids resolve; the third comes back as a null node (deleted).
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({
        data: {
          nodes: [
            { id: "gid://shopify/Product/1" },
            null,
            { id: "gid://shopify/InventoryItem/9" },
          ],
        },
      }),
    );
    const source = createReadOnlyVerificationSource();

    const existing = await source.checkShopifyObjectsExist(SHOP, [
      "gid://shopify/Product/1",
      "gid://shopify/Product/2",
      "gid://shopify/InventoryItem/9",
    ]);

    expect(existing).toEqual(
      new Set(["gid://shopify/Product/1", "gid://shopify/InventoryItem/9"]),
    );
    // Read-only: a query, never a mutation, and never a DB write.
    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    const [operation] = adminGraphqlMock.mock.calls[0];
    expect(operation).toContain("query QuadruVerifyLinkNodes");
    expect(operation).not.toMatch(/mutation/i);
    assertNoDbWrites();
  });

  it("checkShopifyObjectsExist fails closed on a GraphQL error", async () => {
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({ errors: [{ message: "throttled" }] }),
    );
    const source = createReadOnlyVerificationSource();
    await expect(
      source.checkShopifyObjectsExist(SHOP, ["gid://shopify/Product/1"]),
    ).rejects.toThrow(/throttled/);
  });

  it("checkShopifyObjectsExist fails closed on a non-200 response", async () => {
    // A 502 is AMBIGUOUS, and a read can never double-apply, so the shared
    // policy resends it (P2-9.3). What must NOT change is the fail-closed
    // ending: once the attempt budget is spent the read still throws, so the
    // orchestrator sees an incomplete shop instead of an empty existence set.
    adminGraphqlMock.mockImplementation(async () => jsonResponse({}, 502));
    const source = createReadOnlyVerificationSource({
      throttle: { sleep: async () => {} },
    });
    await expect(
      source.checkShopifyObjectsExist(SHOP, ["gid://shopify/Product/1"]),
    ).rejects.toThrow(/502/);
    expect(adminGraphqlMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("checkShopifyObjectsExist reschedules a top-level THROTTLED over an HTTP 200 and resends", async () => {
    // Shopify reports rate limiting as a top-level THROTTLED error inside an
    // HTTP 200 body. Before P2-9.3 routed this read through the shared policy it
    // read as "existence read failed" and marked the whole shop incomplete.
    adminGraphqlMock
      .mockResolvedValueOnce(
        jsonResponse({
          errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
          extensions: {
            cost: {
              requestedQueryCost: 100,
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
        jsonResponse({ data: { nodes: [{ id: "gid://shopify/Product/1" }] } }),
      );
    const waits: number[] = [];
    const source = createReadOnlyVerificationSource({
      throttle: {
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    });

    const existing = await source.checkShopifyObjectsExist(SHOP, [
      "gid://shopify/Product/1",
    ]);

    expect(existing).toEqual(new Set(["gid://shopify/Product/1"]));
    expect(adminGraphqlMock).toHaveBeenCalledTimes(2);
    // Cost-based reschedule: 100 units short at 100/s restore is a 1s wait, and
    // the jittered floor can only raise it, never drop below the hint.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
  });

  it("checkShopifyObjectsExist names the session step when the offline session is unusable", async () => {
    // @shopify/shopify-app-react-router's offline-session helper throws a BARE
    // `Response` when a shop's token cannot be refreshed (refresh-token.ts), so
    // this fails before any GraphQL call. Serializing it with String() is what
    // produced the production report line "shopify-existence: [object
    // Response]", which hid the real cause: the shop's session had expired.
    vi.mocked(unauthenticated.admin).mockRejectedValueOnce(
      new Response(undefined, {
        status: 500,
        statusText: "Internal Server Error",
      }),
    );
    const source = createReadOnlyVerificationSource();

    await expect(
      source.checkShopifyObjectsExist(SHOP, ["gid://shopify/Product/1"]),
    ).rejects.toThrow(
      "Shopify admin session unavailable (HTTP 500 Internal Server Error)",
    );
    expect(adminGraphqlMock).not.toHaveBeenCalled();
  });

  it("checkSquareObjectsExist only hits the read endpoint and returns survivors", async () => {
    squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
      expect(path).toBe(CATALOG_BATCH_RETRIEVE);
      return {
        objects: [
          { id: "SQ-ITEM-1", type: "ITEM" },
          { id: "SQ-VAR-1", type: "ITEM_VARIATION" },
        ],
      };
    });
    const source = createReadOnlyVerificationSource();

    const existing = await source.checkSquareObjectsExist(SHOP, [
      "SQ-ITEM-1",
      "SQ-ITEM-GONE",
      "SQ-VAR-1",
    ]);

    // A deleted id is simply absent from batch-retrieve.
    expect(existing).toEqual(new Set(["SQ-ITEM-1", "SQ-VAR-1"]));
    expect(
      squareFetchMock.mock.calls.every(
        ([, path]) => path === CATALOG_BATCH_RETRIEVE,
      ),
    ).toBe(true);
    assertNoDbWrites();
  });

  it("returns empty sets without calling a provider for empty id lists", async () => {
    const source = createReadOnlyVerificationSource();
    expect(await source.checkShopifyObjectsExist(SHOP, [])).toEqual(new Set());
    expect(await source.checkSquareObjectsExist(SHOP, [])).toEqual(new Set());
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------
// Repair applier — the sole write path.
// -----------------------------------------------------------------------

describe("applyLinkVerificationRepairs — transitions and verifications", () => {
  const NOW = new Date("2026-07-23T12:00:00.000Z");

  it("transitions grouped rows out of ACTIVE with the right status and stamp", async () => {
    db.productLink.updateMany.mockResolvedValue({ count: 1 });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });

    const outcome = await applyLinkVerificationRepairs({
      shop: SHOP,
      transitions: [
        {
          grain: "product",
          id: "pl-1",
          toStatus: "SOURCE_DELETED",
          statusReason: "Link verification: Shopify product not found",
          stamp: "source",
        },
        {
          grain: "variant",
          id: "vl-1",
          toStatus: "SOURCE_DELETED",
          statusReason: "Link verification: parent product link's catalog object was deleted",
          stamp: "source",
        },
        {
          grain: "variant",
          id: "vl-2",
          toStatus: "BROKEN",
          statusReason: "Link verification: Square variation not found",
          stamp: null,
        },
      ],
      verifiedProductLinkIds: ["pl-9"],
      verifiedVariantLinkIds: ["vl-9"],
      now: NOW,
    });

    // Product transition scoped to ACTIVE, with the source-deletion stamp.
    const productCall = db.productLink.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) => args.data.status === "SOURCE_DELETED",
    );
    expect(productCall?.[0]).toEqual({
      where: { shop: SHOP, id: { in: ["pl-1"] }, status: "ACTIVE" },
      data: {
        status: "SOURCE_DELETED",
        statusReason: "Link verification: Shopify product not found",
        sourceDeletedAt: NOW,
      },
    });

    // BROKEN variant carries no deletion stamp.
    const brokenCall = db.variantLink.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) => args.data.status === "BROKEN",
    );
    expect(brokenCall?.[0].data).toEqual({
      status: "BROKEN",
      statusReason: "Link verification: Square variation not found",
    });
    expect(brokenCall?.[0].where).toEqual({
      shop: SHOP,
      id: { in: ["vl-2"] },
      status: "ACTIVE",
    });

    // Healthy links only advance lastVerifiedAt, ACTIVE-scoped, never a status
    // change.
    const verifiedProduct = db.productLink.updateMany.mock.calls.find(
      ([args]: [PrismaCallArgs]) => "lastVerifiedAt" in args.data,
    );
    expect(verifiedProduct?.[0]).toEqual({
      where: { shop: SHOP, id: { in: ["pl-9"] }, status: "ACTIVE" },
      data: { lastVerifiedAt: NOW },
    });

    expect(outcome.productLinksTransitioned).toBe(1);
    expect(outcome.variantLinksTransitioned).toBe(2);
  });

  it("never writes a status change to a non-ACTIVE link (every update is ACTIVE-guarded)", async () => {
    await applyLinkVerificationRepairs({
      shop: SHOP,
      transitions: [
        {
          grain: "product",
          id: "pl-1",
          toStatus: "BROKEN",
          statusReason: "x",
          stamp: null,
        },
      ],
      verifiedProductLinkIds: [],
      verifiedVariantLinkIds: [],
      now: NOW,
    });
    for (const [args] of db.productLink.updateMany.mock.calls as [
      PrismaCallArgs,
    ][]) {
      expect(args.where.status).toBe("ACTIVE");
    }
  });

  it("the applier port maps a plan straight onto the writer", async () => {
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    const applier = createLinkRepairApplier();
    const outcome = await applier.applyShopRepairs(
      SHOP,
      {
        shop: SHOP,
        transitions: [
          {
            grain: "variant",
            id: "vl-1",
            toStatus: "BROKEN",
            statusReason: "Link verification: Square variation not found",
            stamp: null,
          },
        ],
        verifiedProductLinkIds: [],
        verifiedVariantLinkIds: [],
      },
      NOW,
    );
    expect(outcome.variantLinksTransitioned).toBe(1);
  });
});

// -----------------------------------------------------------------------
// Inventory-write exclusion — a link the verifier transitioned out of ACTIVE
// is excluded from the outbound inventory write path.
// -----------------------------------------------------------------------

describe("inventory-write exclusion after a verification repair", () => {
  function payload(
    overrides: Partial<InventoryLevelsUpdatePayload> = {},
  ): InventoryLevelsUpdatePayload {
    return { inventory_item_id: 1, location_id: 1, available: 3, ...overrides };
  }

  it("does not push a Shopify level change to Square once the link is non-ACTIVE", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    // Simulate the DB after the verifier tombstoned this link: the only row for
    // this inventory item is now BROKEN, so the write path's ACTIVE-scoped
    // findFirst returns nothing.
    db.variantLink.findFirst.mockImplementation(async (args: PrismaCallArgs) => {
      expect(args.where.status).toBe("ACTIVE");
      return null;
    });

    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-1", payload());

    // The identity-scoped read ran, but no Square inventory mutation followed.
    expect(db.variantLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          shop: SHOP,
          status: "ACTIVE",
          inventoryItemId: "gid://shopify/InventoryItem/1",
        },
      }),
    );
    const wrote = squareFetchMock.mock.calls.some(
      ([, path]) => path === SQUARE_INVENTORY_WRITE,
    );
    expect(wrote).toBe(false);
  });
});
