import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// See tests/inventory-sync-push.test.ts for why this is vi.hoisted rather
// than a plain const: the factory below references it directly (not inside a
// deferred inner closure), and vi.mock factories run before ordinary
// top-level statements execute.
const { squareFetchMock, adminGraphqlMock } = vi.hoisted(() => ({
  squareFetchMock: vi.fn(),
  adminGraphqlMock: vi.fn(),
}));
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});
// Only the recent-push absorption tests drive the forward push (which is
// what registers echo entries); it resolves its admin client itself.
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));

import prisma from "../app/db.server";
import {
  SquareApiError,
  SquareNotConnectedError,
} from "../app/.server/square/client";
import type {
  InventoryCountPayload,
  SquareInventoryCount,
} from "../app/.server/square/inventory";
import {
  applyShopifyLevelToSquare,
  invalidateSyncConfig,
  planShopifyToSquareAdjustment,
  pushSquareCountsToShopify,
  type InventoryLevelsUpdatePayload,
} from "../app/.server/shopify/inventory-sync";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const WEBHOOK_ID = "webhook-delivery-1";

const config = { shopifyLocationGid: SHOPIFY_LOCATION_GID };

const BATCH_CREATE = "/v2/inventory/changes/batch-create";
const COUNTS_RETRIEVE = "/v2/inventory/counts/batch-retrieve";

function inStockCount(
  variationId: string,
  quantity: number,
): SquareInventoryCount {
  return {
    catalog_object_id: variationId,
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: String(quantity),
  };
}

// Routes the Square client mock by path: the ledgered write (batch-create)
// throws `sendError` (the ambiguous/definitive outcome under test), and the
// P1-1.4 verification read (batch-retrieve) returns `counts` — or throws
// `readError` to model a failed read. Any count absent from `counts` reads as
// 0 IN_STOCK, exactly as Square omits zero counts.
function routeSquare(options: {
  sendError: unknown;
  counts?: SquareInventoryCount[];
  readError?: unknown;
}) {
  squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
    if (path === COUNTS_RETRIEVE) {
      if (options.readError !== undefined) throw options.readError;
      return { counts: options.counts ?? [] };
    }
    if (path === BATCH_CREATE) throw options.sendError;
    return {};
  });
}

function retrieveCallCount() {
  return squareFetchMock.mock.calls.filter(
    ([, path]) => path === COUNTS_RETRIEVE,
  ).length;
}

describe("planShopifyToSquareAdjustment", () => {
  it("returns null for a location other than the mapped Shopify location", () => {
    const result = planShopifyToSquareAdjustment(
      { available: 3, locationGid: "gid://shopify/Location/999" },
      config,
      { lastSyncedQty: 5, measurementPrecision: null },
    );
    expect(result).toBeNull();
  });

  it("stays inert when there's no baseline yet — unreviewed links sync nothing", () => {
    // Adoption was removed on purpose: an adopted base would arm the next
    // event to write stock the merchant never reviewed.
    const result = planShopifyToSquareAdjustment(
      { available: 3, locationGid: SHOPIFY_LOCATION_GID },
      config,
      { lastSyncedQty: null, measurementPrecision: null },
    );
    expect(result).toBeNull();
  });

  it("returns null on an echo — available equal to the watermark", () => {
    const result = planShopifyToSquareAdjustment(
      { available: 5, locationGid: SHOPIFY_LOCATION_GID },
      config,
      { lastSyncedQty: 5, measurementPrecision: null },
    );
    expect(result).toBeNull();
  });

  it("maps a decrease to an IN_STOCK -> SOLD adjustment with the absolute delta stringified", () => {
    const result = planShopifyToSquareAdjustment(
      { available: 3, locationGid: SHOPIFY_LOCATION_GID },
      config,
      { lastSyncedQty: 5, measurementPrecision: null },
    );
    expect(result).toEqual({
      delta: -2,
      fromState: "IN_STOCK",
      toState: "SOLD",
      quantity: "2",
    });
  });

  it("maps an increase to a NONE -> IN_STOCK adjustment", () => {
    const result = planShopifyToSquareAdjustment(
      { available: 9, locationGid: SHOPIFY_LOCATION_GID },
      config,
      { lastSyncedQty: 5, measurementPrecision: null },
    );
    expect(result).toEqual({
      delta: 4,
      fromState: "NONE",
      toState: "IN_STOCK",
      quantity: "4",
    });
  });

  it("rejects a baselined Square variation whose unit permits fractions", () => {
    const result = planShopifyToSquareAdjustment(
      { available: 3, locationGid: SHOPIFY_LOCATION_GID },
      config,
      { lastSyncedQty: 5, measurementPrecision: 3 },
    );
    expect(result).toBeNull();
  });
});

// -----------------------------------------------------------------------
// applyShopifyLevelToSquare — IO orchestration: config/location/null gates,
// the mutex-serialized re-read, the out-of-order delivery guard, and the
// Square write outcome branches.
// -----------------------------------------------------------------------

function payload(
  overrides: Partial<InventoryLevelsUpdatePayload> = {},
): InventoryLevelsUpdatePayload {
  return {
    inventory_item_id: 1,
    location_id: 1,
    available: 3,
    ...overrides,
  };
}

const INVENTORY_ITEM_GID = "gid://shopify/InventoryItem/1";

describe("applyShopifyLevelToSquare (IO)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    squareFetchMock.mockResolvedValue({});
    // The RECONCILING→VERIFIED transition on a read-proven landing is a guarded
    // updateMany that must match one row (default mock returns { count: 0 }).
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  });

  it("does nothing when sync is disabled", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );

    await applyShopifyLevelToSquare(SHOP, WEBHOOK_ID, payload());

    expect(db.variantLink.findFirst).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for a location other than the mapped one", async () => {
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ location_id: 999 }),
    );

    expect(db.variantLink.findFirst).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for an untracked item (available: null)", async () => {
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: null }),
    );

    expect(db.variantLink.findFirst).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when no VariantLink matches the inventory item", async () => {
    db.variantLink.findFirst.mockResolvedValue(null);

    await applyShopifyLevelToSquare(SHOP, WEBHOOK_ID, payload());

    expect(db.variantLink.findUnique).not.toHaveBeenCalled();
    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("bails when the link is tombstoned between the outer read and the mutex (P1-4.3)", async () => {
    // The outer findFirst matched an ACTIVE link; by the time this event won
    // the per-link mutex a verification sweep, a products/delete webhook or a
    // merchant disconnect had tombstoned it. The mock answers the way Postgres
    // does — the row still exists, it just no longer matches ACTIVE — so a
    // re-read that forgot the predicate would find it and push a Square
    // adjustment across a pairing that no longer exists.
    db.variantLink.findUnique.mockImplementation(
      async ({ where }: { where: { status?: string } }) =>
        where.status === "ACTIVE"
          ? null
          : {
              id: "link-1",
              squareVariationId: "VAR1",
              lastSyncedQty: 5,
              lastLevelEventAt: null,
            },
    );

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 7 }),
    );

    expect(db.variantLink.findUnique.mock.calls[0][0].where).toMatchObject({
      shop: SHOP,
      status: "ACTIVE",
    });
    // Skipped means skipped: nothing written to Square, no watermark advance,
    // and no SUCCESS SyncEvent for a link this path never touched.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).not.toHaveBeenCalled();
  });

  it("logs an ERROR and skips the write when Square inventory write scope isn't granted", async () => {
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ MERCHANT_PROFILE_READ",
    });

    await applyShopifyLevelToSquare(SHOP, WEBHOOK_ID, payload());

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
        variantLinkId: "link-1",
      }),
    });
  });

  it("stays fully inert when there's no baseline yet — no write, no adoption", async () => {
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: null,
      lastLevelEventAt: null,
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 7 }),
    );

    expect(squareFetchMock).not.toHaveBeenCalled();
    // No watermark adoption either: an adopted base would arm the next
    // Square count event to CAS-write stock the merchant never reviewed.
    expect(db.variantLink.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedQty: 7 }),
      }),
    );
  });

  it("does nothing on an echo (available equals the watermark)", async () => {
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 3,
      lastLevelEventAt: null,
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("clears the baseline and sends nothing when the Square unit became fraction-capable", async () => {
    db.squareVariation.findMany.mockResolvedValue([
      { squareVariationId: "VAR1", measurementPrecision: 3 },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: null, lastSyncedAt: null },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "CONFLICT",
        variantLinkId: "link-1",
        fromQty: 5,
        toQty: 3,
      }),
    });
  });

  it("writes the delta to Square with the webhook id as the idempotency key, then advances the watermark", async () => {
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(squareFetchMock).toHaveBeenCalledTimes(1);
    const [, path, init] = squareFetchMock.mock.calls[0];
    expect(path).toBe("/v2/inventory/changes/batch-create");
    const body = JSON.parse(init.body as string);
    expect(body.idempotency_key).toBe(WEBHOOK_ID);
    expect(body.changes[0].adjustment).toEqual(
      expect.objectContaining({
        from_state: "IN_STOCK",
        to_state: "SOLD",
        location_id: SQUARE_LOCATION_ID,
        catalog_object_id: "VAR1",
        quantity: "2",
      }),
    );

    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastSyncedQty: 3, lastSyncedAt: expect.any(Date) },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        fromQty: 5,
        toQty: 3,
        delta: -2,
      }),
    });
  });

  it("re-reads the link row under the mutex before computing the delta", async () => {
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(db.variantLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        // Identity-scoped: only an ACTIVE link may drive a Square write.
        where: {
          shop: SHOP,
          status: "ACTIVE",
          inventoryItemId: INVENTORY_ITEM_GID,
        },
      }),
    );
    expect(db.variantLink.findUnique).toHaveBeenCalledWith(
      // The re-read carries the identity predicate too, not just the id: the
      // outer read happened before the lock, so ACTIVE has to be re-asserted
      // once this event actually owns the grain.
      expect.objectContaining({
        where: { id: "link-1", shop: SHOP, status: "ACTIVE" },
      }),
    );
  });

  it("drops a delivery older than the newest processed level event", async () => {
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: new Date("2026-07-17T12:00:10Z"),
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 9, updated_at: "2026-07-17T12:00:05Z" }),
    );

    // A stale absolute level must produce no delta: 9 against watermark 5
    // would otherwise write a +4 phantom restock into Square.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("stamps the level event time on a processed delivery", async () => {
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3, updated_at: "2026-07-17T12:00:05Z" }),
    );

    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });
});

// -----------------------------------------------------------------------
// applyShopifyLevelToSquare — crash-after-success resume (to-do.md P1-1.5).
// A process that died AFTER Square confirmed the ADJUSTMENT but BEFORE the
// local watermark commit leaves an already-terminal ledger row. The next
// delivery of the SAME event (same webhook-id key) must COMPLETE the watermark
// commit FROM THE LEDGER without re-issuing the delta — a resend would
// double-apply once Square's own idempotency-key retention has lapsed.
// -----------------------------------------------------------------------
describe("applyShopifyLevelToSquare — crash-after-success resume (P1-1.5)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
    });
    // The watermark is STILL at the pre-write value: the commit was the step the
    // crash interrupted.
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
  });

  // A ledger row already resolved to `status`, carrying the ORIGINAL immutable
  // ADJUST verification (base = locked watermark 5, target = Shopify available 3)
  // and the intent fields the stable-intent guard checks.
  function terminalRow(status: string) {
    return {
      id: "op-1",
      provider: "SQUARE",
      direction: "SHOPIFY_TO_SQUARE",
      operation: "squareInventoryChangesBatchCreate",
      idempotencyKey: WEBHOOK_ID,
      sourceEventId: WEBHOOK_ID,
      shop: SHOP,
      variantLinkId: "link-1",
      requestBody: JSON.stringify({ idempotency_key: WEBHOOK_ID, changes: [] }),
      status,
      attempts: 1,
      verification: {
        authority: "ADJUST",
        items: [
          {
            variantLinkId: "link-1",
            inventoryItemId: "VAR1",
            locationId: SQUARE_LOCATION_ID,
            base: 5,
            target: 3,
          },
        ],
      },
      reconciliationResult: null,
    };
  }

  const batchCreateCalls = () =>
    squareFetchMock.mock.calls.filter(([, path]) => path === BATCH_CREATE);

  it("a terminal SUCCESS redelivery commits the watermark to the STORED target without re-sending", async () => {
    db.providerOperation.upsert.mockResolvedValue(terminalRow("SUCCESS"));

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    // No batch-create re-send: the durable SUCCESS row — not Square's idempotency
    // window — is what stops the delta being applied a second time.
    expect(batchCreateCalls()).toHaveLength(0);
    // A terminal row is NEVER reopened / re-attempted.
    expect(db.providerOperation.update).not.toHaveBeenCalled();
    // The interrupted watermark commit is completed to the STORED target (3),
    // not left stale at 5.
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastSyncedQty: 3, lastSyncedAt: expect.any(Date) },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        fromQty: 5,
        toQty: 3,
        delta: -2,
      }),
    });
  });

  it("a terminal VERIFIED redelivery also commits from the stored target with no re-send", async () => {
    db.providerOperation.upsert.mockResolvedValue(terminalRow("VERIFIED"));

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(batchCreateCalls()).toHaveLength(0);
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastSyncedQty: 3, lastSyncedAt: expect.any(Date) },
    });
  });

  // The resume is only legitimate while the watermark still equals the STORED
  // base this write moved Square FROM. commitPushSuccess (SQUARE_TO_SHOPIFY)
  // advances lastSyncedQty WITHOUT stamping lastLevelEventAt, so the sequence
  //   1. level event E (updated_at T1) → Square ADJUST 5→3 lands, ledger SUCCESS
  //   2. a NEWER Square count moves the same link's watermark to 9
  //      (lastLevelEventAt still T1 — the ordering guard is strictly-older, so a
  //      redelivery of E carrying T1 still passes it)
  //   3. Shopify redelivers E
  // reaching the terminal branch with a stored base of 5 against a live
  // watermark of 9. Committing the stored target (3) would REWIND 9 → 3, and the
  // next count/level event would compute a phantom +6 delta from that stale
  // value — precisely the corruption P1-1.5 exists to prevent.
  it("a terminal SUCCESS redelivery does NOT rewind a watermark a newer event already advanced", async () => {
    db.providerOperation.upsert.mockResolvedValue(terminalRow("SUCCESS"));
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 9, // moved on by a newer Square count since this write's base of 5
      lastLevelEventAt: new Date("2026-07-20T10:00:00.000Z"),
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3, updated_at: "2026-07-20T10:00:00.000Z" }),
    );

    expect(batchCreateCalls()).toHaveLength(0);
    // The stale stored target must NEVER be written over the newer watermark —
    // and no other quantity may be written either.
    expect(db.variantLink.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedQty: expect.anything() }),
      }),
    );
    // Refused loudly, and definitely not logged as a SUCCESS.
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "CONFLICT",
        variantLinkId: "link-1",
        fromQty: 9,
      }),
    });
    expect(db.syncEvent.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "SUCCESS" }),
    });
  });

  it("a terminal ERROR redelivery re-sends nothing and leaves the watermark untouched", async () => {
    db.providerOperation.upsert.mockResolvedValue(terminalRow("ERROR"));

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(batchCreateCalls()).toHaveLength(0);
    expect(db.providerOperation.update).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });
});

// -----------------------------------------------------------------------
// applyShopifyLevelToSquare — ambiguous-outcome verification (to-do.md
// P1-1.4). The deleted isSquareIdempotencyConflict treated an idempotency
// conflict as an assumed SUCCESS; the replacement classifies every
// non-clean, non-definitive outcome as AMBIGUOUS and RESOLVES it by reading
// Square's OWN IN_STOCK counts. For the live ADJUST here the immutable
// context is base = locked watermark (5), target = Shopify available.
//   actual === target        → VERIFIED landed  → SUCCESS, watermark advances
//   actual === base           → proven not-landed → ERROR, watermark untouched
//   mismatch / read failure   → RECONCILING       → ERROR, watermark untouched
// A DEFINITIVE rejection (auth / invalid-request 4xx, or no connection) never
// reads Square — nothing landed.
// -----------------------------------------------------------------------

// Square returns IDEMPOTENCY_KEY_REUSED as an INVALID_REQUEST_ERROR with HTTP
// 400 (not 409). The code — not the status — is what routes it to ambiguous.
const IDEMPOTENCY_REUSE = () =>
  new SquareApiError(400, {
    errors: [
      { category: "INVALID_REQUEST_ERROR", code: "IDEMPOTENCY_KEY_REUSED" },
    ],
  });
const SERVER_500 = () =>
  new SquareApiError(500, {
    errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" }],
  });

describe("applyShopifyLevelToSquare — ambiguous-outcome verification (P1-1.4)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    // RECONCILING→VERIFIED is a guarded updateMany that must match one row.
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  });

  const advancedTo = (qty: number) => ({
    where: { id: "link-1" },
    data: { lastSyncedQty: qty, lastSyncedAt: expect.any(Date) },
  });

  it("idempotency reuse + Square shows the TARGET → verified landed, watermark advances", async () => {
    routeSquare({
      sendError: IDEMPOTENCY_REUSE(),
      counts: [inStockCount("VAR1", 3)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).toHaveBeenCalledWith(advancedTo(3));
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
      }),
    });
  });

  it("idempotency reuse + Square shows the untouched BASE → proven not-landed, watermark untouched", async () => {
    routeSquare({
      sendError: IDEMPOTENCY_REUSE(),
      counts: [inStockCount("VAR1", 5)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });

  it("idempotency reuse + Square shows NEITHER base nor target → RECONCILING, watermark untouched", async () => {
    routeSquare({
      sendError: IDEMPOTENCY_REUSE(),
      counts: [inStockCount("VAR1", 4)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });

  it("idempotency reuse + the verification READ itself fails → RECONCILING, watermark untouched", async () => {
    routeSquare({
      sendError: IDEMPOTENCY_REUSE(),
      readError: new Error("counts read down"),
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });

  it("a 5xx / API_ERROR + Square shows the TARGET → verified landed, watermark advances", async () => {
    routeSquare({ sendError: SERVER_500(), counts: [inStockCount("VAR1", 3)] });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).toHaveBeenCalledWith(advancedTo(3));
  });

  it("a 5xx / API_ERROR + Square shows NEITHER → RECONCILING, watermark untouched", async () => {
    routeSquare({ sendError: SERVER_500(), counts: [inStockCount("VAR1", 4)] });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });

  it("a DEFINITIVE 4xx rejection never reads Square — nothing landed", async () => {
    routeSquare({
      sendError: new SquareApiError(404, {
        errors: [{ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND" }],
      }),
      // Would say TARGET if read — but a definitive rejection must NOT read.
      counts: [inStockCount("VAR1", 3)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(0);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  });

  it("a missing Square connection is DEFINITIVE — never reads, nothing landed", async () => {
    routeSquare({
      sendError: new SquareNotConnectedError(),
      counts: [inStockCount("VAR1", 3)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(0);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("a thrown network timeout + Square shows the TARGET → verified landed, watermark advances", async () => {
    routeSquare({
      sendError: new Error("ETIMEDOUT"),
      counts: [inStockCount("VAR1", 3)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).toHaveBeenCalledWith(advancedTo(3));
  });

  it("a thrown network timeout + Square shows NEITHER → RECONCILING, watermark untouched", async () => {
    routeSquare({
      sendError: new Error("ETIMEDOUT"),
      counts: [inStockCount("VAR1", 4)],
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("an UNKNOWN / undocumented code is AMBIGUOUS — it reads Square rather than assuming rejected", async () => {
    routeSquare({
      sendError: new SquareApiError(418, {
        errors: [{ category: "TEAPOT_ERROR", code: "IM_A_TEAPOT" }],
      }),
      counts: [inStockCount("VAR1", 4)], // mismatch → RECONCILING
    });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    // The distinguishing signal from a definitive rejection: it DID read Square.
    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("target ZERO with an ABSENT Square count reads as 0 → verified landed, watermark advances to 0", async () => {
    // available 0 over watermark 5 → base 5, target 0. Square omits zero
    // counts, so an absent VAR1 must read as 0 IN_STOCK — the target.
    routeSquare({ sendError: SERVER_500(), counts: [] });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 0 }),
    );

    expect(retrieveCallCount()).toBe(1);
    expect(db.variantLink.update).toHaveBeenCalledWith(advancedTo(0));
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        toQty: 0,
      }),
    });
  });
});

// -----------------------------------------------------------------------
// applyShopifyLevelToSquare — stored-verification IDENTITY binding (P1-1.4).
// Before ANY provider IO the STORED context must describe THIS write exactly:
// authority ADJUST, one item, and the item's link/variation/location equal to
// the event's target. Only base/target may differ (a replay uses stored
// values). A mismatch FAILS CLOSED — zero squareFetch (no send, no verify read)
// and zero local commit. Injected by overriding the ledger begin's stored row.
// -----------------------------------------------------------------------

describe("applyShopifyLevelToSquare — stored verification identity binding (P1-1.4)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    // A clean send would resolve — but a fail-closed projection must NEVER reach
    // it. If squareFetch is called at all, the binding leaked.
    squareFetchMock.mockResolvedValue({});
    // The resumable begin's attempt claim is a status-guarded updateMany that
    // must match one row to SEND (default mock returns { count: 0 }).
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  });

  // Force the ledger begin to return a row carrying `verification` (echoing the
  // caller's other create fields so the stable-intent guard still passes).
  function storeVerification(verification: unknown) {
    db.providerOperation.upsert.mockImplementationOnce(
      async (args: PrismaCallArgs) => ({
        ...args.create,
        verification,
      }),
    );
  }

  const correctItem = {
    variantLinkId: "link-1",
    inventoryItemId: "VAR1",
    locationId: SQUARE_LOCATION_ID,
    base: 5,
    target: 3,
  };

  function expectFailedClosed() {
    // Zero provider IO (neither the send nor the verify read) and zero commit.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "ERROR",
      }),
    });
  }

  // One row per way the STORED verification can fail to describe the write the
  // caller is about to make. A table rather than five near-identical blocks so
  // the covered identity fields are enumerable: an identity field the guard
  // checks with no row here is an unchecked field, visibly.
  it.each([
    [
      "WRONG authority (RECONCILE_SET, not ADJUST)",
      { authority: "RECONCILE_SET", items: [correctItem] },
    ],
    [
      "WRONG item count (two items for a single-link write)",
      {
        authority: "ADJUST",
        items: [
          correctItem,
          { ...correctItem, variantLinkId: "link-2", inventoryItemId: "VAR2" },
        ],
      },
    ],
    [
      "WRONG variantLinkId",
      {
        authority: "ADJUST",
        items: [{ ...correctItem, variantLinkId: "link-OTHER" }],
      },
    ],
    [
      "WRONG Square variation id",
      {
        authority: "ADJUST",
        items: [{ ...correctItem, inventoryItemId: "VAR-OTHER" }],
      },
    ],
    [
      "WRONG Square location id",
      {
        authority: "ADJUST",
        items: [{ ...correctItem, locationId: "LOC-OTHER" }],
      },
    ],
  ])("fails closed on %s", async (_case, verification) => {
    storeVerification(verification);
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );
    expectFailedClosed();
  });

  it("PROCEEDS when identity matches even though base/target differ from the live rebuild", async () => {
    // The replay contract: identity binds, quantities do not. Stored base/target
    // (99/42) differ from the live rebuild (5/3), yet the send proceeds and the
    // clean success commits the STORED target (42).
    storeVerification({
      authority: "ADJUST",
      items: [{ ...correctItem, base: 99, target: 42 }],
    });
    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ available: 3 }),
    );

    expect(squareFetchMock).toHaveBeenCalledTimes(1); // the send happened
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastSyncedQty: 42, lastSyncedAt: expect.any(Date) },
    });
  });
});

// -----------------------------------------------------------------------
// Recent-push echo absorption — the registry entries a forward push
// registers, consumed by the Shopify level webhook path. Registered through
// the real push (not a test seam), so these also pin the register-before-
// mutation ordering. Distinct link ids per test: the registry is module
// state and entries survive vi.resetAllMocks.
// -----------------------------------------------------------------------

describe("recent-push echo absorption", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes:
        "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    adminGraphqlMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: { inventorySetQuantities: { userErrors: [] } },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    );
    squareFetchMock.mockResolvedValue({});
    // The forward SET push these tests drive now runs through the durable
    // @idempotent runner (B2b-2); its guarded begin/transition updateMany writes
    // must match one row for the push to send + commit.
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  });

  // Runs a real forward push (watermark 5 -> pushed 9), which registers the
  // echo entry with base 5 and quantity 9.
  async function pushNineOverFive(
    linkId: string,
    variationId: string,
    itemNum: number,
  ) {
    db.variantLink.findMany.mockResolvedValueOnce([
      {
        id: linkId,
        squareVariationId: variationId,
        inventoryItemId: `gid://shopify/InventoryItem/${itemNum}`,
        lastSyncedQty: 5,
      },
    ]);
    const counts: InventoryCountPayload[] = [
      {
        catalog_object_id: variationId,
        catalog_object_type: "ITEM_VARIATION",
        state: "IN_STOCK",
        location_id: SQUARE_LOCATION_ID,
        quantity: "9",
      },
    ];
    await pushSquareCountsToShopify(SHOP, counts);
  }

  it("absorbs our own push's echo before the watermark commit, adopting under the staging-base guard", async () => {
    await pushNineOverFive("link-echo-1", "VARE1", 41);

    // The echo arrives while the watermark still shows the staging base:
    // the push's commit hasn't landed from this event's point of view.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-echo-1",
      squareVariationId: "VARE1",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-echo-1",
      squareVariationId: "VARE1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 41,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
    );

    // No Square write — the change came FROM Square — and the adopt carries
    // the base guard so it can only advance the watermark it was staged on.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-echo-1", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 9,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  it("does not rewind a watermark another path advanced while the echo was in flight", async () => {
    await pushNineOverFive("link-echo-2", "VARE2", 42);

    // A web sale's delta committed watermark 7 while our echo waited. The
    // echo still matches the registered quantity 9, but adopting it would
    // rewind 7 -> 9 and replay the sale's delta into Square on the next
    // event; the base guard (5) must refuse.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-echo-2",
      squareVariationId: "VARE2",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-echo-2",
      squareVariationId: "VARE2",
      lastSyncedQty: 7,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 0 });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 42,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
    );

    // Absorbed without a Square write, without adopting, and the delivery
    // is still stamped so older events keep getting dropped.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "link-echo-2", lastSyncedQty: 5 },
      }),
    );
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-echo-2" },
      data: { lastLevelEventAt: new Date("2026-07-17T12:00:05Z") },
    });
  });

  // A forward SET count for the given link at watermark 5 -> pushed 9, whose
  // mutation resolves via `mockGraphql` (ambiguous throw vs definitive userError)
  // rather than the clean default. Registers the echo (base 5, quantity 9) before
  // classifying the outcome.
  async function forwardPushWith(
    linkId: string,
    variationId: string,
    itemNum: number,
    mockGraphql: () => void,
  ) {
    db.variantLink.findMany.mockResolvedValueOnce([
      {
        id: linkId,
        squareVariationId: variationId,
        inventoryItemId: `gid://shopify/InventoryItem/${itemNum}`,
        lastSyncedQty: 5,
      },
    ]);
    mockGraphql();
    await pushSquareCountsToShopify(SHOP, [
      {
        catalog_object_id: variationId,
        catalog_object_type: "ITEM_VARIATION",
        state: "IN_STOCK",
        location_id: SQUARE_LOCATION_ID,
        quantity: "9",
      },
    ]);
  }

  it("an AMBIGUOUS forward SET keeps its echo registration → the echo absorbs, no Square write, watermark adopts the target", async () => {
    // RECONCILING: the mutation was sent but the outcome is unknown, so the write
    // MAY have landed. The watermark stays at the base (5), but the echo
    // registration MUST be kept so Shopify's inventory_levels/update echo is
    // absorbed instead of replayed into Square.
    await forwardPushWith("link-amb", "VARA", 51, () =>
      adminGraphqlMock.mockRejectedValue(new Error("ETIMEDOUT")),
    );

    db.variantLink.findFirst.mockResolvedValue({
      id: "link-amb",
      squareVariationId: "VARA",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-amb",
      squareVariationId: "VARA",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 51,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
    );

    // The kept registration absorbs the echo: NO reverse Square write, and the
    // watermark adopts the target (9) under the staging-base (5) guard.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-amb", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 9,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  it("a DEFINITIVE-ERROR forward SET removes its echo registration → the later same-value webhook writes to Square", async () => {
    // A definitive userError means nothing landed: the echo registration is
    // removed, so a later Shopify webhook reporting the same value is a REAL
    // reverse change (our write never happened) and must reach Square.
    await forwardPushWith("link-def", "VARD", 52, () =>
      adminGraphqlMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            data: {
              inventorySetQuantities: {
                userErrors: [
                  {
                    code: "INVALID_INVENTORY_ITEM",
                    field: ["input"],
                    message: "bad",
                  },
                ],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    db.variantLink.findFirst.mockResolvedValue({
      id: "link-def",
      squareVariationId: "VARD",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-def",
      squareVariationId: "VARD",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    squareFetchMock.mockResolvedValue({});

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 52,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
    );

    // No registered echo → the change is written to Square as a real delta.
    expect(squareFetchMock).toHaveBeenCalledTimes(1);
  });

  it("absorbs a queued echo from the durable ledger using receipt time after the in-memory TTL", async () => {
    const receivedAt = new Date("2026-07-17T12:00:10Z");
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-durable-echo",
      squareVariationId: "VARDUR",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-durable-echo",
      squareVariationId: "VARDUR",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findMany.mockResolvedValue([
      {
        operation: "inventorySetQuantities",
        requestBody: "{}",
        verification: {
          authority: "SET",
          items: [
            {
              variantLinkId: "link-durable-echo",
              inventoryItemId: "gid://shopify/InventoryItem/61",
              locationId: SHOPIFY_LOCATION_GID,
              base: 5,
              target: 9,
            },
          ],
        },
      },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 61,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
      receivedAt,
    );

    expect(db.providerOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lastAttemptAt: {
            gte: new Date("2026-07-17T11:59:10Z"),
            lte: receivedAt,
          },
        }),
      }),
    );
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-durable-echo", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 9,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  it("recovers an ADJUST echo's watermark base from the durable request", async () => {
    const receivedAt = new Date("2026-07-17T12:00:10Z");
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-durable-adjust",
      squareVariationId: "VARADJ",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-durable-adjust",
      squareVariationId: "VARADJ",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findMany.mockResolvedValue([
      {
        operation: "inventoryAdjustQuantities",
        requestBody: JSON.stringify({
          key: "adjust-key",
          input: {
            changes: [
              {
                delta: 4,
                inventoryItemId: "gid://shopify/InventoryItem/62",
                locationId: SHOPIFY_LOCATION_GID,
              },
            ],
          },
        }),
        verification: {
          authority: "ADJUST",
          items: [
            {
              variantLinkId: "link-durable-adjust",
              inventoryItemId: "gid://shopify/InventoryItem/62",
              locationId: SHOPIFY_LOCATION_GID,
              base: null,
              target: 9,
            },
          ],
        },
      },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({ inventory_item_id: 62, available: 9 }),
      receivedAt,
    );

    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-durable-adjust", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 9,
        lastSyncedAt: expect.any(Date),
      },
    });
  });

  // A ledger row is only OUR echo if it was staged against the value this link
  // is sitting on NOW. One staged against 5 while the watermark has since moved
  // to 10 describes a superseded write, and matching it on the target alone
  // swallows a REAL Shopify change: the caller absorbs the webhook even when the
  // base-guarded CAS that follows matches no row.
  it("does NOT absorb a durable echo staged against a stale base — the real change still reaches Square", async () => {
    const receivedAt = new Date("2026-07-17T12:00:10Z");
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-stale-base",
      squareVariationId: "VARSTALE",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-stale-base",
      squareVariationId: "VARSTALE",
      lastSyncedQty: 10,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findMany.mockResolvedValue([
      {
        operation: "inventorySetQuantities",
        requestBody: "{}",
        verification: {
          authority: "SET",
          items: [
            {
              variantLinkId: "link-stale-base",
              inventoryItemId: "gid://shopify/InventoryItem/63",
              locationId: SHOPIFY_LOCATION_GID,
              // Same target as this webhook, but staged a watermark ago.
              base: 5,
              target: 9,
            },
          ],
        },
      },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 63,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
      receivedAt,
    );

    expect(
      squareFetchMock.mock.calls.filter(([, path]) => path === BATCH_CREATE),
    ).toHaveLength(1);
    // -1 off the LIVE watermark (10), not the stale ledger base (5): the
    // merchant's real Shopify decrement, computed where it should be.
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        variantLinkId: "link-stale-base",
        fromQty: 10,
        toQty: 9,
        delta: -1,
      }),
    });
  });

  // A RECONCILE_SET stores base null BY CONTRACT (a reconcile asserts truth,
  // it isn't staged against a watermark), so the stale-base fence above can
  // never describe it. The hazardous case: the reconcile wrote Shopify but
  // crashed before committing the watermark, so its echo arrives while the
  // link still holds the OLD value. Requiring null === watermark would reject
  // the genuine echo and re-adjust the AUTHORITY by the phantom delta
  // (watermark 5, reconcile set 9 → Square 9 moved to 13).
  it("absorbs a crashed reconcile's RECONCILE_SET echo and completes the lost watermark commit", async () => {
    const receivedAt = new Date("2026-07-17T12:00:10Z");
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-reconcile-echo",
      squareVariationId: "VARREC",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-reconcile-echo",
      squareVariationId: "VARREC",
      // The commit the crash lost: the reconcile asserted 9, this still says 5.
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findMany.mockResolvedValue([
      {
        operation: "inventorySetQuantities",
        requestBody: "{}",
        verification: {
          authority: "RECONCILE_SET",
          items: [
            {
              variantLinkId: "link-reconcile-echo",
              inventoryItemId: "gid://shopify/InventoryItem/64",
              locationId: SHOPIFY_LOCATION_GID,
              base: null,
              target: 9,
            },
          ],
        },
      },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 64,
        available: 9,
        updated_at: "2026-07-17T12:00:05Z",
      }),
      receivedAt,
    );

    // Absorbed: no write reaches Square — the value CAME from Square.
    expect(squareFetchMock).not.toHaveBeenCalled();
    // The adopt is guarded on the LIVE watermark (the value read under the
    // link lock), so it completes the reconcile's lost commit without being
    // able to rewind a watermark another path advanced meanwhile.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-reconcile-echo", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 9,
        lastSyncedAt: expect.any(Date),
        lastLevelEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  // The reconcile fence is the TARGET equality: an old RECONCILE_SET whose
  // asserted value differs from this webhook's level describes some earlier
  // assert, not this change — a real merchant edit must still reach Square.
  it("does NOT absorb a RECONCILE_SET whose target differs from the webhook's level", async () => {
    const receivedAt = new Date("2026-07-17T12:00:10Z");
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-reconcile-stale",
      squareVariationId: "VARRECS",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-reconcile-stale",
      squareVariationId: "VARRECS",
      lastSyncedQty: 9,
      lastLevelEventAt: null,
    });
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    db.providerOperation.findMany.mockResolvedValue([
      {
        operation: "inventorySetQuantities",
        requestBody: "{}",
        verification: {
          authority: "RECONCILE_SET",
          items: [
            {
              variantLinkId: "link-reconcile-stale",
              inventoryItemId: "gid://shopify/InventoryItem/65",
              locationId: SHOPIFY_LOCATION_GID,
              base: null,
              // The reconcile asserted 9; the merchant has since sold down to 7.
              target: 9,
            },
          ],
        },
      },
    ]);

    await applyShopifyLevelToSquare(
      SHOP,
      WEBHOOK_ID,
      payload({
        inventory_item_id: 65,
        available: 7,
        updated_at: "2026-07-17T12:00:05Z",
      }),
      receivedAt,
    );

    // The real -2 movement reaches Square off the live watermark.
    expect(
      squareFetchMock.mock.calls.filter(([, path]) => path === BATCH_CREATE),
    ).toHaveLength(1);
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        variantLinkId: "link-reconcile-stale",
        fromQty: 9,
        toQty: 7,
        delta: -2,
      }),
    });
  });
});
