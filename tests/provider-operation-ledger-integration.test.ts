// Proves the durable provider-operation ledger (to-do.md P1-1.1) records intent
// BEFORE every outbound inventory mutation, at every enumerated write site, and
// finalizes the outcome afterward. Ordering is asserted with invocationCallOrder
// (the upsert must precede the provider call), and the gated-off case proves no
// row is written when a per-shop gate stops the write before anything is sent.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { adminGraphqlMock, squareFetchMock, fetchInventoryByLocationMock } =
  vi.hoisted(() => ({
    adminGraphqlMock: vi.fn(),
    squareFetchMock: vi.fn(),
    fetchInventoryByLocationMock: vi.fn(),
  }));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});
vi.mock("../app/.server/square/inventory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/inventory")>();
  return { ...actual, fetchInventoryByLocation: fetchInventoryByLocationMock };
});

import prisma from "../app/db.server";
import {
  adjustmentIdempotencyKey,
  applyShopifyLevelToSquare,
  applySquareCountsToShopify,
  invalidateSyncConfig,
  pushSquareCountsToShopify,
  reconcileInventory,
  type InventoryLevelsUpdatePayload,
} from "../app/.server/shopify/inventory-sync";
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import {
  shopSettingsRow as baseShopSettingsRow,
  type ShopSettingsRow,
} from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const INVENTORY_ITEM_GID = "gid://shopify/InventoryItem/1";
const FULL_SCOPES =
  "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ";

/** A baselined shop: the ledger paths under test only run once the write
 *  gates let a write through. */
function shopSettingsRow(overrides: Partial<ShopSettingsRow> = {}): ShopSettingsRow {
  return baseShopSettingsRow({ baselineConfirmedAt: new Date(), ...overrides });
}

function count(overrides: Partial<InventoryCountPayload> = {}): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: "9",
    calculated_at: "2026-07-18T00:00:00.000Z",
    ...overrides,
  };
}

function levelPayload(): InventoryLevelsUpdatePayload {
  return {
    inventory_item_id: 1,
    location_id: 1,
    available: 7,
    updated_at: "2026-07-18T00:00:00.000Z",
  };
}

/** Every `create` payload passed to providerOperation.upsert this test. */
function upsertCreates(): Array<Record<string, unknown>> {
  return db.providerOperation.upsert.mock.calls.map(
    (call: [{ create: Record<string, unknown> }]) => call[0].create,
  );
}

/** Terminal (finalize) statuses only. record() now issues a PENDING attempt
 *  update before the mutation, so filter to the SUCCESS/ERROR finalizes. */
function finalizeStatuses(): string[] {
  return db.providerOperation.update.mock.calls
    .map((call: [{ data: { status: string } }]) => call[0].data.status)
    .filter((status: string) => status === "SUCCESS" || status === "ERROR");
}

/** Every status written by a providerOperation.update this test (PENDING attempt
 *  updates, RECONCILING transitions, and terminal SUCCESS/ERROR). */
function updateStatuses(): string[] {
  return db.providerOperation.update.mock.calls.map(
    (call: [{ data: { status: string } }]) => call[0].data.status,
  );
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  // The Shopify SET path is now the durable @idempotent runner (B2b-2): its
  // guarded begin-claim and status transitions are conditional updateMany writes
  // that must match exactly one row. OLD-engine write sites (Square batch-create,
  // adjust, tracked) never call providerOperation.updateMany, so this default is
  // inert for them.
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  // P1-1.4: an ambiguous Square send verifies against Square's own counts via
  // fetchInventoryByLocation. Default to an empty map (every variation absent →
  // 0 IN_STOCK): with a non-zero target that is neither the target nor the base,
  // so the outcome stays RECONCILING. Tests asserting a landed/rejected outcome
  // override this.
  fetchInventoryByLocationMock.mockResolvedValue(new Map());
});

describe("ledger — Square→Shopify absolute push (inventorySetQuantities)", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany.mockResolvedValue([
      {
        id: "link-1",
        squareVariationId: "VAR1",
        inventoryItemId: INVENTORY_ITEM_GID,
        lastSyncedQty: 5,
      },
    ]);
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
    );
  });

  it("records intent (with verification) before the mutation, then commits SUCCESS via the guarded ledger transition", async () => {
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "sq-evt-1");

    // Intent is recorded once, under the deterministic root key, carrying the
    // immutable per-item verification context — and BEFORE the mutation is sent.
    expect(db.providerOperation.upsert).toHaveBeenCalledTimes(1);
    const create = upsertCreates()[0];
    expect(create).toMatchObject({
      provider: "SHOPIFY",
      direction: "SQUARE_TO_SHOPIFY",
      operation: "inventorySetQuantities",
      sourceEventId: "sq-evt-1",
      shop: SHOP,
      variantLinkId: "link-1",
      status: "PENDING",
    });
    expect(create.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(create.verification).toMatchObject({
      authority: "SET",
      items: [
        expect.objectContaining({
          variantLinkId: "link-1",
          inventoryItemId: INVENTORY_ITEM_GID,
          base: 5,
          target: 9,
        }),
      ],
    });
    expect(
      db.providerOperation.upsert.mock.invocationCallOrder[0],
    ).toBeLessThan(adminGraphqlMock.mock.invocationCallOrder[0]);

    // The clean response commits SUCCESS through the guarded (updateMany)
    // transition — the durable runner never uses the legacy best-effort update.
    const successTransition = db.providerOperation.updateMany.mock.calls.find(
      (call: [{ data?: { status?: string } }]) => call[0].data?.status === "SUCCESS",
    );
    expect(successTransition).toBeTruthy();
  });
});

describe("ledger — Shopify→Square reverse adjustment (squareInventoryChangesBatchCreate)", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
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
  });

  it("records intent keyed by the webhook delivery id, with the byte-identical body, before the Square call", async () => {
    await applyShopifyLevelToSquare(SHOP, "wh-delivery-9", levelPayload());

    expect(db.providerOperation.upsert).toHaveBeenCalledTimes(1);
    const call = db.providerOperation.upsert.mock.calls[0][0];
    expect(call.where.provider_idempotencyKey).toEqual({
      provider: "SQUARE",
      idempotencyKey: "wh-delivery-9",
    });
    expect(call.create).toMatchObject({
      provider: "SQUARE",
      direction: "SHOPIFY_TO_SQUARE",
      operation: "squareInventoryChangesBatchCreate",
      sourceEventId: "wh-delivery-9",
      variantLinkId: "link-1",
    });

    // The stored request body is exactly what was POSTed to Square.
    const sentBody = squareFetchMock.mock.calls[0][2].body;
    expect(call.create.requestBody).toBe(sentBody);

    expect(
      db.providerOperation.upsert.mock.invocationCallOrder[0],
    ).toBeLessThan(squareFetchMock.mock.invocationCallOrder[0]);

    expect(finalizeStatuses()).toEqual(["SUCCESS"]);
  });
});

describe("ledger — Square→Shopify delta (inventoryAdjustQuantities, SHOPIFY authority)", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    const linkRow = {
      id: "link-1",
      squareVariationId: "VAR1",
      inventoryItemId: INVENTORY_ITEM_GID,
      lastSyncedQty: 5,
      lastCountEventAt: null,
    };
    db.variantLink.findMany.mockResolvedValue([linkRow]);
    db.variantLink.findUnique.mockResolvedValue(linkRow);
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({ data: { inventoryAdjustQuantities: { userErrors: [] } } }),
    );
  });

  it("records intent (with verification) under the event-derived key before the adjust, then commits SUCCESS via the guarded transition", async () => {
    await applySquareCountsToShopify(SHOP, "sq-evt-2", [count({ quantity: "3" })]);

    expect(db.providerOperation.upsert).toHaveBeenCalledTimes(1);
    const call = db.providerOperation.upsert.mock.calls[0][0];
    expect(call.where.provider_idempotencyKey).toEqual({
      provider: "SHOPIFY",
      idempotencyKey: adjustmentIdempotencyKey(SHOP, "sq-evt-2", "VAR1"),
    });
    expect(call.create).toMatchObject({
      provider: "SHOPIFY",
      direction: "SQUARE_TO_SHOPIFY",
      operation: "inventoryAdjustQuantities",
      sourceEventId: "sq-evt-2",
      variantLinkId: "link-1",
    });
    // The immutable verification carries the ADJUST target for this link, with a
    // NULL base — a delta successor could double-apply, so ADJUST never mints one.
    expect(call.create.verification).toMatchObject({
      authority: "ADJUST",
      items: [
        expect.objectContaining({
          variantLinkId: "link-1",
          inventoryItemId: INVENTORY_ITEM_GID,
          base: null,
          target: 3,
        }),
      ],
    });
    expect(
      db.providerOperation.upsert.mock.invocationCallOrder[0],
    ).toBeLessThan(adminGraphqlMock.mock.invocationCallOrder[0]);

    // The clean response commits SUCCESS through the guarded (updateMany)
    // transition — the durable runner never uses the legacy best-effort update.
    const successTransition = db.providerOperation.updateMany.mock.calls.find(
      (c: [{ data?: { status?: string } }]) => c[0].data?.status === "SUCCESS",
    );
    expect(successTransition).toBeTruthy();
  });
});

describe("ledger — reconcile, SQUARE authority (inventoryItemUpdate tracked + set-quantities)", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfillInventoryItemIds: nothing to backfill
      .mockResolvedValueOnce([
        {
          id: "link-1",
          squareVariationId: "VAR1",
          inventoryItemId: INVENTORY_ITEM_GID,
        },
      ]);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 9]])]]),
    );
    // Serve the three operations: the tracked lookup (report the item
    // UNTRACKED so a track mutation fires), the track mutation, and the push.
    // "QuadruInventoryItemTracked" must be matched before "…Track" — it
    // contains it as a prefix.
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({
                id,
                tracked: false,
              })),
            },
          });
        }
        if (query.includes("QuadruInventoryItemTrack")) {
          return jsonResponse({
            data: {
              inventoryItemUpdate: {
                inventoryItem: { id: INVENTORY_ITEM_GID, tracked: true },
                userErrors: [],
              },
            },
          });
        }
        return jsonResponse({
          data: { inventorySetQuantities: { userErrors: [] } },
        });
      },
    );
  });

  it("records a RECONCILE tracked write and a RECONCILE set-quantities write", async () => {
    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");

    const tracked = upsertCreates().find(
      (c) => c.operation === "inventoryItemUpdateTracked",
    );
    expect(tracked).toMatchObject({
      provider: "SHOPIFY",
      direction: "RECONCILE",
      shop: SHOP,
      variantLinkId: "link-1",
    });
    // Deterministic synthesized key (no provider idempotency key for tracked).
    expect(tracked?.idempotencyKey).toEqual(expect.any(String));

    const setQuantities = upsertCreates().find(
      (c) => c.operation === "inventorySetQuantities",
    );
    expect(setQuantities).toMatchObject({
      provider: "SHOPIFY",
      direction: "RECONCILE",
    });

    // Both were finalized (the tracked op and the set-quantities push).
    expect(finalizeStatuses()).toContain("SUCCESS");
  });
});

describe("ledger — reconcile, SHOPIFY authority (Square PHYSICAL_COUNT batch-create)", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfill
      .mockResolvedValueOnce([
        {
          id: "link-1",
          squareVariationId: "VAR1",
          inventoryItemId: INVENTORY_ITEM_GID,
        },
      ]);
    // Shopify per-location levels query (QuadruInventoryLevelsAtLocation).
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryLevelsAtLocation")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({
                id,
                tracked: true,
                inventoryLevel: { quantities: [{ name: "available", quantity: 7 }] },
              })),
            },
          });
        }
        return jsonResponse({ data: {} });
      },
    );
    squareFetchMock.mockResolvedValue({});
  });

  it("records a RECONCILE Square batch-create with the byte-identical body before the Square call", async () => {
    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");

    const create = upsertCreates().find(
      (c) => c.operation === "squareInventoryChangesBatchCreate",
    );
    expect(create).toMatchObject({
      provider: "SQUARE",
      direction: "RECONCILE",
      shop: SHOP,
      variantLinkId: null, // batch spans links; ids live in requestBody
    });

    const sentBody = squareFetchMock.mock.calls[0][2].body;
    expect(create?.requestBody).toBe(sentBody);

    expect(
      db.providerOperation.upsert.mock.invocationCallOrder[0],
    ).toBeLessThan(squareFetchMock.mock.invocationCallOrder[0]);
    expect(finalizeStatuses()).toEqual(["SUCCESS"]);
  });
});

describe("ledger — a parameter mismatch fails closed before provider IO", () => {
  beforeEach(() => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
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
  });

  it("does not send the Square adjustment when this delivery id was recorded with different params", async () => {
    // The atomic stage returns a row whose stored request differs from this
    // delivery's rebuilt body; the guard must refuse before any provider call.
    // (A real hash is 64 hex chars, so this literal can never match.)
    db.providerOperation.upsert.mockResolvedValue({
      requestHash: "stale-different-hash",
    });

    await applyShopifyLevelToSquare(SHOP, "wh-delivery-9", levelPayload());

    expect(squareFetchMock).not.toHaveBeenCalled();
    // Fail closed: staged once (collision detected there), but no attempt/
    // status update — the original row is never reopened or overwritten.
    expect(db.providerOperation.upsert).toHaveBeenCalledTimes(1);
    expect(db.providerOperation.update).not.toHaveBeenCalled();
  });
});

describe("ledger — inventoryItemUpdate(tracked) finalize truthfulness", () => {
  function setupTrack(trackResponder: () => Response) {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow()); // SQUARE authority
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfill
      .mockResolvedValueOnce([
        {
          id: "link-1",
          squareVariationId: "VAR1",
          inventoryItemId: INVENTORY_ITEM_GID,
        },
      ]);
    // A Square count is REQUIRED for the tracking flip to fire at all: the
    // reconcile only tracks links it is about to write, so a variation with no
    // count at the mapped location is never tracked (a wrong-location mapping
    // must not flip the catalog to tracked/unsellable). The set-quantities push
    // that follows finalizes through guarded updateMany transitions, never
    // providerOperation.update, so the assertions below still see the tracked
    // op's status alone.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 9]])]]),
    );
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({
                id,
                tracked: false,
              })),
            },
          });
        }
        // Query-scoped: the push must not be answered by (or counted against)
        // the tracked responder under test.
        if (query.includes("QuadruInventorySetQuantities")) {
          return jsonResponse({
            data: { inventorySetQuantities: { userErrors: [] } },
          });
        }
        return trackResponder();
      },
    );
  }

  it("finalizes SUCCESS on a clean track response", async () => {
    setupTrack(() =>
      jsonResponse({
        data: {
          inventoryItemUpdate: {
            inventoryItem: { id: INVENTORY_ITEM_GID, tracked: true },
            userErrors: [],
          },
        },
      }),
    );

    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");
    expect(finalizeStatuses()).toEqual(["SUCCESS"]);
  });

  it("finalizes ERROR on a non-ok HTTP response, without aborting the reconcile", async () => {
    setupTrack(() => new Response("nope", { status: 500 }));

    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");
    expect(finalizeStatuses()).toEqual(["ERROR"]);
  });

  it("finalizes ERROR on a top-level GraphQL error", async () => {
    setupTrack(() => jsonResponse({ errors: [{ message: "boom" }] }));

    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");
    expect(finalizeStatuses()).toEqual(["ERROR"]);
  });

  it("resends a top-level THROTTLED over an HTTP 200 and finalizes SUCCESS", async () => {
    // The tracked mutation carries NON_IDEMPOTENT into the shared throttle
    // policy (to-do.md P2-9.3): a THROTTLED request was refused by the rate
    // limiter before execution, so nothing landed and the resend cannot
    // double-apply. Without this the throttle read as a plain provider failure
    // and the item stayed untracked, which is exactly what makes the following
    // inventorySetQuantities push fail.
    let trackCalls = 0;
    setupTrack(() => {
      trackCalls += 1;
      return trackCalls === 1
        ? jsonResponse({
            errors: [
              { message: "Throttled", extensions: { code: "THROTTLED" } },
            ],
          })
        : jsonResponse({
            data: {
              inventoryItemUpdate: {
                inventoryItem: { id: INVENTORY_ITEM_GID, tracked: true },
                userErrors: [],
              },
            },
          });
    });

    const result = await reconcileInventory(SHOP);

    expect(result.status).toBe("completed");
    expect(trackCalls).toBe(2);
    expect(finalizeStatuses()).toEqual(["SUCCESS"]);
    // The throttle never reached the ledger as an attempt: the row goes
    // straight to SUCCESS instead of being dragged through RECONCILING for a
    // write the provider provably never executed.
    expect(updateStatuses()).not.toContain("RECONCILING");
  });

  it("does NOT resend an ambiguous transport failure — the ledger owns that recovery", async () => {
    // The other half of the NON_IDEMPOTENT decision: a thrown transport error
    // may or may not have landed, so the policy sends exactly once and the
    // durable ProviderOperation row is left RECONCILING for the ledger to
    // resolve, rather than a second physical write going out behind its back.
    let trackCalls = 0;
    setupTrack(() => {
      trackCalls += 1;
      throw new Error("socket hang up");
    });

    const result = await reconcileInventory(SHOP);

    expect(result.status).toBe("completed");
    expect(trackCalls).toBe(1);
    expect(finalizeStatuses()).toEqual([]);
    expect(updateStatuses()).toContain("RECONCILING");
  });

  it("finalizes ERROR on inventoryItemUpdate.userErrors — a non-throwing response is not proof of success", async () => {
    setupTrack(() =>
      jsonResponse({
        data: {
          inventoryItemUpdate: {
            userErrors: [{ field: ["id"], message: "cannot track" }],
          },
        },
      }),
    );

    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");
    expect(finalizeStatuses()).toEqual(["ERROR"]);
  });
});

// NOTE (B2b-2): the SET-path "retry & ambiguity" section that lived here tested
// the legacy runLedgeredShopifyMutation engine (update-based strict RECONCILING,
// non-2xx / top-level GraphQL error treated as a DEFINITIVE ERROR). The SET path
// now runs through the durable @idempotent runner + standalone adapter, whose
// FAIL-CLOSED contract deliberately reclassifies a non-2xx / top-level error /
// thrown transport / unparseable body as AMBIGUOUS → RECONCILING and a corrupt
// stored body as LOCAL_INCONSISTENT → INCONSISTENT. Those unit-level semantics
// are covered by tests/idempotent-inventory-adapter.test.ts and
// tests/idempotent-inventory-runner.test.ts; the production wiring (deterministic
// key, redelivery replay, CAS split/retry, no-watermark closure) is covered by
// tests/inventory-sync-set-idempotent.test.ts. The ADJUST path has SINCE (B2b-3)
// also moved onto the durable runner — the "delta" section above asserts the new
// guarded-transition SUCCESS, and its full production coverage lives in
// tests/inventory-sync-adjust-idempotent.test.ts. Only the SQUARE-write and
// tracked-inventory engine below remains on the legacy runLedgeredShopifyMutation
// path and is still exercised here.

describe("ledger — P1-1.2 immutable replay & ambiguity across surfaces", () => {
  it("adjust redelivery reuses the STORED delta even when lastSyncedQty moved (criterion 2)", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    // lastSyncedQty moved to 4 since the original delivery; a recompute would be
    // desired(3) - 4 = -1, but the stored delta was -2 (from when it was 5).
    const linkRow = {
      id: "link-1",
      squareVariationId: "VAR1",
      inventoryItemId: INVENTORY_ITEM_GID,
      lastSyncedQty: 4,
      lastCountEventAt: null,
    };
    db.variantLink.findMany.mockResolvedValue([linkRow]);
    db.variantLink.findUnique.mockResolvedValue(linkRow);
    adminGraphqlMock.mockResolvedValue(
      jsonResponse({ data: { inventoryAdjustQuantities: { userErrors: [] } } }),
    );

    const eventId = "sq-evt-redeliver";
    const key = adjustmentIdempotencyKey(SHOP, eventId, "VAR1");
    const storedBody = JSON.stringify({
      key,
      input: {
        name: "available",
        reason: "correction",
        changes: [
          {
            delta: -2,
            inventoryItemId: INVENTORY_ITEM_GID,
            locationId: SHOPIFY_LOCATION_GID,
            changeFromQuantity: null,
          },
        ],
      },
    });
    // The stage returns the pre-existing row (attempts 1) with the ORIGINAL body.
    db.providerOperation.upsert.mockResolvedValueOnce({
      idempotencyKey: key,
      requestBody: storedBody,
      operation: "inventoryAdjustQuantities",
      direction: "SQUARE_TO_SHOPIFY",
      shop: SHOP,
      variantLinkId: "link-1",
      sourceEventId: eventId,
      attempts: 1,
    });

    await applySquareCountsToShopify(SHOP, eventId, [
      count({ quantity: "3", calculated_at: "2026-07-18T00:00:00.000Z" }),
    ]);

    const adjustCall = adminGraphqlMock.mock.calls.find((call: unknown[]) =>
      (call[0] as string).includes("QuadruInventoryAdjustQuantities"),
    ) as [string, { variables: { input: { changes: Array<{ delta: number }> } } }];
    expect(adjustCall).toBeDefined();
    // The STORED delta (-2) reached Shopify, never the recomputed -1.
    expect(adjustCall[1].variables.input.changes[0].delta).toBe(-2);
  });

  it("reverse redelivery resends the ORIGINAL stored body/occurred_at, not a rebuild (criterion 3)", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findFirst.mockResolvedValue({ id: "link-1", squareVariationId: "VAR1" });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    squareFetchMock.mockResolvedValue({});

    const webhookId = "wh-redeliver";
    // Sentinel occurred_at a "now" rebuild could never reproduce.
    const storedBody = JSON.stringify({
      idempotency_key: webhookId,
      changes: [
        {
          type: "ADJUSTMENT",
          adjustment: {
            from_state: "NONE",
            to_state: "IN_STOCK",
            location_id: SQUARE_LOCATION_ID,
            catalog_object_id: "VAR1",
            quantity: "2",
            occurred_at: "2020-01-01T00:00:00.000Z",
          },
        },
      ],
    });
    db.providerOperation.upsert.mockResolvedValueOnce({
      idempotencyKey: webhookId,
      requestBody: storedBody,
      // The STORED verification a real CREATE persisted (P1-1.4) — required for
      // the send; a row without it would (correctly) fail closed.
      verification: {
        authority: "ADJUST",
        items: [
          {
            variantLinkId: "link-1",
            inventoryItemId: "VAR1",
            locationId: SQUARE_LOCATION_ID,
            base: 5,
            target: 7,
          },
        ],
      },
      operation: "squareInventoryChangesBatchCreate",
      direction: "SHOPIFY_TO_SQUARE",
      shop: SHOP,
      variantLinkId: "link-1",
      sourceEventId: webhookId,
      attempts: 1,
    });

    await applyShopifyLevelToSquare(SHOP, webhookId, levelPayload());

    expect(squareFetchMock).toHaveBeenCalledTimes(1);
    // The ORIGINAL stored bytes (sentinel occurred_at) were sent, not a rebuild.
    expect(squareFetchMock.mock.calls[0][2].body).toBe(storedBody);
    expect(squareFetchMock.mock.calls[0][2].body).toContain("2020-01-01T00:00:00.000Z");
  });

  // The immutable-ledger contract for P1-1.4 verification: on a REDELIVERY the
  // caller re-derives base/target from live state (watermark 5, available 7 →
  // base 5, target 7), but the ambiguous-outcome verify MUST classify against
  // the STORED context (base 99, target 42) that CREATE persisted — never the
  // rebuild. These two tests pin that: Square showing the STORED target lands;
  // Square showing the caller's REBUILT target does not.
  function reverseReplayStoredRow() {
    // A redelivery whose stored verification deliberately differs from what the
    // caller would rebuild now (base 99 / target 42 vs live 5 / 7).
    db.providerOperation.upsert.mockResolvedValueOnce({
      idempotencyKey: "wh-replay",
      requestBody: JSON.stringify({ idempotency_key: "wh-replay", changes: [] }),
      verification: {
        authority: "ADJUST",
        items: [
          {
            variantLinkId: "link-1",
            inventoryItemId: "VAR1",
            locationId: SQUARE_LOCATION_ID,
            base: 99,
            target: 42,
          },
        ],
      },
      operation: "squareInventoryChangesBatchCreate",
      direction: "SHOPIFY_TO_SQUARE",
      shop: SHOP,
      variantLinkId: "link-1",
      sourceEventId: "wh-replay",
      attempts: 1,
    });
  }

  it("an ambiguous replay classifies LANDED against the STORED target (42), not the caller's rebuild (7)", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findFirst.mockResolvedValue({ id: "link-1", squareVariationId: "VAR1" });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    reverseReplayStoredRow();
    squareFetchMock.mockRejectedValue(new Error("ECONNRESET")); // ambiguous send
    // Square's own count equals the STORED target (42). If the code verified
    // against the caller's rebuilt target (7) this would NOT be landed.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 42]])]]),
    );

    await applyShopifyLevelToSquare(SHOP, "wh-replay", levelPayload());

    // Landed against the STORED target (42): the watermark commits to 42 — what
    // actually landed at Square — NOT the caller's live available (7), and the
    // SUCCESS log's toQty/fromQty are the stored target/base. A 42 commit PROVES
    // the stored context drove both classification AND the commit.
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastSyncedQty: 42 }) }),
    );
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SHOPIFY_TO_SQUARE",
        status: "SUCCESS",
        fromQty: 99,
        toQty: 42,
      }),
    });
    // The live available (7) must NEVER become the watermark — that would be a
    // false watermark diverging from Square's actual state.
    const advancedToLive = db.variantLink.update.mock.calls.some(
      (c: [{ data?: { lastSyncedQty?: number } }]) => c[0]?.data?.lastSyncedQty === 7,
    );
    expect(advancedToLive).toBe(false);
  });

  it("an ambiguous replay does NOT treat the caller's rebuilt target (7) as landed — stored context wins", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findFirst.mockResolvedValue({ id: "link-1", squareVariationId: "VAR1" });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    reverseReplayStoredRow();
    squareFetchMock.mockRejectedValue(new Error("ECONNRESET")); // ambiguous send
    // Square shows the caller's REBUILT target (7) — but the STORED target is
    // 42, so against the immutable context this is neither target nor base:
    // RECONCILING, no commit.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 7]])]]),
    );

    await applyShopifyLevelToSquare(SHOP, "wh-replay", levelPayload());

    expect(updateStatuses()).toContain("RECONCILING");
    expect(updateStatuses()).not.toContain("SUCCESS");
    // No watermark commit at all — neither the rebuilt 7 nor the stored 42.
    const committed = db.variantLink.update.mock.calls.some(
      (c: [{ data?: { lastSyncedQty?: number } }]) => c[0]?.data?.lastSyncedQty !== undefined,
    );
    expect(committed).toBe(false);
  });

  it("reverse network throw is AMBIGUOUS → RECONCILING, watermark not advanced", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findFirst.mockResolvedValue({ id: "link-1", squareVariationId: "VAR1" });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    squareFetchMock.mockRejectedValue(new Error("ECONNRESET")); // network, not SquareApiError

    await applyShopifyLevelToSquare(SHOP, "wh-1", levelPayload());

    expect(updateStatuses()).toContain("RECONCILING");
    expect(updateStatuses()).not.toContain("SUCCESS");
    // Watermark not advanced to `available` (7) on an uncertain outcome.
    const advanced = db.variantLink.update.mock.calls.some(
      (c: [{ data?: { lastSyncedQty?: number } }]) => c[0]?.data?.lastSyncedQty === 7,
    );
    expect(advanced).toBe(false);
  });

  it("reverse ledger begin failure sends NOTHING to Square", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findFirst.mockResolvedValue({ id: "link-1", squareVariationId: "VAR1" });
    db.variantLink.findUnique.mockResolvedValue({
      id: "link-1",
      squareVariationId: "VAR1",
      lastSyncedQty: 5,
      lastLevelEventAt: null,
    });
    squareFetchMock.mockResolvedValue({});
    db.providerOperation.upsert.mockRejectedValue(new Error("db down"));

    await applyShopifyLevelToSquare(SHOP, "wh-1", levelPayload());

    expect(squareFetchMock).not.toHaveBeenCalled();
  });

  it("reconcile PHYSICAL_COUNT network throw is AMBIGUOUS → RECONCILING, no watermark commit", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventoryAuthority: "SHOPIFY" }),
    );
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: INVENTORY_ITEM_GID },
      ]);
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryLevelsAtLocation")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({
                id,
                tracked: true,
                inventoryLevel: { quantities: [{ name: "available", quantity: 7 }] },
              })),
            },
          });
        }
        return jsonResponse({ data: {} });
      },
    );
    squareFetchMock.mockRejectedValue(new Error("ETIMEDOUT")); // network → ambiguous

    const result = await reconcileInventory(SHOP);

    expect(result.pushed).toBe(0); // no watermark commit on uncertainty
    expect(updateStatuses()).toContain("RECONCILING");
  });

  it("tracked single-attempt network throw is AMBIGUOUS → strict RECONCILING", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow()); // SQUARE authority
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    db.variantLink.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "link-1", squareVariationId: "VAR1", inventoryItemId: INVENTORY_ITEM_GID },
      ]);
    // A count at the mapped location is what makes the link eligible for the
    // tracking flip at all (the reconcile tracks only what it is about to
    // write); the push itself finalizes through guarded updateMany transitions,
    // so it contributes nothing to updateStatuses().
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 9]])]]),
    );
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({ id, tracked: false })),
            },
          });
        }
        if (query.includes("QuadruInventorySetQuantities")) {
          return jsonResponse({
            data: { inventorySetQuantities: { userErrors: [] } },
          });
        }
        // The track MUTATION throws (network) — ambiguous, single attempt.
        throw new Error("ECONNRESET");
      },
    );

    const result = await reconcileInventory(SHOP);
    expect(result.status).toBe("completed");
    // The only tracked op's ambiguity was durably recorded via the strict marker.
    expect(updateStatuses()).toContain("RECONCILING");
    expect(updateStatuses()).not.toContain("SUCCESS");
  });

  it("tracked op is STABLE across reconciliation runs: a second run (new runId) still reaches Shopify (regression)", async () => {
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow()); // SQUARE authority
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });
    // Each run does a backfill findMany ([]) then the main one ([link]); alternate.
    let findManyCall = 0;
    db.variantLink.findMany.mockImplementation(async () => {
      findManyCall += 1;
      return findManyCall % 2 === 1
        ? []
        : [
            {
              id: "link-1",
              squareVariationId: "VAR1",
              inventoryItemId: INVENTORY_ITEM_GID,
            },
          ];
    });
    // A count at the mapped location on both runs: the reconcile tracks only
    // the links it is about to write, so without one the flip never fires.
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 9]])]]),
    );
    // The item stays untracked on both runs; the track mutation succeeds.
    adminGraphqlMock.mockImplementation(
      async (query: string, options?: { variables?: { ids?: string[] } }) => {
        if (query.includes("QuadruInventoryItemTracked")) {
          return jsonResponse({
            data: {
              nodes: (options?.variables?.ids ?? []).map((id) => ({
                id,
                tracked: false,
              })),
            },
          });
        }
        if (query.includes("QuadruInventorySetQuantities")) {
          return jsonResponse({
            data: { inventorySetQuantities: { userErrors: [] } },
          });
        }
        return jsonResponse({
          data: {
            inventoryItemUpdate: {
              inventoryItem: { id: INVENTORY_ITEM_GID, tracked: true },
              userErrors: [],
            },
          },
        });
      },
    );

    // Stateful ledger: the stable tracked key maps to ONE row shared across
    // runs; attempts advance; the stored row keeps the FIRST run's (stable)
    // fields — including a stable sourceEventId, so the second run's begin does
    // NOT trip the stable-intent guard on a different runId.
    const store = new Map<string, { attempts: number; row: Record<string, unknown> }>();
    db.providerOperation.upsert.mockImplementation(
      async (args: {
        where: { provider_idempotencyKey: { provider: string; idempotencyKey: string } };
        create: Record<string, unknown>;
      }) => {
        const { provider, idempotencyKey } = args.where.provider_idempotencyKey;
        const k = `${provider}:${idempotencyKey}`;
        let entry = store.get(k);
        if (!entry) {
          entry = { attempts: 0, row: { ...args.create } };
          store.set(k, entry);
        }
        return { ...entry.row, attempts: entry.attempts };
      },
    );
    db.providerOperation.update.mockImplementation(
      async (args: {
        where: { provider_idempotencyKey: { provider: string; idempotencyKey: string } };
        data: { status?: string; attempts?: { increment: number } };
      }) => {
        const { provider, idempotencyKey } = args.where.provider_idempotencyKey;
        const entry = store.get(`${provider}:${idempotencyKey}`);
        if (entry && args.data?.attempts?.increment) {
          entry.attempts += args.data.attempts.increment;
          if (args.data.status) entry.row.status = args.data.status;
        }
        return entry ? { ...entry.row, attempts: entry.attempts } : {};
      },
    );

    const run1 = await reconcileInventory(SHOP);
    const run2 = await reconcileInventory(SHOP);
    expect(run1.status).toBe("completed");
    expect(run2.status).toBe("completed");

    // The track MUTATION (variables.id) reached Shopify in BOTH runs — the
    // second was NOT rejected by the stable-intent guard.
    const trackSends = adminGraphqlMock.mock.calls.filter(
      (call: unknown[]) =>
        (call[1] as { variables?: { id?: string } })?.variables?.id !== undefined,
    );
    expect(trackSends).toHaveLength(2);
    expect((trackSends[0][1] as { variables: unknown }).variables).toEqual({
      id: INVENTORY_ITEM_GID,
    });
    // Both sends carry the SAME stored variables/key semantics.
    expect((trackSends[1][1] as { variables: unknown }).variables).toEqual(
      (trackSends[0][1] as { variables: unknown }).variables,
    );

    // One shared TRACKED ledger row across both runs; attempts advanced
    // 0 → 1 → 2. (The set-quantities push each run mints its own per-batch key
    // and is deliberately not part of this stability claim.)
    const trackedRows = [...store.values()].filter(
      (entry) => entry.row.operation === "inventoryItemUpdateTracked",
    );
    expect(trackedRows).toHaveLength(1);
    expect(trackedRows[0].attempts).toBe(2);
  });
});

describe("ledger — a gated-off write records no ledger row", () => {
  it("records nothing when the merchant's per-shop toggle is off (nothing is sent)", async () => {
    // The ledger row is an INTENT record: it exists so a call that may have
    // landed can be reconciled later. A path that never reached the provider
    // must therefore leave no row at all, or the reconciler would go looking
    // for an operation that was never attempted.
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );
    db.squareConnection.findUnique.mockResolvedValue({ scopes: FULL_SCOPES });

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "sq-evt-1");

    expect(db.providerOperation.upsert).not.toHaveBeenCalled();
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    invalidateSyncConfig(SHOP);
  });
});
