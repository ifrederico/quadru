import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// vi.mock factories are hoisted above every other top-level statement in the
// file, including plain `const` declarations — a factory that closes over a
// local mock fn must declare it via vi.hoisted() or the reference is a TDZ
// error at module-load time.
const { adminGraphqlMock } = vi.hoisted(() => ({ adminGraphqlMock: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  unauthenticated: {
    admin: vi.fn(async () => ({
      admin: { graphql: adminGraphqlMock },
      session: {},
    })),
  },
}));

import prisma from "../app/db.server";
import { unauthenticated } from "../app/shopify.server";
import {
  invalidateSyncConfig,
  planSquareToShopifyPush,
  pushSquareCountsToShopify,
  roundQty,
  splitStaleEntries,
  type StagedInventoryEntry,
  type VariantLinkForPush,
} from "../app/.server/shopify/inventory-sync";
import type { InventoryCountPayload } from "../app/.server/square/inventory";
import { shopSettingsRow } from "./helpers/shop-settings-fixture";
import { jsonResponse } from "./helpers/square-fixtures";

const db = prisma as unknown as PrismaMock;

const SHOP = "shop-a.myshopify.com";
const SQUARE_LOCATION_ID = "LOC1";
const SHOPIFY_LOCATION_GID = "gid://shopify/Location/1";

function count(overrides: Partial<InventoryCountPayload> = {}): InventoryCountPayload {
  return {
    catalog_object_id: "VAR1",
    catalog_object_type: "ITEM_VARIATION",
    location_id: SQUARE_LOCATION_ID,
    state: "IN_STOCK",
    quantity: "10",
    ...overrides,
  };
}

function link(overrides: Partial<VariantLinkForPush> = {}): VariantLinkForPush {
  return {
    id: "link-1",
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    lastSyncedQty: 5,
    // No measurement unit: the integer-safe default for these fixtures.
    measurementPrecision: null,
    ...overrides,
  };
}

const config = { squareLocationId: SQUARE_LOCATION_ID };

describe("planSquareToShopifyPush", () => {
  it("stages an IN_STOCK count that differs from the watermark", () => {
    const staged = planSquareToShopifyPush([count({ quantity: "8" })], config, [link()]);
    expect(staged).toEqual([
      {
        variantLinkId: "link-1",
        inventoryItemId: "gid://shopify/InventoryItem/1",
        quantity: 8,
        changeFromQuantity: 5,
      },
    ]);
  });

  it("ignores SOLD/RESERVED entries instead of treating them as zero stock", () => {
    const staged = planSquareToShopifyPush(
      [
        count({ state: "SOLD", quantity: "0" }),
        count({ state: "RESERVED_FOR_SALE", quantity: "2" }),
      ],
      config,
      [link()],
    );
    expect(staged).toEqual([]);
  });

  it("drops counts for a location other than the mapped Square location", () => {
    const staged = planSquareToShopifyPush(
      [count({ location_id: "LOC2", quantity: "8" })],
      config,
      [link()],
    );
    expect(staged).toEqual([]);
  });

  it("skips an echo — desired quantity equal to the watermark", () => {
    const staged = planSquareToShopifyPush([count({ quantity: "5" })], config, [
      link({ lastSyncedQty: 5 }),
    ]);
    expect(staged).toEqual([]);
  });

  it("skips a link that has never synced — no reviewed baseline, no write", () => {
    // Staging this with CAS disabled would absolutely overwrite Shopify
    // stock the merchant never approved; the link stays inert until a
    // Review-and-sync reconcile stamps its watermark.
    const staged = planSquareToShopifyPush([count({ quantity: "8" })], config, [
      link({ lastSyncedQty: null }),
    ]);
    expect(staged).toEqual([]);
  });

  it("dedupes multiple counts for the same variation in one batch — last one wins", () => {
    const staged = planSquareToShopifyPush(
      [count({ quantity: "8" }), count({ quantity: "3" })],
      config,
      [link()],
    );
    expect(staged).toEqual([expect.objectContaining({ quantity: 3 })]);
  });

  it("drops links with no inventoryItemId yet", () => {
    const staged = planSquareToShopifyPush([count({ quantity: "8" })], config, [
      link({ inventoryItemId: null }),
    ]);
    expect(staged).toEqual([]);
  });

  it("skips a fractional Square quantity instead of rounding it into Shopify (P1-5.2)", () => {
    // A weighted variation reporting 7.6 must NOT stage roundQty(7.6)=8: that
    // would silently truncate the count and re-corrupt it every event. Left
    // unsynced so the reconcile preview / discrepancy banner surfaces it.
    const staged = planSquareToShopifyPush([count({ quantity: "7.6" })], config, [link()]);
    expect(staged).toEqual([]);
  });

  it("skips a two-tenths fractional count (2.4)", () => {
    const staged = planSquareToShopifyPush([count({ quantity: "2.4" })], config, [link()]);
    expect(staged).toEqual([]);
  });

  it("skips a five-decimal fractional count", () => {
    const staged = planSquareToShopifyPush(
      [count({ quantity: "2.40001" })],
      config,
      [link()],
    );
    expect(staged).toEqual([]);
  });

  it("skips a whole count whose unit permits fractions (P1-5.1 precision signal)", () => {
    // The divergence this guards: the merchant switches an already-baselined
    // variation to a fraction-capable unit. Today's count is still whole, so a
    // count-only check stages the write and the link keeps syncing — while the
    // reconcile preview classifies it unsupported_fractional. Both must agree,
    // so precision alone is disqualifying here too.
    const staged = planSquareToShopifyPush([count({ quantity: "9" })], config, [
      link({ measurementPrecision: 2 }),
    ]);
    expect(staged).toEqual([]);
  });

  it("still stages a whole count when the unit is whole-only (precision 0)", () => {
    // The other side of the same signal: precision 0 permits no decimals, so
    // the variation stays fully syncable.
    const staged = planSquareToShopifyPush([count({ quantity: "9" })], config, [
      link({ measurementPrecision: 0 }),
    ]);
    expect(staged).toEqual([
      expect.objectContaining({ quantity: 9, changeFromQuantity: 5 }),
    ]);
  });

  it("still stages a whole count formatted with trailing decimals", () => {
    // Square may send "8.00000" for a whole count on a precision unit; that is
    // integral and syncs exactly, only fractional parts are refused.
    const staged = planSquareToShopifyPush([count({ quantity: "8.00000" })], config, [link()]);
    expect(staged).toEqual([
      expect.objectContaining({ quantity: 8, changeFromQuantity: 5 }),
    ]);
  });

  it("clamps a negative (noisy) integral count to zero rather than skipping it", () => {
    // Negative noise is integral, not fractional: it is clamped to Shopify's
    // zero floor and still staged. Only genuinely fractional values are refused.
    const staged = planSquareToShopifyPush([count({ quantity: "-3" })], config, [link()]);
    expect(staged).toEqual([
      expect.objectContaining({ quantity: 0, changeFromQuantity: 5 }),
    ]);
  });

  it("skips a negative fractional count instead of rounding it", () => {
    const staged = planSquareToShopifyPush([count({ quantity: "-2.5" })], config, [link()]);
    expect(staged).toEqual([]);
  });

  it("skips a non-finite quantity instead of staging NaN", () => {
    const staged = planSquareToShopifyPush(
      [count({ quantity: "not-a-number" })],
      config,
      [link()],
    );
    expect(staged).toEqual([]);
  });

  it("drops a count missing a catalog_object_id", () => {
    const staged = planSquareToShopifyPush(
      [count({ catalog_object_id: undefined })],
      config,
      [link()],
    );
    expect(staged).toEqual([]);
  });
});

describe("roundQty", () => {
  it("rounds to the nearest integer", () => {
    expect(roundQty(1.5)).toBe(2);
    expect(roundQty(1.4)).toBe(1);
  });

  it("floors negative noise to zero", () => {
    expect(roundQty(-3)).toBe(0);
  });
});

describe("splitStaleEntries", () => {
  function entry(id: string): StagedInventoryEntry {
    return {
      variantLinkId: id,
      inventoryItemId: `inv-${id}`,
      quantity: 1,
      changeFromQuantity: 0,
    };
  }

  it("identifies a stale entry by the userError's field-path index", () => {
    const staged = [entry("a"), entry("b"), entry("c")];
    const { stale, remaining } = splitStaleEntries(staged, [
      {
        code: "CHANGE_FROM_QUANTITY_STALE",
        field: ["input", "quantities", "1", "quantity"],
      },
    ]);
    expect(stale).toEqual([entry("b")]);
    expect(remaining).toEqual([entry("a"), entry("c")]);
  });

  it("handles multiple stale indexes in one response", () => {
    const staged = [entry("a"), entry("b"), entry("c")];
    const { stale, remaining } = splitStaleEntries(staged, [
      { code: "CHANGE_FROM_QUANTITY_STALE", field: ["quantities", "0"] },
      { code: "CHANGE_FROM_QUANTITY_STALE", field: ["quantities", "2"] },
    ]);
    expect(stale).toEqual([entry("a"), entry("c")]);
    expect(remaining).toEqual([entry("b")]);
  });

  it("ignores userErrors that aren't CHANGE_FROM_QUANTITY_STALE", () => {
    const staged = [entry("a")];
    const { stale, remaining } = splitStaleEntries(staged, [
      { code: "SOME_OTHER_ERROR", field: ["quantities", "0"] },
    ]);
    expect(stale).toEqual([]);
    expect(remaining).toEqual(staged);
  });

  it("ignores an out-of-range or unparseable index", () => {
    const staged = [entry("a")];
    const { stale, remaining } = splitStaleEntries(staged, [
      { code: "CHANGE_FROM_QUANTITY_STALE", field: ["quantities", "9"] },
    ]);
    expect(stale).toEqual([]);
    expect(remaining).toEqual(staged);
  });
});

// -----------------------------------------------------------------------
// pushSquareCountsToShopify — IO orchestration around the pure planner:
// config gating, batching, CAS-stale conflict resolution + retry, and
// transient transport retry.
// -----------------------------------------------------------------------

function variantLinkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    squareVariationId: "VAR1",
    inventoryItemId: "gid://shopify/InventoryItem/1",
    lastSyncedQty: 5,
    ...overrides,
  };
}

describe("pushSquareCountsToShopify (IO)", () => {
  beforeEach(() => {
    invalidateSyncConfig(SHOP);
    db.shopSettings.findUnique.mockResolvedValue(shopSettingsRow());
    db.variantLink.findMany.mockResolvedValue([variantLinkRow()]);
    // The SET path now runs through the durable @idempotent runner (B2b-2): its
    // terminal-aware begin and guarded transitions are single conditional
    // updateMany writes that must match exactly one row. The default mock returns
    // { count: 0 } (a lost race), so a sendable begin needs an explicit win. The
    // default upsert already returns the create fields (stored body/verification),
    // which the runner sends verbatim.
    db.providerOperation.updateMany.mockResolvedValue({ count: 1 });
    // mockImplementation, not mockResolvedValue: a Response body can only be
    // read once, so a test whose batch splits into multiple calls needs a
    // fresh Response per call rather than the same object replayed.
    adminGraphqlMock.mockImplementation(async () =>
      jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
    );
  });

  it("does nothing when sync is disabled — no Prisma or Shopify call beyond the settings read", async () => {
    db.shopSettings.findUnique.mockResolvedValue(
      shopSettingsRow({ inventorySyncEnabled: false }),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.findMany).not.toHaveBeenCalled();
  });

  it("reads cached precision and refuses to write a fraction-capable variation", async () => {
    // End-to-end proof that the HOT PATH consults SquareVariation
    // .measurementPrecision, not just that the pure planner would if handed it:
    // a planner-only fix leaves this failing because the link load never
    // supplies the precision. The link is baselined and the count is whole, so
    // every other gate passes — only the unit's precision stops the write.
    db.squareVariation.findMany.mockResolvedValue([
      { squareVariationId: "VAR1", measurementPrecision: 2 },
    ]);

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    // The refusal is observable rather than a silent no-op.
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
      }),
    });
    // Scoped to this shop, like every other shop-owned read.
    expect(db.squareVariation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ shop: SHOP }),
      }),
    );
  });

  it("writes the staged batch and advances the watermark on success", async () => {
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    const [, options] = adminGraphqlMock.mock.calls[0];
    expect(options.variables.input.quantities[0]).toEqual({
      inventoryItemId: "gid://shopify/InventoryItem/1",
      locationId: SHOPIFY_LOCATION_GID,
      quantity: 9,
      changeFromQuantity: 5,
    });

    // Guarded advance: the watermark only moves if it still equals the value
    // the entry was staged against, so a reverse-path write that landed in
    // between is never stomped.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 9, lastSyncedAt: expect.any(Date) },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "SUCCESS",
        delta: 1,
      }),
    });
  });

  it("logs the HTTP status when the offline session throws a bare Response, not [object Response]", async () => {
    // unauthenticated.admin(shop) throws a BARE `Response` when a shop's
    // offline token cannot be refreshed (refresh-token.ts turns a failed
    // refresh into `new Response(undefined, { status: 500 })`). That is the
    // production sync path, and String()ing one wrote the literal
    // "[object Response]" into the SyncEvent the merchant and the operator both
    // read, hiding an expired session behind an unactionable string.
    vi.mocked(unauthenticated.admin).mockRejectedValueOnce(
      new Response(undefined, {
        status: 500,
        statusText: "Internal Server Error",
      }),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "ERROR",
        error: "HTTP 500 Internal Server Error",
      }),
    });
  });

  it("refuses a fractional count: no Shopify write, and a CONFLICT telemetry event (P1-5.2)", async () => {
    await pushSquareCountsToShopify(SHOP, [count({ quantity: "2.4" })]);

    // Nothing is written to Shopify — the fractional count is never rounded in.
    expect(adminGraphqlMock).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    // ...but the refusal is observable rather than a silent no-op.
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
        delta: 1,
      }),
    });
  });

  it("resolves a CAS-stale entry by adopting Shopify's actual value, then retries the remainder", async () => {
    db.variantLink.findMany.mockResolvedValue([
      variantLinkRow({ id: "link-1", squareVariationId: "VAR1" }),
      variantLinkRow({
        id: "link-2",
        squareVariationId: "VAR2",
        inventoryItemId: "gid://shopify/InventoryItem/2",
      }),
    ]);

    adminGraphqlMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            inventorySetQuantities: {
              userErrors: [
                {
                  code: "CHANGE_FROM_QUANTITY_STALE",
                  field: ["input", "quantities", "0"],
                  message: "stale",
                },
              ],
            },
          },
        }),
      )
      // readActualAvailable for the stale entry (link-1).
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            inventoryItem: {
              inventoryLevel: { quantities: [{ name: "available", quantity: 4 }] },
            },
          },
        }),
      )
      // Retry of the remainder (link-2).
      .mockResolvedValueOnce(
        jsonResponse({ data: { inventorySetQuantities: { userErrors: [] } } }),
      );

    await pushSquareCountsToShopify(SHOP, [
      count({ catalog_object_id: "VAR1", quantity: "9" }),
      count({ catalog_object_id: "VAR2", quantity: "11" }),
    ]);

    expect(adminGraphqlMock).toHaveBeenCalledTimes(3);

    // The stale entry adopts Shopify's actual value as its watermark — no
    // stock write of its own — and is logged as a CONFLICT, not an ERROR.
    // Guarded: the adopt only lands if the watermark is still the staged
    // base, so it can't rewind a newer reverse-path advance.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-1", lastSyncedQty: 5 },
      data: { lastSyncedQty: 4, lastSyncedAt: expect.any(Date) },
    });
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "CONFLICT",
        variantLinkId: "link-1",
        toQty: 4,
      }),
    });

    // The remainder (link-2) still gets pushed and its watermark advanced
    // through the guarded update.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: { id: "link-2", lastSyncedQty: 5 },
      data: { lastSyncedQty: 11, lastSyncedAt: expect.any(Date) },
    });
  });

  it("logs an ERROR SyncEvent when the conflict read comes back unparseable", async () => {
    // A CAS conflict whose follow-up read returns a 200 carrying something that
    // is not JSON (an edge/proxy error page) is NOT the same as "Shopify
    // declined to answer". A non-2xx returns null and the caller deliberately
    // leaves the watermark alone; an unparseable body is a response nobody can
    // reason about, so it must throw into resolveStaleEntries' catch and become
    // an ERROR SyncEvent. Swallowing it as null would leave the conflict
    // unresolved with zero telemetry, which is strictly worse than the pre-
    // policy code, where `await response.json()` threw.
    db.variantLink.findMany.mockResolvedValue([
      variantLinkRow({ id: "link-1", squareVariationId: "VAR1" }),
    ]);

    adminGraphqlMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            inventorySetQuantities: {
              userErrors: [
                {
                  code: "CHANGE_FROM_QUANTITY_STALE",
                  field: ["input", "quantities", "0"],
                  message: "stale",
                },
              ],
            },
          },
        }),
      )
      // readActualAvailable for the stale entry: HTTP 200, HTML body.
      .mockImplementation(
        async () =>
          new Response("<html><body>502 Bad Gateway</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
      );

    await pushSquareCountsToShopify(SHOP, [
      count({ catalog_object_id: "VAR1", quantity: "9" }),
    ]);

    // No watermark moved: the conflict was neither resolved nor papered over.
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "SQUARE_TO_SHOPIFY",
        status: "ERROR",
        variantLinkId: "link-1",
        error: expect.stringContaining("unparseable"),
      }),
    });
  });

  it("retries once on a transport failure, then logs an ERROR and leaves watermarks untouched", async () => {
    adminGraphqlMock
      .mockRejectedValueOnce(new Error("network blip"))
      .mockRejectedValueOnce(new Error("network blip again"));

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).toHaveBeenCalledTimes(2);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });

  it("drops the whole batch on a non-CAS userError, without retrying or advancing watermarks", async () => {
    adminGraphqlMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          inventorySetQuantities: {
            userErrors: [{ code: "SOME_OTHER_ERROR", message: "nope" }],
          },
        },
      }),
    );

    await pushSquareCountsToShopify(SHOP, [count({ quantity: "9" })]);

    expect(adminGraphqlMock).toHaveBeenCalledTimes(1);
    expect(db.variantLink.update).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
    expect(db.syncEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "SQUARE_TO_SHOPIFY", status: "ERROR" }),
    });
  });
});
