import type { ActionFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({ session: { shop: "shop-a.myshopify.com" } })),
  },
}));

// The route pulls these out of the engine; mocking the whole module keeps
// the real sync machinery (and its config cache) out of an action test.
// fetchShopifyAvailableAtLocation is exported for catalog-compare, which
// the route also imports — the mock must cover it or that import breaks.
// The mocks carry explicit return types so tests can mockResolvedValue
// richer shapes without TypeScript narrowing them to the defaults.
import type { ReconcilePreview } from "../app/.server/shopify/inventory-sync";

const {
  invalidateSyncConfigMock,
  reconcileInventoryMock,
  previewReconciliationMock,
  consumePreviewTokenMock,
} = vi.hoisted(() => ({
  invalidateSyncConfigMock: vi.fn(),
  reconcileInventoryMock: vi.fn<
    () => Promise<import("../app/.server/shopify/inventory-sync").ReconcileOutcome>
  >(async () => ({ status: "completed" as const, pushed: 0, errors: 0 })),
  previewReconciliationMock: vi.fn<
    () => Promise<
      import("../app/.server/shopify/inventory-sync").ReconcilePreview | null
    >
  >(async () => null),
  consumePreviewTokenMock: vi.fn<
    () => {
      shop: string;
      authority: "SQUARE" | "SHOPIFY";
      squareLocationId: string;
      shopifyLocationGid: string;
    } | null
  >(() => null),
}));
vi.mock("../app/.server/shopify/inventory-sync", () => ({
  invalidateSyncConfig: invalidateSyncConfigMock,
  reconcileInventory: reconcileInventoryMock,
  previewReconciliation: previewReconciliationMock,
  consumePreviewToken: consumePreviewTokenMock,
  fetchShopifyAvailableAtLocation: vi.fn(async () => new Map()),
}));

const { clearComparisonContextCacheMock } = vi.hoisted(() => ({
  clearComparisonContextCacheMock: vi.fn(),
}));
vi.mock("../app/.server/catalog-compare", () => ({
  clearComparisonContextCache: clearComparisonContextCacheMock,
}));

// Imported by the route module for its component; irrelevant to the action.
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: vi.fn() }));

import prisma from "../app/db.server";
import { invalidateShopifyScopes } from "../app/.server/shopify/access-scopes";
import { action } from "../app/routes/app.settings";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const FULL_SCOPES =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ";
// Shopify's side. Comma separated (Shopify), not whitespace (Square) — the
// two providers' scope strings are parsed by different helpers on purpose.
const SHOPIFY_GRANTED_SCOPES =
  "read_products,write_products,read_inventory,write_inventory,read_locations";
// The same grant minus write_inventory: a shop that can READ Shopify
// locations and levels but cannot change a single count.
const SHOPIFY_SCOPES_WITHOUT_WRITE =
  "read_products,read_inventory,read_locations";
// Write permission but no read_locations. The UI refuses this shop (the
// loader derives its banner from the whole inventory scope set), so the
// server must refuse it too or a replayed POST is stronger than the page.
const SHOPIFY_SCOPES_WITHOUT_READ_LOCATIONS =
  "read_products,write_products,read_inventory,write_inventory";
// The Square connection generation + catalog snapshot a confirmed job freezes.
const CONNECTED_AT = new Date("2026-07-01T00:00:00.000Z");
const CATALOG_SYNCED_AT = new Date("2026-07-20T00:00:00.000Z");

function post(fields: Record<string, string>): ActionFunctionArgs {
  return {
    request: new Request("https://example-app.myshopify.io/app/settings", {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

function settingsRow(overrides: Record<string, unknown> = {}) {
  return {
    autoRefreshEnabled: true,
    autoLinkEnabled: true,
    squareSyncLocationId: "LOC1",
    shopifyLocationGid: "gid://shopify/Location/1",
    inventorySyncEnabled: false,
    // The column's default: every shop has a primary source, Shopify unless
    // the merchant moved it to Square.
    inventoryAuthority: "SHOPIFY",
    baselineConfirmedAt: null,
    // No operator hold on this shop's inventory writes (docs/deployment.md).
    inventorySyncSuspendedAt: null,
    // The Shopify grant the action verifies before authorizing any write
    // (to-do.md P1-3.3). Comma separated, as Shopify reports it.
    shopifyGrantedScopes: SHOPIFY_GRANTED_SCOPES,
    shopifyScopesCheckedAt: new Date("2026-07-20T00:00:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
  // The granted-scope cache is an in-process Map keyed by shop that outlives
  // any one test, exactly like the sync config cache. Without this, the first
  // test's fixture would decide every later test's answer.
  invalidateShopifyScopes(SHOP);
});

describe("app.settings action — set-inventory-authority", () => {
  it("rejects a value that isn't SQUARE or SHOPIFY", async () => {
    const error = await action(
      post({ intent: "set-inventory-authority", inventoryAuthority: "EBAY" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(400);
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("saves the choice through the setter (which forces sync off) and drops the cached config", async () => {
    await action(
      post({ intent: "set-inventory-authority", inventoryAuthority: "SHOPIFY" }),
    );

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shop: SHOP },
        update: {
          inventoryAuthority: "SHOPIFY",
          inventorySyncEnabled: false,
          baselineConfirmedAt: null,
        },
      }),
    );
    expect(invalidateSyncConfigMock).toHaveBeenCalledWith(SHOP);
  });
});

describe("app.settings action — location link", () => {
  // Every rejection RETURNS. These three used to assert a thrown 400, which
  // escaped to the root boundary and replaced the whole embedded app with
  // "Something went wrong — Reference: 400"; a half-filled pair is merchant
  // input, and it has to answer in the row the merchant is looking at.
  it("answers an unfinished pair in the row instead of crashing the page", async () => {
    const result = await action(
      post({
        intent: "link-locations",
        squareLocationId: "",
        shopifyLocationGid: "",
      }),
    );

    expect(result).toEqual({
      locationLinkError: expect.stringContaining("Choose one Shopify location"),
    });
    expect(db.squareLocation.findUnique).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("rejects a Square location this shop doesn't have", async () => {
    db.squareLocation.findUnique.mockResolvedValue(null);

    const result = await action(
      post({
        intent: "link-locations",
        squareLocationId: "NOPE",
        shopifyLocationGid: "gid://shopify/Location/1",
      }),
    );

    expect(result).toEqual({
      locationLinkError: expect.stringContaining("no longer on this Square"),
    });
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("rejects a malformed Shopify location gid", async () => {
    db.squareLocation.findUnique.mockResolvedValue({
      shop: SHOP,
      squareLocationId: "LOC1",
      name: "Quadru",
    });

    const result = await action(
      post({
        intent: "link-locations",
        squareLocationId: "LOC1",
        shopifyLocationGid: "gid://shopify/Product/1",
      }),
    );

    expect(result).toEqual({
      locationLinkError: expect.stringContaining("could not be read"),
    });
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("links both locations in one atomic statement and drops both caches", async () => {
    db.squareLocation.findUnique.mockResolvedValue({
      shop: SHOP,
      squareLocationId: "LOC1",
      name: "Quadru",
    });

    await action(
      post({
        intent: "link-locations",
        squareLocationId: "LOC1",
        shopifyLocationGid: "gid://shopify/Location/1",
      }),
    );

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          squareSyncLocationId: "LOC1",
          shopifyLocationGid: "gid://shopify/Location/1",
          inventorySyncEnabled: false,
          baselineConfirmedAt: null,
        },
      }),
    );
    expect(invalidateSyncConfigMock).toHaveBeenCalledWith(SHOP);
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
  });

  it("invalidates both caches even when the atomic pair write fails", async () => {
    db.squareLocation.findUnique.mockResolvedValue({
      shop: SHOP,
      squareLocationId: "LOC1",
      name: "Quadru",
    });
    db.shopSettings.upsert.mockRejectedValueOnce(new Error("write failed"));

    await expect(
      action(
        post({
          intent: "link-locations",
          squareLocationId: "LOC1",
          shopifyLocationGid: "gid://shopify/Location/1",
        }),
      ),
    ).rejects.toThrow("write failed");

    // There is no second write that could leave a half-mapped pair, and caches
    // are discarded even if the server committed but its response was lost.
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
    expect(invalidateSyncConfigMock).toHaveBeenCalledWith(SHOP);
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
  });

  it("unlinks both locations through one atomic update", async () => {
    await action(post({ intent: "unlink-locations" }));

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.shopSettings.upsert).toHaveBeenCalledTimes(1);
    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          squareSyncLocationId: null,
          shopifyLocationGid: null,
          inventorySyncEnabled: false,
          baselineConfirmedAt: null,
        },
      }),
    );
    expect(invalidateSyncConfigMock).toHaveBeenCalledWith(SHOP);
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
  });
});

describe("app.settings action — inventory-sync enable gate", () => {
  it("refuses to enable sync while the location pair is incomplete", async () => {
    // Authority defaulted, scopes granted, baseline confirmed — the ONLY
    // missing prerequisite is the Square half of the mapping.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        squareSyncLocationId: null,
        baselineConfirmedAt: new Date(),
      }),
    );

    const error = await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "true" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(400);
    await expect((error as Response).text()).resolves.toContain(
      "locations mapped",
    );
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
  });

  it("does NOT gate on the merchant having opened the primary source picker", async () => {
    // The old three-state chooser refused to enable sync until a source of
    // truth was picked. Every shop now carries one (SHOPIFY by default), and
    // the consent that matters is the confirmed baseline below — which was
    // itself reviewed under this authority. So an untouched picker enables.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ baselineConfirmedAt: new Date() }),
    );

    await action(post({ intent: "inventory-sync", inventorySyncEnabled: "true" }));

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inventorySyncEnabled: true } }),
    );
  });

  it("refuses to enable sync before a baseline is confirmed", async () => {
    // Locations mapped, authority chosen, scopes granted — the ONLY missing
    // prerequisite is the reviewed-and-confirmed baseline.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY", baselineConfirmedAt: null }),
    );

    const error = await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "true" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(400);
    await expect((error as Response).text()).resolves.toContain("baseline");
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
  });

  it("enables sync after a confirmed baseline, without re-reconciling", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        baselineConfirmedAt: new Date(),
      }),
    );

    await action(post({ intent: "inventory-sync", inventorySyncEnabled: "true" }));

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inventorySyncEnabled: true } }),
    );
    expect(invalidateSyncConfigMock).toHaveBeenCalledWith(SHOP);
    // The confirmed baseline already asserted every linked variant; a silent
    // re-assert on enable is exactly what the consent layer removed.
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
  });

  it("still allows turning sync off after the prerequisites lapse", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        squareSyncLocationId: null,
        shopifyLocationGid: null,
        inventorySyncEnabled: true,
      }),
    );

    await action(post({ intent: "inventory-sync", inventorySyncEnabled: "false" }));

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inventorySyncEnabled: false } }),
    );
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
  });
});

describe("app.settings action — Shopify write-scope gate (P1-3.3)", () => {
  it("refuses to enable sync when write_inventory is missing, though every other prerequisite passes", async () => {
    // This is the hole the ACCESS_DENIED probe could never see: this shop
    // answers a locations query happily (it has read_locations), so the old
    // reactive check unlocked the toggle and every push then failed. Locations
    // mapped, authority chosen, baseline confirmed, Square scopes granted: the
    // ONLY thing missing is Shopify's write scope.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        baselineConfirmedAt: new Date(),
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE,
      }),
    );

    const error = await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "true" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(403);
    await expect((error as Response).text()).resolves.toContain("permission");
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("refuses to enable sync for a shop whose grant was never recorded — unknown is not granted", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        baselineConfirmedAt: new Date(),
        shopifyGrantedScopes: null,
      }),
    );

    const error = await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "true" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(403);
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("refuses to enable sync when read_locations is missing, even though write_inventory is granted", async () => {
    // The server gate backstops the client gate, so it must not check LESS
    // than the client gate does. The loader computes its banner from the whole
    // inventory scope set, so a shop in this state sees a disabled toggle; a
    // gate that only looked at write_inventory would accept the very replayed
    // POST it exists to refuse.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SQUARE",
        baselineConfirmedAt: new Date(),
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_READ_LOCATIONS,
      }),
    );

    const error = await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "true" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(403);
    expect(db.shopSettings.upsert).not.toHaveBeenCalled();
  });

  it("refuses confirm-sync WITHOUT consuming the preview token", async () => {
    // The token is one-shot. Burning it on a permission problem would force
    // the merchant to re-read a diff they already reviewed, so the scope check
    // runs before consumePreviewToken. Ordering is the whole point of this
    // test: a scope check moved after the consume would still return the same
    // rejection, so only the untouched token proves the check ran first.
    //
    // SQUARE authority on purpose: that is the reconcile that pushes Square's
    // counts INTO Shopify, so it is the one that needs write_inventory.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SQUARE",
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE,
      }),
    );

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    expect(result).toHaveProperty("confirmRejected");
    expect(consumePreviewTokenMock).not.toHaveBeenCalled();
    // And nothing durable is queued: a job accepted now would run later,
    // against the same missing permission.
    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("refuses confirm-sync for a shop an operator has suspended, and queues nothing", async () => {
    // Containment (docs/deployment.md). Suspending a shop and dead-lettering
    // its queued baselines is worthless if the merchant can click "Review and
    // sync" a second later and queue a fresh one, so this route has to refuse
    // too. Without it the runbook's claim to have stopped writes is false.
    //
    // The token stays unconsumed for the same reason the scope gate leaves it
    // alone: the merchant's review is still valid, and the hold is not
    // something they did.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        inventorySyncSuspendedAt: new Date("2026-07-24T12:00:00.000Z"),
      }),
    );

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    expect(result).toMatchObject({
      confirmRejected: expect.stringContaining("paused"),
    });
    expect(consumePreviewTokenMock).not.toHaveBeenCalled();
    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("lets a SHOPIFY-authority confirm through without write_inventory, because that baseline writes Square", async () => {
    // Under SHOPIFY authority the reconcile reads Shopify's levels and asserts
    // them onto Square, issuing no Shopify inventory mutation. Refusing it for
    // a missing write_inventory would block a review that needs no such
    // permission, and with no baseline the merchant is stuck. The token IS
    // consumed here, which is how we know the gate did not fire.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE,
      }),
    );

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    expect(consumePreviewTokenMock).toHaveBeenCalledWith("token-1", SHOP);
    // The token mock returns null by default, so this stops at the expired
    // review, past the permission gate, which is the point being asserted.
    expect(result).toMatchObject({
      confirmRejected: expect.stringContaining("expired"),
    });
  });

  it("still allows turning sync OFF with the Shopify write scope missing", async () => {
    // A shop whose scopes lapsed after enabling must never be locked into a
    // half-working sync with a disabled switch as its only control.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        baselineConfirmedAt: new Date(),
        inventorySyncEnabled: true,
        shopifyGrantedScopes: SHOPIFY_SCOPES_WITHOUT_WRITE,
      }),
    );

    await action(
      post({ intent: "inventory-sync", inventorySyncEnabled: "false" }),
    );

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inventorySyncEnabled: false } }),
    );
  });
});

describe("app.settings action — review and sync", () => {
  const REVIEWED_REGIME = {
    shop: SHOP,
    authority: "SHOPIFY" as const,
    squareLocationId: "LOC1",
    shopifyLocationGid: "gid://shopify/Location/1",
  };

  function preview(): ReconcilePreview {
    return {
      authority: "SQUARE",
      total: 2,
      willChange: 1,
      inSync: 1,
      skipped: 0,
      unsupportedFractional: 0,
      changes: [{ sku: "SKU-1", name: "Tea", fromQty: 5, toQty: 9 }],
      blocked: [],
      truncated: false,
      blockedTruncated: false,
      confirmToken: "token-1",
    };
  }

  function stampedBaseline(): boolean {
    return db.shopSettings.upsert.mock.calls.some(
      ([args]: [{ update?: Record<string, unknown> }]) =>
        Boolean(args?.update && "baselineConfirmedAt" in args.update),
    );
  }

  it("returns the preview from the dry run", async () => {
    const expected = preview();
    previewReconciliationMock.mockResolvedValue(expected);

    await expect(action(post({ intent: "preview-sync" }))).resolves.toEqual({
      preview: expected,
    });
  });

  it("explains an unmapped pair instead of previewing", async () => {
    previewReconciliationMock.mockResolvedValue(null);

    const result = await action(post({ intent: "preview-sync" }));
    expect(result).toHaveProperty("previewError");
  });

  it("rejects a confirm whose token is missing or stale — review cannot be skipped", async () => {
    consumePreviewTokenMock.mockReturnValue(null);

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "expired" }),
    );

    expect(result).toHaveProperty("confirmRejected");
    expect(db.syncJob.create).not.toHaveBeenCalled();
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
    expect(stampedBaseline()).toBe(false);
  });

  it("rejects a confirm reviewed under a different regime", async () => {
    consumePreviewTokenMock.mockReturnValue({
      ...REVIEWED_REGIME,
      squareLocationId: "OLD_LOC",
    });
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY" }),
    );

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    expect(result).toHaveProperty("confirmRejected");
    expect(db.syncJob.create).not.toHaveBeenCalled();
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
    expect(stampedBaseline()).toBe(false);
  });

  it("confirm enqueues a durable job, returns its id, and syncs nothing in the request (P2-8.2)", async () => {
    consumePreviewTokenMock.mockReturnValue(REVIEWED_REGIME);
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: FULL_SCOPES,
      connectedAt: CONNECTED_AT,
      catalogSyncedAt: CATALOG_SYNCED_AT,
    });
    db.variantLink.count.mockResolvedValue(7);

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    // The sweep does NOT run inside the request any more.
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ confirmed: true });
    expect((result as { jobId: string }).jobId).toBeTruthy();

    const [createArgs] = db.syncJob.create.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(createArgs.data).toMatchObject({
      type: "RECONCILE_INVENTORY",
      shop: SHOP,
      // The consumed one-shot review token is the dedupe identity.
      idempotencyKey: "reconcile:token-1",
      // The reviewed regime is FROZEN from the token, not re-derived.
      reviewedAuthority: "SHOPIFY",
      reviewedSquareLocationId: "LOC1",
      reviewedShopifyLocationGid: "gid://shopify/Location/1",
      squareConnectionGeneration: CONNECTED_AT,
      catalogSnapshotAt: CATALOG_SYNCED_AT,
      progressTotal: 7,
    });
  });

  it("accepting the job stamps NO baseline — only a successful run may", async () => {
    consumePreviewTokenMock.mockReturnValue(REVIEWED_REGIME);
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY" }),
    );

    await action(post({ intent: "confirm-sync", confirmToken: "token-1" }));

    expect(stampedBaseline()).toBe(false);
  });

  it("refuses a second confirm while a baseline job is still queued or running", async () => {
    consumePreviewTokenMock.mockReturnValue(REVIEWED_REGIME);
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.syncJob.findFirst.mockResolvedValue({ id: "job-already-running" });

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    expect(result).toHaveProperty("confirmRejected");
    expect(db.syncJob.create).not.toHaveBeenCalled();
  });

  it("confirm refuses when the location pair is incomplete", async () => {
    consumePreviewTokenMock.mockReturnValue(REVIEWED_REGIME);
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ shopifyLocationGid: null }),
    );

    const error = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    ).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(400);
    expect(reconcileInventoryMock).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------
// The deployment-wide INVENTORY_SYNC_WRITES_ENABLED gate is GONE (to-do.md
// C0.1). These tests set that variable to its old blocking values and require
// the action to ignore it completely, so a reintroduced env gate anywhere on
// the enable or confirm path fails the suite immediately.
// -----------------------------------------------------------------------
describe("app.settings action — no deployment-wide env gate remains", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enables sync for an eligible shop even with INVENTORY_SYNC_WRITES_ENABLED=false in the environment", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    // Fully eligible per-shop: locations mapped, authority chosen, baseline
    // confirmed, scopes granted. Nothing outside the shop's own settings may
    // stand between that and the toggle.
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({
        inventoryAuthority: "SHOPIFY",
        baselineConfirmedAt: new Date(),
      }),
    );

    await action(post({ intent: "inventory-sync", inventorySyncEnabled: "true" }));

    expect(db.shopSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inventorySyncEnabled: true } }),
    );
  });

  it("accepts confirm-sync with the old variable set to its blocking value", async () => {
    vi.stubEnv("INVENTORY_SYNC_WRITES_ENABLED", "false");
    consumePreviewTokenMock.mockReturnValue({
      shop: SHOP,
      authority: "SHOPIFY" as const,
      squareLocationId: "LOC1",
      shopifyLocationGid: "gid://shopify/Location/1",
    });
    db.shopSettings.findUnique.mockResolvedValue(
      settingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: FULL_SCOPES,
      connectedAt: CONNECTED_AT,
      catalogSyncedAt: CATALOG_SYNCED_AT,
    });

    const result = await action(
      post({ intent: "confirm-sync", confirmToken: "token-1" }),
    );

    // The review token is consumed and the durable job is queued, exactly as
    // for a run with no such variable in the environment at all.
    expect(result).toMatchObject({ confirmed: true });
    expect(consumePreviewTokenMock).toHaveBeenCalled();
    expect(db.syncJob.create).toHaveBeenCalled();
  });

  it("still runs the read-only preview — review was never gated and still is not", async () => {
    const readOnlyPreview: ReconcilePreview = {
      authority: "SQUARE",
      total: 1,
      willChange: 1,
      inSync: 0,
      skipped: 0,
      unsupportedFractional: 0,
      changes: [{ sku: "SKU-1", name: "Tea", fromQty: 5, toQty: 9 }],
      blocked: [],
      truncated: false,
      blockedTruncated: false,
      confirmToken: "token-1",
    };
    previewReconciliationMock.mockResolvedValue(readOnlyPreview);

    await expect(action(post({ intent: "preview-sync" }))).resolves.toEqual({
      preview: readOnlyPreview,
    });
  });
});
