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
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import {
  adjustmentIdempotencyKey,
  applyShopifyLevelToSquare,
  applySquareCountsToShopify,
  invalidateSyncConfig,
  planSquareToShopifyAdjustment,
  sweepExpiredDedupState,
} from "../app/.server/shopify/inventory-sync";
import {
  shopSettingsRow as baseShopSettingsRow,
  type ShopSettingsRow,
} from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const EVENT_ID = "square-event-1";

const config = { squareLocationId: SQUARE_LOCATION_ID };

function count(
  overrides: Partial<InventoryCountPayload> = {},
): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    state: "IN_STOCK",
    location_id: SQUARE_LOCATION_ID,
    quantity: "3",
    calculated_at: "2026-07-17T12:00:05Z",
    ...overrides,
  };
}

describe("planSquareToShopifyAdjustment", () => {
  it("ignores per-state entries that aren't IN_STOCK", () => {
    expect(
      planSquareToShopifyAdjustment(count({ state: "SOLD" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("ignores a count for another location", () => {
    expect(
      planSquareToShopifyAdjustment(count({ location_id: "LOC9" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("ignores a non-numeric quantity", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "wat" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("stays inert when there's no baseline yet — unreviewed links sync nothing", () => {
    // A null watermark means no reviewed baseline covers this link; only a
    // Review-and-sync reconcile (or a seeded import) may establish one.
    expect(
      planSquareToShopifyAdjustment(count(), config, { lastSyncedQty: null, measurementPrecision: null }),
    ).toBeNull();
  });

  it("returns null on an echo — count equal to the watermark", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "5" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("computes a negative delta for a POS sale", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "3" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toEqual({ delta: -2, desired: 3 });
  });

  it("computes a positive delta for a restock", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "9" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toEqual({ delta: 4, desired: 9 });
  });

  it("refuses a fractional count instead of rounding it into a delta (P1-5.2)", () => {
    // 4.6 against watermark 3 would once have rounded to 5 and fabricated a +2
    // delta into Shopify. It must now stay inert — a weighted count Shopify's
    // integer stock can't hold is never synced.
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "4.6" }), config, {
        lastSyncedQty: 3,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("refuses a whole count whose unit permits fractions (P1-5.1 precision signal)", () => {
    // Count 9 against watermark 5 is a clean +4 delta, but the unit allows two
    // decimals — the reconcile preview already classifies this variation
    // unsupported, so the live delta path must not keep syncing it either.
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "9" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: 2,
      }),
    ).toBeNull();
  });

  it("still computes a delta when the unit is whole-only (precision 0)", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "9" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: 0,
      }),
    ).toEqual({ delta: 4, desired: 9 });
  });

  it("refuses a two-tenths fractional count (2.4)", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "2.4" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("refuses a five-decimal fractional count", () => {
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "3.00001" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toBeNull();
  });

  it("clamps a negative (noisy) integral count and still computes a delta", () => {
    // Negative noise is integral: clamped to zero, delta 0 - 5 = -5.
    expect(
      planSquareToShopifyAdjustment(count({ quantity: "-2" }), config, {
        lastSyncedQty: 5,
        measurementPrecision: null,
      }),
    ).toEqual({ delta: -5, desired: 0 });
  });
});

describe("adjustmentIdempotencyKey", () => {
  it("is deterministic — a redelivery derives the exact same key", () => {
    expect(adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1")).toBe(
      adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1"),
    );
  });

  it("differs per shop, variation, and event", () => {
    const key = adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1");
    expect(adjustmentIdempotencyKey("shop-b.myshopify.com", EVENT_ID, "VAR1")).not.toBe(
      key,
    );
    expect(adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR2")).not.toBe(key);
    expect(adjustmentIdempotencyKey(SHOP, "square-event-2", "VAR1")).not.toBe(key);
  });

  it("produces a well-formed UUID (Shopify's @idempotent example format)", () => {
    expect(adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

// NOTE (B2b-3): isShopifyIdempotentReplay is gone. The delta path no longer
// infers "an earlier attempt landed" from a userError's code/message substring —
// the durable runner classifies userErrors by CODE only and proves a landed prior
// attempt with a verify read. Its replacement coverage lives in
// tests/idempotent-inventory-runner.test.ts (PREVIOUS_ATTEMPT_FAILED verify +
// successor) and the production-caller cases in
// tests/inventory-sync-adjust-idempotent.test.ts.

// -----------------------------------------------------------------------
// applySquareCountsToShopify (IO) — the mutex-held delta flow: gates,
// ordering guard, echo absorption, idempotency, and watermark advances.
// -----------------------------------------------------------------------

/** A SHOPIFY-authoritative shop: the direction under test in this file is
 *  the one that pushes a Shopify level onto Square. */
function shopSettingsRow(overrides: Partial<ShopSettingsRow> = {}): ShopSettingsRow {
  return baseShopSettingsRow({ inventoryAuthority: "SHOPIFY", ...overrides });
}

function adjustSuccess(): Response {
  return jsonResponse({ data: { inventoryAdjustQuantities: { userErrors: [] } } });
}

function linkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    lastSyncedQty: 5,
    lastCountEventAt: null,
    ...overrides,
  };
}

function adjustCallsOf(mock: typeof adminGraphqlMock) {
  return mock.mock.calls.filter(([query]) =>
    (query as string).includes("QuadruInventoryAdjustQuantities"),
  );
}

describe("applySquareCountsToShopify (IO)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({
      scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
    });
    db.variantLink.findMany.mockResolvedValue([linkRow()]);
    db.variantLink.findUnique.mockResolvedValue(linkRow());
    adminGraphqlMock.mockImplementation(async () => adjustSuccess());
    squareFetchMock.mockResolvedValue({});
    // The ADJUST path now runs through the durable @idempotent runner (B2b-3);
    // its guarded begin-claim and status transitions are conditional updateMany
    // writes that must match one row (default mock returns { count: 0 }).
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  });

  it("does nothing under SQUARE authority — count events are the absolute push's input there", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SQUARE" }),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count()]);

    expect(db.variantLink.findMany).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
  });

  it("applies the delta with the event-derived idempotency key and an explicit null changeFromQuantity, then advances the watermark", async () => {
    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    const adjustCalls = adjustCallsOf(adminGraphqlMock);
    expect(adjustCalls).toHaveLength(1);
    const [, options] = adjustCalls[0];
    expect(options.variables.key).toBe(
      adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1"),
    );
    expect(options.variables.input).toEqual({
      name: "available",
      reason: "correction",
      changes: [
        {
          delta: -2,
          inventoryItemId: "gid://shopify/InventoryItem/1",
          locationId: SHOPIFY_LOCATION_GID,
          // 2026-07 requires the field to be PRESENT even when null.
          changeFromQuantity: null,
        },
      ],
    });

    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastCountEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "SUCCESS",
        fromQty: 5,
        toQty: 3,
        delta: -2,
      }),
    });
  });

  it("scopes the same Square event and variation to each Shopify shop", async () => {
    const otherShop = "shop-b.myshopify.com";
    invalidateSyncConfig(otherShop);

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count()]);
    await applySquareCountsToShopify(otherShop, EVENT_ID, [count()]);

    const adjustCalls = adjustCallsOf(adminGraphqlMock);
    expect(adjustCalls).toHaveLength(2);
    expect(adjustCalls[0][1].variables.key).toBe(
      adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1"),
    );
    expect(adjustCalls[1][1].variables.key).toBe(
      adjustmentIdempotencyKey(otherShop, EVENT_ID, "VAR1"),
    );
    expect(adjustCalls[1][1].variables.key).not.toBe(
      adjustCalls[0][1].variables.key,
    );
  });

  it("drops a count older than the newest processed count event", async () => {
    db.variantLink.findUnique.mockResolvedValue(
      linkRow({ lastCountEventAt: new Date("2026-07-17T12:00:10Z") }),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ quantity: "9", calculated_at: "2026-07-17T12:00:05Z" }),
    ]);

    // A stale count must produce no delta: 9 against watermark 5 would
    // otherwise write a +4 phantom restock into Shopify.
    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("bails when the link is tombstoned between the outer read and the mutex (P1-4.3)", async () => {
    // The link set was selected ACTIVE before the lock; by the time this count
    // won the mutex a verification sweep, a products/delete webhook or a
    // merchant disconnect had tombstoned the row. The mock answers the way
    // Postgres does — the row is still there, it just no longer matches the
    // ACTIVE predicate — so a re-read that forgot the predicate would find it
    // and mint a Shopify adjustment across a pairing that no longer exists.
    db.variantLink.findUnique.mockImplementation(
      async ({ where }: { where: { status?: string } }) =>
        where.status === "ACTIVE" ? null : linkRow(),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(db.variantLink.findUnique.mock.calls[0][0].where).toMatchObject({
      shop: SHOP,
      status: "ACTIVE",
    });
    // Skipped means skipped: no adjustment, no watermark advance, and no
    // SUCCESS SyncEvent claiming a link this path never touched.
    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).not.toHaveBeenCalled();
  });

  it("stamps but writes nothing on an echo — count equal to the watermark", async () => {
    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "5" })]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastCountEventAt: new Date("2026-07-17T12:00:05Z") },
    });
  });

  it("refuses a fractional count: no adjust, stamps the event, logs CONFLICT (P1-5.2)", async () => {
    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "2.4" })]);

    // No Shopify write and the watermark quantity is untouched — a fractional
    // count is never rounded into a delta, nor adopted as a rounded watermark.
    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastCountEventAt: new Date("2026-07-17T12:00:05Z") },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
        variantLinkId: "link-1",
      }),
    });
  });

  it("stays fully inert when there's no baseline — no adjust, no adoption", async () => {
    db.variantLink.findUnique.mockResolvedValue(linkRow({ lastSyncedQty: null, measurementPrecision: null }));

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "7" })]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedQty: 7 }),
      }),
    );
  });

  it("does NOT infer success from a message substring — an undocumented code fails closed as INCONSISTENT, no watermark", async () => {
    // The old substring heuristic treated any code/message containing "idempoten"
    // as a landed replay → SUCCESS. That is exactly the bug B2b-3 removes: an
    // undocumented code (here a bare "INVALID", regardless of message text) now
    // fails CLOSED as INCONSISTENT — no watermark, no fabricated success.
    adminGraphqlMock.mockImplementation(async () =>
      jsonResponse({
        data: {
          inventoryAdjustQuantities: {
            userErrors: [
              { code: "INVALID", message: "idempotency key already used" },
            ],
          },
        },
      }),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "ERROR",
      }),
    });
  });

  it("logs an ERROR and leaves the watermark and stamp untouched on a real userError", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      jsonResponse({
        data: {
          inventoryAdjustQuantities: {
            userErrors: [{ code: "INVALID_QUANTITY", message: "nope" }],
          },
        },
      }),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "ERROR",
      }),
    });
  });

  it("retries a transport failure once with the SAME key — a fresh key could double-apply", async () => {
    adminGraphqlMock
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockImplementation(async () => adjustSuccess());

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    const adjustCalls = adjustCallsOf(adminGraphqlMock);
    expect(adjustCalls).toHaveLength(2);
    const expectedKey = adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1");
    expect(adjustCalls[0][1].variables.key).toBe(expectedKey);
    expect(adjustCalls[1][1].variables.key).toBe(expectedKey);
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastSyncedQty: 3 }),
      }),
    );
  });

  it("keeps only the newest calculated_at when one event carries several counts for a link", async () => {
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ quantity: "9", calculated_at: "2026-07-17T12:00:09Z" }),
      count({ quantity: "3", calculated_at: "2026-07-17T12:00:01Z" }),
    ]);

    const adjustCalls = adjustCallsOf(adminGraphqlMock);
    expect(adjustCalls).toHaveLength(1);
    expect(adjustCalls[0][1].variables.input.changes[0].delta).toBe(4);
  });

  it("absorbs the echo of our own Square write registered by the shared reverse path", async () => {
    // Under SHOPIFY authority, applyShopifyLevelToSquare registers its
    // expected Square count before the ADJUSTMENT lands, so the returning
    // count event must be absorbed here instead of replaying as a delta.
    // Distinct ids: the registry is module state, and this file's other
    // tests register SHOPIFY-side entries for link-1 that would absorb the
    // reverse-path webhook below.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-abs-1",
      squareVariationId: "VARA1",
    });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-abs-1",
      squareVariationId: "VARA1",
      inventoryItemId: "gid://shopify/InventoryItem/71",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
      lastCountEventAt: null,
    });
    await applyShopifyLevelToSquare(SHOP, "webhook-delivery-9", {
      inventory_item_id: 71,
      location_id: 1,
      available: 3,
    });
    expect(squareFetchMock).toHaveBeenCalledTimes(1); // the ADJUSTMENT landed

    // The echo count event arrives before the watermark commit is visible.
    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-abs-1",
        squareVariationId: "VARA1",
        inventoryItemId: "gid://shopify/InventoryItem/71",
      }),
    ]);
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VARA1", quantity: "3" }),
    ]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-abs-1", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastCountEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  // A row satisfying BOTH the reverse path's findUnique (lastLevelEventAt) and
  // the count consumer's findUnique (inventoryItemId, lastCountEventAt).
  function reverseThenConsumerRow(
    id: string,
    variationId: string,
    itemNum: number,
  ) {
    return {
      id,
      squareVariationId: variationId,
      inventoryItemId: `gid://shopify/InventoryItem/${itemNum}`,
      lastSyncedQty: 5,
      lastLevelEventAt: null,
      lastCountEventAt: null,
    };
  }

  it("an AMBIGUOUS reverse write KEEPS its SQUARE echo → the returning count is absorbed, not replayed", async () => {
    // Under SHOPIFY authority applyShopifyLevelToSquare registers the expected
    // Square count BEFORE the reverse ADJUSTMENT. The send is ambiguous (a 5xx
    // whose verification read proves NEITHER base nor target), so the write MAY
    // have landed — the registration MUST be kept (to-do.md P1-1.4), or the
    // returning count echo would replay here as a phantom delta into Shopify.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-eamb",
      squareVariationId: "VAREAMB",
    });
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-eamb", "VAREAMB", 81),
    );
    squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
      // Verification read: absent count → 0, neither base(5) nor target(3) → RECONCILING.
      if (path === "/v2/inventory/counts/batch-retrieve") return { counts: [] };
      if (path === "/v2/inventory/changes/batch-create") {
        throw new SquareApiError(500, {
          errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" }],
        });
      }
      return {};
    });

    await applyShopifyLevelToSquare(SHOP, "webhook-eamb", {
      inventory_item_id: 81,
      location_id: 1,
      available: 3,
    });

    // The returning echo count arrives; the KEPT registration absorbs it.
    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-eamb",
        squareVariationId: "VAREAMB",
        inventoryItemId: "gid://shopify/InventoryItem/81",
      }),
    ]);
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VAREAMB", quantity: "3" }),
    ]);

    // Absorbed: no Shopify adjust, and the watermark adopts under the base guard.
    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-eamb", lastSyncedQty: 5 },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastCountEventAt: new Date("2026-07-17T12:00:05Z"),
      },
    });
  });

  it("a DEFINITIVELY-rejected reverse write CLEARS its SQUARE echo → the returning count writes through", async () => {
    // A documented non-reuse 4xx rejection means nothing landed: the
    // registration is cleared, so the same returning count is a REAL reverse
    // change (our write never happened) and must reach Shopify as a delta.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-erej",
      squareVariationId: "VARERJ",
    });
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-erej", "VARERJ", 82),
    );
    squareFetchMock.mockImplementation(async (_shop: string, path: string) => {
      if (path === "/v2/inventory/changes/batch-create") {
        throw new SquareApiError(404, {
          errors: [{ category: "INVALID_REQUEST_ERROR", code: "NOT_FOUND" }],
        });
      }
      return {};
    });

    await applyShopifyLevelToSquare(SHOP, "webhook-erej", {
      inventory_item_id: 82,
      location_id: 1,
      available: 3,
    });

    // Registration cleared → the same count is a real reverse change and adjusts.
    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-erej",
        squareVariationId: "VARERJ",
        inventoryItemId: "gid://shopify/InventoryItem/82",
      }),
    ]);
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-erej", "VARERJ", 82),
    );
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VARERJ", quantity: "3" }),
    ]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(1);
  });

  it("a reverse write whose STORED verification identity mismatches fails closed → no send AND no echo registered", async () => {
    // The stored verification names a DIFFERENT Square variation than this write,
    // so the projector fails closed BEFORE the send and BEFORE registering any
    // echo (to-do.md P1-1.4). Proof of zero echo: a subsequent count for the
    // ORIGINAL variation is a REAL change that writes through — nothing to absorb.
    db.variantLink.findFirst.mockResolvedValue({ id: "link-bind", squareVariationId: "VARBIND" });
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-bind", "VARBIND", 91),
    );
    db.providerOperation.upsert.mockImplementationOnce(async (args: PrismaCallArgs) => ({
      ...args.create,
      // Wrong variation id (VAR-WRONG ≠ VARBIND) → identity mismatch.
      verification: {
        authority: "ADJUST",
        items: [
          {
            variantLinkId: "link-bind",
            inventoryItemId: "VAR-WRONG",
            locationId: SQUARE_LOCATION_ID,
            base: 5,
            target: 3,
          },
        ],
      },
    }));

    await applyShopifyLevelToSquare(SHOP, "webhook-bind", {
      inventory_item_id: 91,
      location_id: 1,
      available: 3,
    });

    // Fail closed: nothing was sent to Square.
    expect(squareFetchMock).not.toHaveBeenCalled();

    // No echo was registered → the returning count writes through as a real delta.
    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-bind",
        squareVariationId: "VARBIND",
        inventoryItemId: "gid://shopify/InventoryItem/91",
      }),
    ]);
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-bind", "VARBIND", 91),
    );
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VARBIND", quantity: "3" }),
    ]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // P3-13.2: the bounded dedup sweep must never weaken echo suppression.
  // -------------------------------------------------------------------------

  it("a sweep that runs while an echo registration is LIVE does not drop it — the returning count is still absorbed", async () => {
    // Register a SQUARE echo via the reverse path, then sweep at the current
    // clock. The registration's TTL (~60s) has NOT elapsed, so the sweep must
    // remove nothing and the returning count must still be absorbed. A sweep
    // that dropped live entries would let the echo replay as a phantom delta.
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-sweep-live",
      squareVariationId: "VARSWL",
    });
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-sweep-live", "VARSWL", 201),
    );
    await applyShopifyLevelToSquare(SHOP, "webhook-sweep-live", {
      inventory_item_id: 201,
      location_id: 1,
      available: 3,
    });
    expect(squareFetchMock).toHaveBeenCalledTimes(1); // the reverse write landed

    // Sweep NOW: the live entry (expiresAt ≈ now + 60s) is not expired.
    const result = sweepExpiredDedupState(Date.now());
    expect(result.recentPushesSwept).toBe(0);
    expect(result.recentPushesRemaining).toBeGreaterThanOrEqual(1);

    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-sweep-live",
        squareVariationId: "VARSWL",
        inventoryItemId: "gid://shopify/InventoryItem/201",
      }),
    ]);
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VARSWL", quantity: "3" }),
    ]);

    // Absorbed: the surviving registration suppressed the echo, no Shopify write.
    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(0);
  });

  it("a sweep past the TTL removes the expired registration and reports the count; a later count then writes through", async () => {
    db.variantLink.findFirst.mockResolvedValue({
      id: "link-sweep-exp",
      squareVariationId: "VARSWE",
    });
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-sweep-exp", "VARSWE", 202),
    );
    await applyShopifyLevelToSquare(SHOP, "webhook-sweep-exp", {
      inventory_item_id: 202,
      location_id: 1,
      available: 3,
    });

    // Sweep with a clock an hour ahead: the entry is expired and removed.
    const result = sweepExpiredDedupState(Date.now() + 3_600_000);
    expect(result.recentPushesSwept).toBeGreaterThanOrEqual(1);
    expect(result.recentPushesRemaining).toBe(0);

    // With nothing left to absorb it, the same count is a REAL reverse change.
    db.variantLink.findMany.mockResolvedValue([
      linkRow({
        id: "link-sweep-exp",
        squareVariationId: "VARSWE",
        inventoryItemId: "gid://shopify/InventoryItem/202",
      }),
    ]);
    db.variantLink.findUnique.mockResolvedValue(
      reverseThenConsumerRow("link-sweep-exp", "VARSWE", 202),
    );
    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ catalog_object_id: "VARSWE", quantity: "3" }),
    ]);

    expect(adjustCallsOf(adminGraphqlMock)).toHaveLength(1);
  });
});
