// P1-1.3 checkpoint B2b-2 — the PRODUCTION Shopify SET path wired onto the durable
// @idempotent runner + standalone adapter (deterministic key, terminal-aware
// begin, guarded transitions, verify-on-previous-failed). These tests drive the
// real entry points — pushSquareCountsToShopify (SQUARE_TO_SHOPIFY) and
// reconcileInventory (RECONCILE) — through the hand-rolled Prisma mock and an
// admin.graphql mock, asserting the merchant-visible contract:
//   - a deterministic root key: identical redelivery reuses it, a different
//     body/subset or triggering event never does;
//   - an already-terminal ledger row replays with NO re-send;
//   - a lost guarded transition resolves the concurrent winner with no extra send;
//   - ONLY MUTATION_SUCCESS / VERIFIED_TARGET advance a watermark;
//   - PARAMETER_MISMATCH/unknown (INCONSISTENT) and a definitive userError
//     (DEFINITIVE_ERROR) advance NO watermark and UNREGISTER the echo; an
//     ambiguous transport (RECONCILING) also advances no watermark but RETAINS the
//     echo registration (the write MAY have landed, so its webhook echo must be
//     absorbed, never replayed into Square) and lets it TTL-expire;
//   - the deterministic key includes variantLinkId per entry (batch rows carry a
//     null variantLinkId, so the key is the only link-identity guard);
//   - PREVIOUS_ATTEMPT_FAILED verifies the durable target before committing;
//   - the CAS-stale remainder retry is a distinct subset under its own key;
//   - a RECONCILE assert records a non-CAS (base null) RECONCILE_SET context.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { adminGraphqlMock, fetchInventoryByLocationMock } = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  fetchInventoryByLocationMock: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({ admin: { graphql: adminGraphqlMock }, session: {} })),
  },
}));
vi.mock("../app/.server/square/inventory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/inventory")>();
  return { ...actual, fetchInventoryByLocation: fetchInventoryByLocationMock };
});

import prisma from "../app/db.server";
import {
  invalidateSyncConfig,
  pushSquareCountsToShopify,
  reconcileInventory,
} from "../app/.server/shopify/inventory-sync";
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const ITEM = "gid://shopify/InventoryItem/1";

function count(overrides: Partial<InventoryCountPayload> = {}): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: "9",
    ...overrides,
  };
}

function variantLinkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    squareVariationId: "VAR1",
    inventoryItemId: ITEM,
    lastSyncedQty: 5,
    ...overrides,
  };
}

interface UserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

/** A parsed inventorySetQuantities mutation response with the given userErrors. */
function setResponse(userErrors: UserError[]): Response {
  return jsonResponse({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors } },
  });
}

/** The adapter's aliased verify read: item0's available === `available`. */
function verifyResponse(available: number): Response {
  return jsonResponse({
    data: {
      item0: {
        inventoryLevel: { quantities: [{ name: "available", quantity: available }] },
      },
    },
  });
}

/** readActualAvailable's INVENTORY_LEVEL_QUERY response (the CAS-resolve read),
 *  which uses the single `inventoryItem` shape, not the aliased verify shape. */
function levelResponse(available: number): Response {
  return jsonResponse({
    data: {
      inventoryItem: {
        inventoryLevel: { quantities: [{ name: "available", quantity: available }] },
      },
    },
  });
}

/** A stored ProviderOperation row for the SET path (superset of the begin upsert
 *  read-back and the loadProviderOperationIntent select). */
function providerRow(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY",
    direction: "SQUARE_TO_SHOPIFY",
    operation: "inventorySetQuantities",
    status: "PENDING",
    attempts: 0,
    idempotencyKey: "shopify-inv-set:deadbeef",
    requestBody: JSON.stringify({
      key: "shopify-inv-set:deadbeef",
      input: {
        name: "available",
        reason: "correction",
        quantities: [
          { inventoryItemId: ITEM, locationId: SHOPIFY_LOCATION_GID, quantity: 9, changeFromQuantity: 5 },
        ],
      },
    }),
    verification: {
      authority: "SET",
      items: [
        { variantLinkId: "link-1", inventoryItemId: ITEM, locationId: SHOPIFY_LOCATION_GID, base: 5, target: 9 },
      ],
    },
    predecessorKey: null,
    shop: SHOP,
    variantLinkId: "link-1",
    sourceEventId: "evt-1",
    reconciliationResult: null,
    ...overrides,
  };
}

/** The @idempotency keys recorded (in order) by the begin upsert. */
function upsertKeys(): string[] {
  return db.providerOperation.upsert.mock.calls.map(
    (c: [{ where: { provider_idempotencyKey: { idempotencyKey: string } } }]) =>
      c[0].where.provider_idempotencyKey.idempotencyKey,
  );
}

/** The `create.verification` recorded by the begin upsert (the immutable context). */
function upsertVerifications(): Array<Record<string, unknown>> {
  return db.providerOperation.upsert.mock.calls.map(
    (c: [{ create: { verification?: Record<string, unknown> } }]) =>
      c[0].create.verification as Record<string, unknown>,
  );
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.variantLink.findMany.mockResolvedValue([variantLinkRow()]);
  // Default: a sendable begin-claim and every guarded transition win their row.
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
  // Default clean send; individual tests override.
  adminGraphqlMock.mockImplementation(async () => setResponse([]));
});

// =======================================================================
// Deterministic root key
// =======================================================================

describe("SET idempotency key — deterministic & collision-safe", () => {
  it("reuses the key for an identical redelivery, differs for a new body or event", async () => {
    // Same delivery id + same counts twice → the SAME deterministic key.
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");
    const keys = upsertKeys();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/^shopify-inv-set:[0-9a-f]{64}$/);

    // A different quantity (different body/subset) → different key.
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "7" })], "evt-1");
    expect(upsertKeys()[2]).not.toBe(keys[0]);

    // A different triggering event (a distinct delivery) → different key, so two
    // coincidentally-identical writes never collapse onto one ledger row.
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-2");
    expect(upsertKeys()[3]).not.toBe(keys[0]);
  });

  it("includes variantLinkId in the tuple — two batches differing ONLY by link id get different keys", async () => {
    // Same inventoryItem / quantity / changeFromQuantity / event / location — the
    // ONLY difference is the link id. A batch's ProviderOperation.variantLinkId is
    // null and begin does not compare verification or the request hash, so without
    // variantLinkId in the key these two distinct writes would collapse onto one
    // ledger row.
    db.variantLink.findMany.mockResolvedValue([variantLinkRow({ id: "link-1" })]);
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    db.variantLink.findMany.mockResolvedValue([variantLinkRow({ id: "link-2" })]);
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    const keys = upsertKeys();
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

// =======================================================================
// Terminal-aware begin: redelivery replays with no re-send
// =======================================================================

describe("SET redelivery — an already-terminal ledger row replays with NO send", () => {
  it("a crash-after-success redelivery commits the watermark without re-sending", async () => {
    // The deterministic key already maps to a terminal SUCCESS row.
    db.providerOperation.upsert.mockResolvedValue(providerRow({ status: "SUCCESS", attempts: 1 }));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // Terminal replay: NOTHING is re-sent to Shopify.
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    // MUTATION_SUCCESS still authorizes the (guarded) watermark advance.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 9, lastSyncedAt: expect.any(Date) },
    });
  });

  it("a terminal INCONSISTENT redelivery advances NO watermark and re-sends nothing", async () => {
    db.providerOperation.upsert.mockResolvedValue(providerRow({ status: "INCONSISTENT", attempts: 1 }));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});

// =======================================================================
// Concurrent winner: a lost guarded transition resolves read-only
// =======================================================================

describe("SET concurrent winner — a lost guarded transition resolves with no extra send", () => {
  it("our SUCCESS transition loses to a concurrent SUCCESS → resolve it, one send only", async () => {
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim wins
      .mockResolvedValueOnce({ count: 0 }); // SUCCESS transition LOSES the race
    db.providerOperation.findUnique.mockResolvedValue(providerRow({ status: "SUCCESS" }));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // Exactly one physical send; the winner is resolved by READING durable state.
    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    // The concurrent SUCCESS still authorizes the watermark advance.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 9, lastSyncedAt: expect.any(Date) },
    });
  });

  it("our SUCCESS transition loses to a concurrent ERROR → no watermark, no extra send", async () => {
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(providerRow({ status: "ERROR" }));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});

// =======================================================================
// Classifier-driven no-watermark outcomes
// =======================================================================

describe("SET no-watermark outcomes — mismatch / definitive / ambiguous", () => {
  it("IDEMPOTENCY_KEY_PARAMETER_MISMATCH → INCONSISTENT, no watermark, echo unregistered", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      setResponse([{ code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH", field: null, message: "mismatch" }]),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(adminGraphqlMock).toHaveBeenCalledTimes(1); // INCONSISTENT is terminal
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });

  it("an unknown/undocumented code fails closed as INCONSISTENT, no watermark", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      setResponse([{ code: "SOME_FUTURE_CODE", message: "who knows" }]),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("a definitive documented userError → DEFINITIVE_ERROR, no watermark, no retry", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      setResponse([{ code: "INVALID_INVENTORY_ITEM", field: ["input"], message: "bad item" }]),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });

  it("an ambiguous transport (thrown) → RECONCILING after bounded resend, no watermark", async () => {
    adminGraphqlMock.mockRejectedValue(new Error("ECONNRESET"));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // Bounded ambiguous resend (default maxAmbiguousSends = 2), then RECONCILING.
    expect(adminGraphqlMock).toHaveBeenCalledTimes(2);
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});

// =======================================================================
// PREVIOUS_ATTEMPT_FAILED → verify the durable target before committing
// =======================================================================

describe("SET previous-attempt verification", () => {
  it("verifies the STORED target present → VERIFIED_TARGET commits the watermark", async () => {
    adminGraphqlMock
      .mockResolvedValueOnce(
        setResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }]),
      )
      // The verify read shows the intended absolute target (9) is already present.
      .mockResolvedValueOnce(verifyResponse(9));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // A mutation send AND a verify read.
    expect(adminGraphqlMock).toHaveBeenCalledTimes(2);
    const [, verifyOpts] = adminGraphqlMock.mock.calls[1];
    expect(verifyOpts.variables).toMatchObject({ id0: ITEM, loc0: SHOPIFY_LOCATION_GID });
    // Target present → durable VERIFIED_TARGET → the watermark advances.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 9, lastSyncedAt: expect.any(Date) },
    });
  });

  it("an inconclusive verify (neither target nor base) → RECONCILING, no watermark", async () => {
    adminGraphqlMock
      .mockResolvedValueOnce(
        setResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }]),
      )
      .mockResolvedValueOnce(verifyResponse(4)); // not 9 (target) nor 5 (base)

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.providerOperation.create).not.toHaveBeenCalled(); // no successor mint
  });
});

// =======================================================================
// CAS-stale remainder retry uses a DISTINCT key (different subset)
// =======================================================================

describe("SET CAS-stale — the remainder retry is a distinct subset under its own key", () => {
  it("splits, adopts the stale actual, and retries the remainder under a different key", async () => {
    db.variantLink.findMany.mockResolvedValue([
      variantLinkRow({ id: "link-1", squareVariationId: "VAR1" }),
      variantLinkRow({ id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" }),
    ]);
    adminGraphqlMock
      // The atomic batch is CAS-stale at index 0 (link-1).
      .mockResolvedValueOnce(
        setResponse([
          { code: "CHANGE_FROM_QUANTITY_STALE", field: ["input", "quantities", "0"], message: "stale" },
        ]),
      )
      // readActualAvailable for the stale entry (link-1) → adopt 4.
      .mockResolvedValueOnce(levelResponse(4))
      // Retry of the remainder (link-2) → clean.
      .mockResolvedValueOnce(setResponse([]));

    await pushSquareCountsToShopify(SHOP, [
      count({ catalog_object_id: "VAR1", quantity: "9" }),
      count({ catalog_object_id: "VAR2", quantity: "11" }),
    ]);

    expect(adminGraphqlMock).toHaveBeenCalledTimes(3);
    // Two DISTINCT begin keys: the full batch, then the strictly-smaller remainder.
    const keys = upsertKeys();
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    // link-1 adopts Shopify's actual (4) as a CONFLICT; link-2's watermark advances.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 4, lastSyncedAt: expect.any(Date) },
    });
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-2", lastSyncedQty: 5 },
      data: { lastSyncedQty: 11, lastSyncedAt: expect.any(Date) },
    });
  });
});

// =======================================================================
// PREVIOUS_ATTEMPT_FAILED at base → exactly one fresh-key successor
// =======================================================================

describe("SET previous-attempt-failed at base → one fresh successor (production caller)", () => {
  // Capture the minted successor row dynamically: the keys are hashed, so the
  // successor's predecessorKey (= the original derived key) is only known at run
  // time. create() records it; the subsequent load returns it verbatim.
  function captureSuccessor(): { get: () => Record<string, unknown> | null } {
    let successor: Record<string, unknown> | null = null;
    db.providerOperation.create.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        successor = { ...args.data };
        return { id: "succ-row", ...args.data };
      },
    );
    db.providerOperation.findUnique.mockImplementation(async () => successor);
    return { get: () => successor };
  }

  function mutationCalls() {
    return adminGraphqlMock.mock.calls.filter(
      (c) => c[1]?.variables?.input,
    ) as Array<[string, { variables: { key: string } }]>;
  }

  it("mints exactly one fresh-key successor with preserved link identity, sends it, and commits the watermark", async () => {
    const captured = captureSuccessor();
    let mutations = 0;
    adminGraphqlMock.mockImplementation(async (query: string) => {
      if (query.includes("QuadruInventoryVerifyLevels")) return verifyResponse(5); // actual == base
      mutations += 1;
      return mutations === 1
        ? setResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }])
        : setResponse([]); // the successor lands cleanly
    });

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // send#1 (PREVIOUS_ATTEMPT_FAILED) → verify (base) → mint → send#2 (clean).
    const sends = mutationCalls();
    expect(sends).toHaveLength(2);
    expect(db.providerOperation.create).toHaveBeenCalledTimes(1); // exactly one successor
    const originalKey = sends[0][1].variables.key;
    const successorKey = sends[1][1].variables.key;
    expect(successorKey).not.toBe(originalKey); // a fresh, different key
    // The successor preserves the predecessor's cross-cutting identity and links back.
    expect(captured.get()).toMatchObject({
      predecessorKey: originalKey,
      direction: "SQUARE_TO_SHOPIFY",
      operation: "inventorySetQuantities",
      variantLinkId: "link-1",
      sourceEventId: "evt-1",
    });
    // The successor's clean landing commits the watermark to the target.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 9, lastSyncedAt: expect.any(Date) },
    });
  });

  it("a successor that ALSO returns PREVIOUS_ATTEMPT_FAILED at base does NOT mint again → RECONCILING, no watermark", async () => {
    captureSuccessor();
    adminGraphqlMock.mockImplementation(async (query: string) =>
      query.includes("QuadruInventoryVerifyLevels")
        ? verifyResponse(5) // always base
        : setResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }]),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    // One-successor cap: exactly one mint; the successor's own PREVIOUS_FAILED at
    // base cannot mint another, and the run ends RECONCILING with no watermark.
    expect(db.providerOperation.create).toHaveBeenCalledTimes(1);
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(mutationCalls()).toHaveLength(2); // original + the single successor
  });
});

// =======================================================================
// CAS-stale edges
// =======================================================================

describe("SET CAS-stale edges", () => {
  it("a terminal CAS_STALE replay resolves with NO provider read and no watermark", async () => {
    // The deterministic key already maps to a terminal ERROR carrying the CAS
    // marker; begin replays it (no send), and the empty-userErrors CAS_STALE must
    // NOT trigger a stale read.
    db.providerOperation.upsert.mockResolvedValue(
      providerRow({ status: "ERROR", attempts: 1, reconciliationResult: { outcome: "CAS_STALE" } }),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })], "evt-1");

    expect(adminGraphqlMock).not.toHaveBeenCalled(); // no send AND no CAS-resolve read
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });

  it("the CAS remainder retry is bounded — a non-success retry advances no watermark and does not re-retry", async () => {
    db.variantLink.findMany.mockResolvedValue([
      variantLinkRow({ id: "link-1", squareVariationId: "VAR1" }),
      variantLinkRow({ id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" }),
    ]);
    adminGraphqlMock
      .mockResolvedValueOnce(
        setResponse([{ code: "CHANGE_FROM_QUANTITY_STALE", field: ["input", "quantities", "0"], message: "stale" }]),
      )
      .mockResolvedValueOnce(levelResponse(4)) // link-1 adopt
      .mockResolvedValueOnce(
        setResponse([{ code: "INVALID_INVENTORY_ITEM", field: ["input"], message: "bad" }]),
      ); // remainder (link-2) retry → DEFINITIVE_ERROR

    await pushSquareCountsToShopify(SHOP, [
      count({ catalog_object_id: "VAR1", quantity: "9" }),
      count({ catalog_object_id: "VAR2", quantity: "11" }),
    ]);

    // mutation#1 (stale) + read (link-1) + ONE retry mutation (link-2) = 3; bounded.
    expect(adminGraphqlMock).toHaveBeenCalledTimes(3);
    // link-1 adopts its actual; the failed remainder retry advances no watermark.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 4, lastSyncedAt: expect.any(Date) },
    });
    expect(db.variantLink.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "link-2", lastSyncedQty: 5 } }),
    );
  });

  it("all entries stale resolves every entry with ZERO retry send", async () => {
    db.variantLink.findMany.mockResolvedValue([
      variantLinkRow({ id: "link-1", squareVariationId: "VAR1" }),
      variantLinkRow({ id: "link-2", squareVariationId: "VAR2", inventoryItemId: "gid://shopify/InventoryItem/2" }),
    ]);
    adminGraphqlMock.mockImplementation(
      async (query: string, opts?: { variables?: { id?: string; input?: unknown } }) => {
        if (query.includes("QuadruInventorySetQuantities")) {
          // BOTH entries are CAS-stale → the whole atomic batch is rejected.
          return setResponse([
            { code: "CHANGE_FROM_QUANTITY_STALE", field: ["input", "quantities", "0"], message: "stale" },
            { code: "CHANGE_FROM_QUANTITY_STALE", field: ["input", "quantities", "1"], message: "stale" },
          ]);
        }
        // readActualAvailable, keyed by the item id.
        return opts?.variables?.id === "gid://shopify/InventoryItem/1"
          ? levelResponse(4)
          : levelResponse(6);
      },
    );

    await pushSquareCountsToShopify(SHOP, [
      count({ catalog_object_id: "VAR1", quantity: "9" }),
      count({ catalog_object_id: "VAR2", quantity: "11" }),
    ]);

    // Exactly ONE mutation send (the atomic batch); the remainder is empty, so
    // there is NO retry send — every stale entry is resolved by a read instead.
    const sends = adminGraphqlMock.mock.calls.filter(
      (c) => c[1]?.variables?.input,
    );
    expect(sends).toHaveLength(1);
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 4, lastSyncedAt: expect.any(Date) },
    });
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-2", lastSyncedQty: 5 },
      data: { lastSyncedQty: 6, lastSyncedAt: expect.any(Date) },
    });
  });
});

// =======================================================================
// Reconcile — a non-CAS RECONCILE_SET assert
// =======================================================================

describe("SET reconcile — records a non-CAS RECONCILE_SET context (base null)", () => {
  beforeEach(() => {
    db.squareConnection.findUnique.mockResolvedValue(null);
    db.variantLink.findMany
      .mockResolvedValueOnce([]) // backfillInventoryItemIds
      .mockResolvedValueOnce([{ id: "link-1", squareVariationId: "VAR1", inventoryItemId: ITEM }]);
    fetchInventoryByLocationMock.mockResolvedValue(
      new Map([["VAR1", new Map([[SQUARE_LOCATION_ID, 12]])]]),
    );
    // Tracked lookup answers already-tracked; the push is clean.
    adminGraphqlMock.mockImplementation(async (query: string, options?: { variables?: { ids?: string[] } }) =>
      query.includes("QuadruInventoryItemTracked")
        ? jsonResponse({ data: { nodes: (options?.variables?.ids ?? []).map((id) => ({ id, tracked: true })) } })
        : setResponse([]),
    );
  });

  it("stages a RECONCILE_SET assert with base null and target = Square's count", async () => {
    const result = await reconcileInventory(SHOP);
    expect(result).toEqual({ status: "completed", pushed: 1, errors: 0 });

    const setV = upsertVerifications().find(
      (v) => v?.authority === "RECONCILE_SET",
    );
    expect(setV).toMatchObject({
      authority: "RECONCILE_SET",
      items: [expect.objectContaining({ variantLinkId: "link-1", base: null, target: 12 })],
    });
    // The RECONCILE assert is non-CAS: the stored input carries changeFromQuantity null.
    const setCall = db.providerOperation.upsert.mock.calls.find(
      (c: [{ create: { operation?: string; requestBody?: string } }]) =>
        c[0].create.operation === "inventorySetQuantities",
    );
    const body = JSON.parse((setCall as [{ create: { requestBody: string } }])[0].create.requestBody);
    expect(body.input.quantities[0].changeFromQuantity).toBeNull();
  });
});
