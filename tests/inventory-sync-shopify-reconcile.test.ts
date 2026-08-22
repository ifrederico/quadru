import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// See tests/inventory-sync-push.test.ts for why these are vi.hoisted rather
// than plain consts.
const { squareFetchMock, adminGraphqlMock } = vi.hoisted(() => ({
  squareFetchMock: vi.fn(),
  adminGraphqlMock: vi.fn(),
}));
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));

import prisma from "../app/db.server";
import { SquareApiError } from "../app/.server/square/client";
import type { SquareInventoryCount } from "../app/.server/square/inventory";
import {
  applyShopifyLevelToSquare,
  invalidateSyncConfig,
  reconcileInventory,
} from "../app/.server/shopify/inventory-sync";
import {
  shopSettingsRow as baseShopSettingsRow,
  type ShopSettingsRow,
} from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const FULL_SCOPES =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ";

const BATCH_CREATE = "/v2/inventory/changes/batch-create";
const COUNTS_RETRIEVE = "/v2/inventory/counts/batch-retrieve";

function inStockCount(variationId: string, quantity: number): SquareInventoryCount {
  return {
    catalog_object_id: variationId,
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: String(quantity),
  };
}

// Routes the Square client mock by path: the ledgered PHYSICAL_COUNT write
// (batch-create) throws `sendError`, and the P1-1.4 verification read
// (batch-retrieve) returns `counts`. A PHYSICAL_COUNT carries base=null, so a
// read can only prove LANDED (actual === target); anything else stays
// RECONCILING (an absolute assert has no not-landed base).
function routeSquare(options: { sendError: unknown; counts?: SquareInventoryCount[] }) {
  squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
    if (path === COUNTS_RETRIEVE) return { counts: options.counts ?? [] };
    if (path === BATCH_CREATE) throw options.sendError;
    return {};
  });
}

function retrieveCallCount() {
  return squareFetchMock.mock.calls.filter(([, path]) => path === COUNTS_RETRIEVE)
    .length;
}

/** A SHOPIFY-authoritative shop: the reconcile direction under test reads
 *  Shopify as the source of truth. */
function shopSettingsRow(overrides: Partial<ShopSettingsRow> = {}): ShopSettingsRow {
  return baseShopSettingsRow({ inventoryAuthority: "SHOPIFY", ...overrides });
}

function link(index: number) {
  return {
    id: `link-${index}`,
    squareVariationId: `VAR${index}`,
    inventoryItemId: `gid://shopify/InventoryItem/${index}`,
  };
}

// Answers the per-location levels query with the given item-id -> available
// map; items missing from the map are returned untracked (absent).
function levelsResponder(availableByItemId: Map<string, number>) {
  return async (
    query: string,
    options?: { variables?: { ids?: string[] } },
  ) => {
    if (!query.includes("QuadruInventoryLevelsAtLocation")) {
      return jsonResponse({ data: {} });
    }
    const ids = options?.variables?.ids ?? [];
    return jsonResponse({
      data: {
        nodes: ids.map((id) => {
          const available = availableByItemId.get(id);
          if (available === undefined) {
            return { id, tracked: false, inventoryLevel: null };
          }
          return {
            id,
            tracked: true,
            inventoryLevel: {
              quantities: [{ name: "available", quantity: available }],
            },
          };
        }),
      },
    });
  };
}

function physicalCountCalls() {
  return squareFetchMock.mock.calls.filter(
    ([, path]) => path === "/v2/inventory/changes/batch-create",
  );
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
  adminGraphqlMock.mockImplementation(levelsResponder(new Map()));
  squareFetchMock.mockResolvedValue({});
  // The resumable begin claims its attempt with a status-guarded updateMany that
  // must match exactly one row to return SEND (the shared mock defaults to
  // { count: 0 }, which is the "a concurrent worker already finalized this row"
  // case and correctly sends nothing).
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
});

describe("reconcileInventory — SHOPIFY authority", () => {
  it("asserts Shopify's per-location levels onto Square as PHYSICAL_COUNTs and overwrites watermarks with both baseline stamps", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfillInventoryItemIds: nothing to backfill
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    const pushes = physicalCountCalls();
    expect(pushes).toHaveLength(1);
    const body = JSON.parse(pushes[0][2].body as string);
    expect(body.idempotency_key).toEqual(expect.any(String));
    expect(body.changes).toEqual([
      {
        type: "PHYSICAL_COUNT",
        physical_count: {
          catalog_object_id: "VAR1",
          state: "IN_STOCK",
          location_id: SQUARE_LOCATION_ID,
          quantity: "7",
          occurred_at: expect.any(String),
        },
      },
    ]);

    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 7,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: expect.any(Date),
        lastCountEventAt: expect.any(Date),
      },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "SUCCESS",
        delta: 1,
      }),
    });

    // No tracking flips in this mode: enabling tracking initializes
    // Shopify's available to 0, and asserting that 0 into Square is the
    // stock-wipe the skip rule exists to prevent.
    const trackCalls = adminGraphqlMock.mock.calls.filter(([query]) =>
      (query as string).includes("QuadruInventoryItemTrack"),
    );
    expect(trackCalls).toHaveLength(0);
  });

  it("reports progress to an injected reporter so a durable job can publish it (P2-8.2)", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    const progress: Array<{ done: number; total: number }> = [];

    const result = await reconcileInventory(SHOP, {
      onProgress: (update) => {
        progress.push(update);
      },
    });

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    expect(progress[0]).toEqual({ done: 0, total: 1 });
    expect(progress.at(-1)).toEqual({ done: 1, total: 1 });
  });

  it("survives a progress reporter that throws — progress is never a control path", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );

    const result = await reconcileInventory(SHOP, {
      onProgress: () => {
        throw new Error("lease lost");
      },
    });

    // The write still landed and the watermark still committed.
    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    expect(physicalCountCalls()).toHaveLength(1);
  });

  it("refuses to run without the Square inventory write scope, visibly", async () => {
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ",
    });
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    expect(physicalCountCalls()).toHaveLength(0);
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "ERROR",
        error: expect.stringContaining("Square inventory permissions"),
      }),
    });
  });

  it("skips untracked or unstocked links, nulls their watermarks, and surfaces the skip", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1), link(2)]);
    // Only item 1 is stocked at the location; item 2 is untracked.
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 4]])),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    const pushes = physicalCountCalls();
    expect(pushes).toHaveLength(1);
    expect(JSON.parse(pushes[0][2].body as string).changes).toHaveLength(1);

    // The fossil watermark is the live hazard: tracking flipped on later
    // initializes available to 0, and 0 minus the fossil would be a huge
    // phantom delta into Square. Null routes it to adopt-only instead.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["link-2"] } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "CONFLICT",
        delta: 1,
        error: expect.stringContaining("stocked at the mapped Shopify location"),
      }),
    });
  });

  it("aborts with an ERROR when Shopify stocks none of the linked items at the mapped location", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    expect(physicalCountCalls()).toHaveLength(0);
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "ERROR",
        error: expect.stringContaining("Check the Shopify location"),
      }),
    });
  });

  it("clamps a negative Shopify available to zero before asserting it into Square", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", -3]])),
    );

    await reconcileInventory(SHOP);

    const pushes = physicalCountCalls();
    expect(pushes).toHaveLength(1);
    const body = JSON.parse(pushes[0][2].body as string);
    expect(body.changes[0].physical_count.quantity).toBe("0");
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedQty: 0 }),
      }),
    );
  });

  it("rejects a link whose LIVE Square count is fractional even when cached precision is null — never writes a rounded integer back (P1-5.2)", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    // Shopify has a whole integer available, so precision alone would classify
    // this SUPPORTED and stage a rounded PHYSICAL_COUNT — the exact bug.
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 3]])),
    );
    // measurementPrecision is uncached (null) — the state of every row before
    // the next full refresh — but Square genuinely holds a fractional 2.5.
    db.squareVariation.findMany.mockResolvedValue([
      { squareVariationId: "VAR1", measurementPrecision: null },
    ]);
    // The write path's live classification read (fetchInventoryByLocation ->
    // batch-retrieve) returns the fractional count.
    squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
      if (path === COUNTS_RETRIEVE) return { counts: [inStockCount("VAR1", 2.5)] };
      return {};
    });

    const result = await reconcileInventory(SHOP);

    // Every link rejected as fractional: a clean no-op run, no Square write.
    expect(result).toEqual({ status: "completed", pushed: 0, errors: 0 });
    expect(physicalCountCalls()).toHaveLength(0);
    // Watermark nulled so the live paths stay inert for the blocked link.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["link-1"] } },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "CONFLICT",
        delta: 1,
        error: expect.stringContaining("fractional Square unit"),
      }),
    });
  });

  it("writes PHYSICAL_COUNTs in batches of at most 100", async () => {
    const links = Array.from({ length: 150 }, (_, i) => link(i));
    db.variantLink.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(links);
    adminGraphqlMock.mockImplementation(
      levelsResponder(
        new Map(links.map((entry) => [entry.inventoryItemId, 3])),
      ),
    );

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 150, errors: 0 });
    const pushes = physicalCountCalls();
    expect(pushes).toHaveLength(2);
    expect(JSON.parse(pushes[0][2].body as string).changes).toHaveLength(100);
    expect(JSON.parse(pushes[1][2].body as string).changes).toHaveLength(50);
  });

  it("logs an ERROR for a failed Square batch and leaves those watermarks untouched", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    // A thrown transport error is ambiguous; the verification read (which shares
    // this mock) also throws, so the outcome stays RECONCILING — no commit.
    squareFetchMock.mockRejectedValue(new Error("square down"));

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "RECONCILE",
        status: "ERROR",
        error: "square down",
      }),
    });
  });

  // ---------------------------------------------------------------------
  // Ambiguous-outcome verification for the reconcile caller (to-do.md
  // P1-1.4). A PHYSICAL_COUNT stages base=null, target=each link's Shopify
  // available: a read proving the target → VERIFIED (commit the watermark);
  // any other read, or a failed read → RECONCILING (no commit). A DEFINITIVE
  // rejection never reads Square.
  // ---------------------------------------------------------------------

  it("ambiguous send + Square shows the TARGET → verified landed, commits the watermark", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    // RECONCILING→VERIFIED is a guarded updateMany that must match one row.
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
    routeSquare({
      sendError: new SquareApiError(500, {
        errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" }],
      }),
      counts: [inStockCount("VAR1", 7)],
    });

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    // Two batch-retrieves: the pre-staging fractional-classification read and
    // the ambiguous-write verification read.
    expect(retrieveCallCount()).toBe(2);
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "link-1" },
        data: expect.objectContaining({ lastSyncedQty: 7 }),
      }),
    );
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "RECONCILE", status: "SUCCESS" }),
    });
  });

  it("ambiguous send + Square does NOT show the target → RECONCILING, no commit", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    routeSquare({
      sendError: new SquareApiError(500, {
        errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" }],
      }),
      counts: [inStockCount("VAR1", 4)], // base is null, so a non-target read is unresolved
    });

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    // Pre-staging classification read + the ambiguous-write verification read.
    expect(retrieveCallCount()).toBe(2);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "RECONCILE", status: "ERROR" }),
    });
  });

  it("a DEFINITIVE rejection never reads Square to VERIFY — nothing landed, no commit", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    routeSquare({
      sendError: new SquareApiError(401, {
        errors: [{ category: "AUTHENTICATION_ERROR", code: "UNAUTHORIZED" }],
      }),
      // Would say TARGET if read — but a definitive rejection must NOT read to
      // verify (the sole batch-retrieve is the pre-staging classification read).
      counts: [inStockCount("VAR1", 7)],
    });

    const result = await reconcileInventory(SHOP);

    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    // Only the pre-staging classification read; no post-write verification read.
    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "RECONCILE", status: "ERROR" }),
    });
  });

  // -------------------------------------------------------------------
  // Stored-verification IDENTITY binding (to-do.md P1-1.4). Before ANY
  // provider IO the STORED context must match the live batch exactly:
  // authority RECONCILE_SET, the batch's item count, and every stored item's
  // link/variation/location. A mismatch FAILS CLOSED — zero squareFetch and
  // zero commit. Injected by overriding the ledger begin's stored row.
  // -------------------------------------------------------------------

  // Force the batch's ledger begin to return a row carrying `verification`
  // (echoing the caller's other create fields so the intent guard passes).
  function storeVerification(verification: unknown) {
    db.providerOperation.upsert.mockImplementationOnce(async (args: PrismaCallArgs) => ({
      ...args.create,
      verification,
    }));
  }

  const correctItem = {
    variantLinkId: "link-1",
    inventoryItemId: "VAR1",
    locationId: SQUARE_LOCATION_ID,
    base: null,
    target: 7,
  };

  function primeSingleLinkBatch() {
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([link(1)]);
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
  }

  async function expectReconcileFailedClosed() {
    const result = await reconcileInventory(SHOP);
    // Zero provider WRITE and zero verify read (no PHYSICAL_COUNT send, no
    // post-write verification) and zero commit. The only Square touch is the
    // benign pre-staging classification read (one batch-retrieve, no writes).
    expect(result).toEqual({ status: "completed", pushed: 0, errors: 1 });
    expect(physicalCountCalls()).toHaveLength(0);
    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "RECONCILE", status: "ERROR" }),
    });
  }

  // One row per way the STORED verification can fail to describe the live
  // batch, in the same shape as the forward direction's table in
  // inventory-sync-reverse.test.ts. A missing identity field is visible as a
  // missing row rather than as a block nobody wrote.
  it.each([
    [
      "WRONG authority (ADJUST, not RECONCILE_SET)",
      { authority: "ADJUST", items: [correctItem] },
    ],
    [
      "WRONG item count (extra stored item)",
      {
        authority: "RECONCILE_SET",
        items: [
          correctItem,
          { ...correctItem, variantLinkId: "link-2", inventoryItemId: "VAR2" },
        ],
      },
    ],
    [
      "WRONG variantLinkId",
      {
        authority: "RECONCILE_SET",
        items: [{ ...correctItem, variantLinkId: "link-OTHER" }],
      },
    ],
    [
      "WRONG Square variation id",
      {
        authority: "RECONCILE_SET",
        items: [{ ...correctItem, inventoryItemId: "VAR-OTHER" }],
      },
    ],
    [
      "WRONG Square location id",
      {
        authority: "RECONCILE_SET",
        items: [{ ...correctItem, locationId: "LOC-OTHER" }],
      },
    ],
  ])("fails closed on %s", async (_case, verification) => {
    primeSingleLinkBatch();
    storeVerification(verification);
    await expectReconcileFailedClosed();
  });
});

// =======================================================================
// Link-lock serialization. The SyncLock this reconcile runs under only
// excludes ANOTHER reconciliation; the live webhook consumers serialize on
// the per-link mutex instead. So the reconcile must hold every affected
// link's lock from BEFORE the Shopify snapshot through the absolute
// PHYSICAL_COUNT and the watermark commit — otherwise a delta landing in
// that window is overwritten by the assert AND has its newer watermark
// replaced by the stale snapshot value.
// =======================================================================

describe("reconcileInventory — SHOPIFY authority link-lock serialization", () => {
  /** The parsed `changes[0]` of every /v2/inventory/changes/batch-create send,
   *  in call order — the reconcile's PHYSICAL_COUNT and the webhook's
   *  ADJUSTMENT both go to that one path. */
  function batchCreateChanges() {
    return physicalCountCalls().map(
      (call) => JSON.parse(call[2].body as string).changes[0],
    );
  }

  it("queues a live Shopify level webhook behind the reconcile's snapshot → PHYSICAL_COUNT → commit window", async () => {
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfillInventoryItemIds: nothing to backfill
      .mockResolvedValueOnce([link(1)]); // the reconcile's ACTIVE-link query
    adminGraphqlMock.mockImplementation(
      levelsResponder(new Map([["gid://shopify/InventoryItem/1", 7]])),
    );
    // The webhook resolves link identity by inventory item gid BEFORE taking
    // the lock, then re-reads the row UNDER it. prisma-mock defaults both to
    // null, which would make the webhook bail silently and pass this test
    // vacuously — so both are answered explicitly.
    db.variantLink.findFirst.mockResolvedValue(link(1));
    db.variantLink.findUnique.mockResolvedValue({
      ...link(1),
      lastSyncedQty: 7,
      lastLevelEventAt: null,
    });

    let releasePhysicalCount = () => {};
    const physicalCountHeld = new Promise<void>((resolve) => {
      releasePhysicalCount = resolve;
    });
    let signalPhysicalCountStarted = () => {};
    const physicalCountStarted = new Promise<void>((resolve) => {
      signalPhysicalCountStarted = resolve;
    });

    // Both sends hit batch-create; discriminate on the change type. The
    // PHYSICAL_COUNT is pinned open so the reconcile is provably still inside
    // its snapshot → commit window when the webhook arrives.
    squareFetchMock.mockImplementation(
      async (_shop: string, path: string, init?: { body?: string }) => {
        if (path === COUNTS_RETRIEVE) return { counts: [] };
        if (path !== BATCH_CREATE) return {};
        const [change] = JSON.parse(init?.body as string).changes;
        if (change.type === "PHYSICAL_COUNT") {
          signalPhysicalCountStarted();
          await physicalCountHeld;
        }
        return {};
      },
    );

    const reconcile = reconcileInventory(SHOP);
    await physicalCountStarted;

    const webhook = applyShopifyLevelToSquare(SHOP, "wh-serialize-1", {
      inventory_item_id: 1,
      location_id: 1,
      available: 6,
      updated_at: "2026-07-17T12:00:20Z",
    });
    // Let the webhook run as far as it CAN — past getSyncConfig and the
    // pre-lock identity read — and stop wherever it actually blocks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // It reached the lock (the pre-lock identity read happened) and got no
    // further: no second provider write, and — the non-vacuous half — the
    // under-lock re-read has not run, so it is queued on the mutex rather
    // than merely slow.
    expect(db.variantLink.findFirst).toHaveBeenCalled();
    expect(db.variantLink.findUnique).not.toHaveBeenCalled();
    expect(batchCreateChanges().map((change) => change.type)).toEqual([
      "PHYSICAL_COUNT",
    ]);

    releasePhysicalCount();
    const result = await reconcile;
    await webhook;

    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });
    // The webhook's delta ran AFTER the reconcile released the lock.
    expect(batchCreateChanges().map((change) => change.type)).toEqual([
      "PHYSICAL_COUNT",
      "ADJUSTMENT",
    ]);
    // ...and it really sent one: 7 (the watermark the reconcile just
    // committed) -> 6 available is a decrease of 1, so IN_STOCK -> SOLD by 1.
    expect(batchCreateChanges()[1]).toEqual({
      type: "ADJUSTMENT",
      adjustment: {
        from_state: "IN_STOCK",
        to_state: "SOLD",
        location_id: SQUARE_LOCATION_ID,
        catalog_object_id: "VAR1",
        quantity: "1",
        occurred_at: expect.any(String),
      },
    });
    // Watermarks land in the same order, so the webhook's newer value survives
    // instead of being clobbered by the reconcile's snapshot.
    expect(
      db.variantLink.update.mock.calls.map(
        (call: PrismaCallArgs) => call[0].data.lastSyncedQty,
      ),
    ).toEqual([7, 6]);
  });
});
