// P1-1.3 checkpoint B2b-3 — the PRODUCTION Shopify ADJUST path (the SHOPIFY-
// authority Square→Shopify per-link delta) wired onto the durable @idempotent
// runner + standalone adapter. These tests drive the real entry point,
// applySquareCountsToShopify, through the Prisma mock and an admin.graphql mock,
// asserting the merchant-visible contract:
//   - the mutex-held read→write→commit flow: ordering-stamp guard, echo
//     absorption, and the event stamp only on a committed success;
//   - ONLY MUTATION_SUCCESS / VERIFIED_TARGET advance a watermark (no substring
//     "replay = success" — the old isShopifyIdempotentReplay is gone);
//   - PARAMETER_MISMATCH / unknown (INCONSISTENT) and a definitive documented
//     userError (DEFINITIVE_ERROR) advance no watermark and UNREGISTER the echo;
//     an ambiguous transport (RECONCILING) advances no watermark but RETAINS the
//     echo (the delta MAY have landed);
//   - PREVIOUS_ATTEMPT_FAILED verifies the ABSOLUTE target: target-present →
//     VERIFIED_TARGET → commit; EVERYTHING ELSE stays RECONCILING and mints NO
//     successor. A delta is not idempotent, so the verification base is null and
//     the runner can never re-apply a delta under a fresh key (the double-apply
//     hazard SET does not have). The regression below proves a PREVIOUS_FAILED
//     read equal to the OLD watermark does NOT resend, mint, or advance.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrismaMock,
  type PrismaCallArgs,
  type PrismaMock,
} from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

const { adminGraphqlMock, squareFetchMock } = vi.hoisted(() => ({
  adminGraphqlMock: vi.fn(),
  squareFetchMock: vi.fn(),
}));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({ admin: { graphql: adminGraphqlMock }, session: {} })),
  },
}));
vi.mock("../app/.server/square/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/client")>();
  return { ...actual, squareFetch: squareFetchMock };
});

import prisma from "../app/db.server";
import {
  adjustmentIdempotencyKey,
  applyShopifyLevelToSquare,
  applySquareCountsToShopify,
  invalidateSyncConfig,
} from "../app/.server/shopify/inventory-sync";
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import type { InventoryLevelsUpdatePayload } from "../app/.server/shopify/inventory-sync";
import {
  shopSettingsRow as baseShopSettingsRow,
  type ShopSettingsRow,
} from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";
const ITEM = "gid://shopify/InventoryItem/1";
const EVENT_ID = "square-event-1";
const CALC_AT = "2026-07-17T12:00:05Z";
const KEY = adjustmentIdempotencyKey(SHOP, EVENT_ID, "VAR1");

function count(overrides: Partial<InventoryCountPayload> = {}): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    state: "IN_STOCK",
    location_id: SQUARE_LOCATION_ID,
    quantity: "3",
    calculated_at: CALC_AT,
    ...overrides,
  };
}

/** A SHOPIFY-authoritative shop: the direction under test in this file is
 *  the one that pushes a Shopify level onto Square. */
function shopSettingsRow(overrides: Partial<ShopSettingsRow> = {}): ShopSettingsRow {
  return baseShopSettingsRow({ inventoryAuthority: "SHOPIFY", ...overrides });
}

/** The locked variantLink row read inside applySquareCountToShopifyLink (and
 *  re-read by applyShopifyLevelToSquare) — a superset of both selections. */
function rowFor(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    squareVariationId: "VAR1",
    inventoryItemId: ITEM,
    lastSyncedQty: 5,
    lastCountEventAt: null,
    lastLevelEventAt: null,
    ...overrides,
  };
}

/** A fully independent identity (link, variation, inventory item, event, webhook)
 *  for the echo-sensitive ADJUST cases. `recentPushes` inside inventory-sync.ts is
 *  MODULE state keyed by `SHOPIFY:<variantLinkId>` and is NOT cleared by
 *  vi.resetAllMocks (which only resets the Prisma/admin mocks), so a case that
 *  KEEPS a registration (RECONCILING) or REMOVES one (definitive) would otherwise
 *  leak across test order through the shared link-1. Each such case owns a distinct
 *  identity so its registration can never collide with another test's. */
function echoIdentity(tag: string) {
  return {
    linkId: `link-${tag}`,
    variationId: `VAR-${tag}`,
    inventoryItemId: `gid://shopify/InventoryItem/${tag}`,
    eventId: `square-event-${tag}`,
    webhookId: `wh-${tag}`,
  };
}

interface UserError {
  code?: string | null;
  field?: string[] | null;
  message?: string | null;
}

function adjustResponse(userErrors: UserError[]): Response {
  return jsonResponse({
    data: { inventoryAdjustQuantities: { inventoryAdjustmentGroup: null, userErrors } },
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

function levelPayload(available: number): InventoryLevelsUpdatePayload {
  return { inventory_item_id: 1, location_id: 1, available, updated_at: "2026-07-17T12:00:20Z" };
}

/** A stored ProviderOperation row for the ADJUST path (superset of the begin
 *  upsert read-back and the loadProviderOperationIntent select). base is null —
 *  ADJUST never mints a successor. */
function adjustRow(overrides: Record<string, unknown> = {}) {
  return {
    provider: "SHOPIFY",
    direction: "SQUARE_TO_SHOPIFY",
    operation: "inventoryAdjustQuantities",
    status: "PENDING",
    attempts: 0,
    idempotencyKey: KEY,
    requestBody: JSON.stringify({
      key: KEY,
      input: {
        name: "available",
        reason: "correction",
        changes: [
          { delta: -2, inventoryItemId: ITEM, locationId: SHOPIFY_LOCATION_GID, changeFromQuantity: null },
        ],
      },
    }),
    verification: {
      authority: "ADJUST",
      items: [{ variantLinkId: "link-1", inventoryItemId: ITEM, locationId: SHOPIFY_LOCATION_GID, base: null, target: 3 }],
    },
    predecessorKey: null,
    shop: SHOP,
    variantLinkId: "link-1",
    sourceEventId: EVENT_ID,
    reconciliationResult: null,
    ...overrides,
  };
}

/** admin.graphql calls that were the ADJUST mutation (vs the verify read). */
function adjustSends() {
  return adminGraphqlMock.mock.calls.filter(
    (c) => c[1]?.variables?.input,
  ) as Array<[string, { variables: { key: string; input: unknown } }]>;
}

beforeEach(() => {
  invalidateSyncConfig(SHOP);
  db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
  db.squareConnection.findUnique.mockResolvedValue({
    scopes: "ITEMS_READ ITEMS_WRITE INVENTORY_READ INVENTORY_WRITE MERCHANT_PROFILE_READ",
  });
  db.variantLink.findMany.mockResolvedValue([rowFor()]);
  db.variantLink.findUnique.mockResolvedValue(rowFor());
  adminGraphqlMock.mockImplementation(async () => adjustResponse([]));
  squareFetchMock.mockResolvedValue({});
  // The ADJUST path runs through the durable @idempotent runner (B2b-3); its
  // guarded begin-claim and status transitions are conditional updateMany writes
  // that must match one row.
  db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
});

// =======================================================================
// Clean success — watermark, event stamp, SUCCESS
// =======================================================================

describe("ADJUST clean success", () => {
  it("commits the watermark to desired, stamps the event, and logs SUCCESS", async () => {
    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1);
    const [, opts] = adjustSends()[0];
    expect(opts.variables.key).toBe(KEY);
    // Watermark AND the ordering stamp advance together, only on success.
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastCountEventAt: new Date(CALC_AT),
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

  it("drops a count older than the newest processed event (ordering guard) — no send, no stamp", async () => {
    db.variantLink.findUnique.mockResolvedValue(
      rowFor({ lastCountEventAt: new Date("2026-07-17T12:00:10Z") }),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [
      count({ quantity: "9", calculated_at: "2026-07-17T12:00:05Z" }),
    ]);

    expect(adjustSends()).toHaveLength(0);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("derives the delta and verification target from the mutex-locked findUnique, not the pre-lock findMany row", async () => {
    // The outer scan (findMany) selects no lastSyncedQty; the authoritative base
    // is only re-read under the per-link mutex (findUnique). A watermark that
    // advanced while this event waited its turn must drive the delta — so a
    // deliberately divergent outer row must be ignored, and BOTH the delta sent
    // and the stored verification target must come from the LOCKED re-read.
    db.variantLink.findMany.mockResolvedValue([
      rowFor({ lastSyncedQty: 100 }), // stale outer read — must NOT drive the delta
    ]);
    db.variantLink.findUnique.mockResolvedValue(rowFor({ lastSyncedQty: 5 })); // locked base

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    // Delta from the LOCKED base 5 (3 - 5 = -2), never the outer 100 (which would
    // be -97). changeFromQuantity stays null: ADJUST never CAS-guards the delta.
    expect(adjustSends()).toHaveLength(1);
    const [, opts] = adjustSends()[0];
    expect(opts.variables.input).toMatchObject({
      changes: [expect.objectContaining({ delta: -2, changeFromQuantity: null })],
    });

    // The stored verification target is the absolute desired (3) with a null base,
    // recorded from that same locked re-read (the ADJUST begin upsert).
    const begin = db.providerOperation.upsert.mock.calls.find(
      ([args]: [PrismaCallArgs]) =>
        args.create?.verification?.authority === "ADJUST",
    );
    expect(begin?.[0]?.create?.verification?.items).toEqual([
      expect.objectContaining({ variantLinkId: "link-1", base: null, target: 3 }),
    ]);

    // The watermark commit and its event also use the locked base (5 → 3).
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: {
        lastSyncedQty: 3,
        lastSyncedAt: expect.any(Date),
        lastCountEventAt: new Date(CALC_AT),
      },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ fromQty: 5, toQty: 3, delta: -2 }),
    });
  });
});

// =======================================================================
// Defensive id-less direct caller — random key, no dedupe
// =======================================================================

describe("ADJUST id-less direct-caller fallback", () => {
  it("with an empty eventId mints a non-empty random provider key and records sourceEventId null (no dedupe claim)", async () => {
    // A defensive DIRECT caller (not the real webhook — whose genuine id-less
    // fallback is covered in the webhook tests) can pass an empty eventId. The
    // path must not crash: it falls back to a random provider key so the write
    // still goes out, deliberately sacrificing redelivery dedupe for that one
    // event. This test asserts the fallback shape only and makes NO dedupe claim.
    await applySquareCountsToShopify(SHOP, "", [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1);
    const [, opts] = adjustSends()[0];
    // A non-empty random (v4) key — NOT the deterministic event-derived key.
    expect(opts.variables.key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(opts.variables.key).not.toBe(adjustmentIdempotencyKey(SHOP, "", "VAR1"));

    // The ledger records no source event: sourceEventId is null, not "".
    const begin = db.providerOperation.upsert.mock.calls.find(
      ([args]: [PrismaCallArgs]) =>
        args.create?.verification?.authority === "ADJUST",
    );
    expect(begin?.[0]?.create?.sourceEventId).toBeNull();
  });
});

// =======================================================================
// Terminal replay & concurrent winner
// =======================================================================

describe("ADJUST terminal replay & concurrent winner", () => {
  it("a crash-after-success redelivery commits the watermark without re-sending", async () => {
    db.providerOperation.upsert.mockResolvedValue(adjustRow({ status: "SUCCESS", attempts: 1 }));

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(0); // terminal replay: nothing re-sent
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastSyncedQty: 3 }) }),
    );
  });

  it("a lost SUCCESS transition resolves the concurrent winner with no extra send", async () => {
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 }) // begin claim wins
      .mockResolvedValueOnce({ count: 0 }); // SUCCESS transition loses
    db.providerOperation.findUnique.mockResolvedValue(adjustRow({ status: "SUCCESS" }));

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1);
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastSyncedQty: 3 }) }),
    );
  });

  it("a concurrent ERROR winner advances no watermark and re-sends nothing", async () => {
    db.providerOperation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.providerOperation.findUnique.mockResolvedValue(adjustRow({ status: "ERROR" }));

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});

// =======================================================================
// No-watermark outcomes — mismatch / unknown / definitive / ambiguous
// =======================================================================

describe("ADJUST no-watermark outcomes", () => {
  it("IDEMPOTENCY_KEY_PARAMETER_MISMATCH → INCONSISTENT, no watermark, no stamp", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      adjustResponse([{ code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH", message: "mismatch" }]),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1); // INCONSISTENT is terminal
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });

  it("an undocumented code fails closed as INCONSISTENT, no watermark (no substring success)", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      adjustResponse([{ code: "INVALID", message: "idempotency key already used" }]),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("a definitive documented userError → DEFINITIVE_ERROR, no watermark, no retry", async () => {
    adminGraphqlMock.mockImplementation(async () =>
      adjustResponse([{ code: "INVALID_INVENTORY_ITEM", field: ["input"], message: "bad" }]),
    );

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
  });

  it("an ambiguous transport (thrown) → RECONCILING after bounded resend, no watermark", async () => {
    adminGraphqlMock.mockRejectedValue(new Error("ECONNRESET"));

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(2); // bounded ambiguous resend (default 2)
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});

// =======================================================================
// PREVIOUS_ATTEMPT_FAILED — target-present verifies; NON-target never mints
// =======================================================================

describe("ADJUST previous-attempt verification", () => {
  it("verifies the ABSOLUTE target present → VERIFIED_TARGET commits the watermark", async () => {
    adminGraphqlMock
      .mockResolvedValueOnce(
        adjustResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }]),
      )
      .mockResolvedValueOnce(verifyResponse(3)); // available == desired target

    await applySquareCountsToShopify(SHOP, EVENT_ID, [count({ quantity: "3" })]);

    expect(adjustSends()).toHaveLength(1); // one send + one verify read (no successor)
    expect(db.providerOperation.create).not.toHaveBeenCalled();
    expect(db.variantLink.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastSyncedQty: 3 }) }),
    );
  });

  // The P2 delta-specific regression: a PREVIOUS_FAILED whose verify read equals
  // the OLD watermark must NOT be read as "not landed". The original delta may
  // have landed and an intervening Shopify movement returned available to the old
  // watermark; re-applying the delta under a fresh key would silently double-apply.
  it("PREVIOUS_FAILED + actual EQUAL to the old watermark does NOT mint a successor, resend, or advance — stays RECONCILING with the echo kept", async () => {
    // Own identity: this case KEEPS its Shopify echo (RECONCILING), and
    // recentPushes is un-reset module state, so it must not share link-1.
    const id = echoIdentity("prev");
    const row = rowFor({
      id: id.linkId,
      squareVariationId: id.variationId,
      inventoryItemId: id.inventoryItemId,
    });
    db.variantLink.findMany.mockResolvedValue([row]);
    db.variantLink.findUnique.mockResolvedValue(row);

    adminGraphqlMock
      .mockResolvedValueOnce(
        adjustResponse([{ code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED", field: null, message: "prev" }]),
      )
      .mockResolvedValueOnce(verifyResponse(5)); // == the OLD watermark, NOT the target (3)

    await applySquareCountsToShopify(SHOP, id.eventId, [
      count({ catalog_object_id: id.variationId, quantity: "3" }),
    ]);

    // No successor minted, no re-send (exactly one mutation + one verify), no
    // watermark advance — the delta is NOT re-applied.
    expect(db.providerOperation.create).not.toHaveBeenCalled();
    expect(adjustSends()).toHaveLength(1);
    expect(adminGraphqlMock).toHaveBeenCalledTimes(2); // mutation + verify only
    expect(db.variantLink.update).not.toHaveBeenCalled();

    // RECONCILING keeps the echo registration: a later Shopify echo of `desired`
    // is absorbed, not written back to Square as a phantom delta.
    db.variantLink.findFirst.mockResolvedValue({ id: id.linkId, squareVariationId: id.variationId });
    db.variantLink.findUnique.mockResolvedValue(row);
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    await applyShopifyLevelToSquare(SHOP, id.webhookId, levelPayload(3));
    expect(squareFetchMock).not.toHaveBeenCalled();
  });
});

// =======================================================================
// Symmetric real-path echo retention
// =======================================================================

describe("ADJUST echo retention (real reverse-path behavior)", () => {
  it("an AMBIGUOUS adjust keeps its Shopify echo → the reverse echo is absorbed, no Square write, watermark adopts", async () => {
    const id = echoIdentity("amb"); // KEEPS its echo — must not share link-1
    const row = rowFor({
      id: id.linkId,
      squareVariationId: id.variationId,
      inventoryItemId: id.inventoryItemId,
    });
    db.variantLink.findMany.mockResolvedValue([row]);
    db.variantLink.findUnique.mockResolvedValue(row);

    adminGraphqlMock.mockRejectedValue(new Error("ETIMEDOUT")); // ambiguous → RECONCILING
    await applySquareCountsToShopify(SHOP, id.eventId, [
      count({ catalog_object_id: id.variationId, quantity: "3" }),
    ]);
    expect(db.variantLink.update).not.toHaveBeenCalled(); // no forward commit

    // The Shopify echo (available 3 = the registered desired) arrives.
    db.variantLink.findFirst.mockResolvedValue({ id: id.linkId, squareVariationId: id.variationId });
    db.variantLink.findUnique.mockResolvedValue(row);
    db.variantLink.updateMany.mockResolvedValue({ count: 1 });
    await applyShopifyLevelToSquare(SHOP, id.webhookId, levelPayload(3));

    // Absorbed: NO reverse Square write, and the watermark adopts under the base guard.
    expect(squareFetchMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: id.linkId, lastSyncedQty: 5 },
      data: expect.objectContaining({ lastSyncedQty: 3 }),
    });
  });

  it("a DEFINITIVE-ERROR adjust removes its echo → the later same-value webhook writes to Square", async () => {
    const id = echoIdentity("def"); // REMOVES its echo — must not share link-1
    const row = rowFor({
      id: id.linkId,
      squareVariationId: id.variationId,
      inventoryItemId: id.inventoryItemId,
    });
    db.variantLink.findMany.mockResolvedValue([row]);
    db.variantLink.findUnique.mockResolvedValue(row);

    adminGraphqlMock.mockImplementation(async () =>
      adjustResponse([{ code: "INVALID_INVENTORY_ITEM", field: ["input"], message: "bad" }]),
    );
    await applySquareCountsToShopify(SHOP, id.eventId, [
      count({ catalog_object_id: id.variationId, quantity: "3" }),
    ]);

    // No registered echo → a Shopify level of 3 (watermark still 5) is a real
    // reverse delta and reaches Square.
    db.variantLink.findFirst.mockResolvedValue({ id: id.linkId, squareVariationId: id.variationId });
    db.variantLink.findUnique.mockResolvedValue(row);
    await applyShopifyLevelToSquare(SHOP, id.webhookId, levelPayload(3));

    expect(squareFetchMock).toHaveBeenCalledTimes(1);
  });
});
