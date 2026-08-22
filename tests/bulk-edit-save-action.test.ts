import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// A save whose post-write refreshSingleItem failed still hands the client
// Square's live version, so the client can end up holding a version the cache
// never saw. buildBulkUpdateInput merges onto that cache, and an edit that
// leaves Category alone rebuilds categoryIds from it — which would push the
// pre-edit categories back to Square. The action has to refuse the merge.
const { authenticateMock, updateSquareItemMock, refreshSingleItemMock } =
  vi.hoisted(() => ({
    authenticateMock: vi.fn(),
    updateSquareItemMock: vi.fn(),
    refreshSingleItemMock: vi.fn(),
  }));

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateMock },
  unauthenticated: { admin: vi.fn() },
}));
vi.mock("../app/.server/square/catalog-mutations", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/square/catalog-mutations")
    >();
  return { ...actual, updateSquareItem: updateSquareItemMock };
});
vi.mock("../app/.server/square/refresh", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/square/refresh")>();
  return { ...actual, refreshSingleItem: refreshSingleItemMock };
});
// The route only imports the compare cache's invalidation hook.
vi.mock("../app/.server/catalog-compare", () => ({
  clearComparisonContextCache: vi.fn(),
}));

// Imported by the route module for its components; irrelevant to the action.
vi.mock("@shopify/app-bridge-react", () => ({
  useAppBridge: () => ({}),
  SaveBar: () => null,
}));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

import prisma from "../app/db.server";
import type { BulkItemEdit } from "../app/.server/square/bulk-edit";
import { action } from "../app/routes/app.square_.bulk-edit";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";
const ITEM_ID = "ITEM1";

function cachedItem(version: bigint) {
  return {
    shop: SHOP,
    squareItemId: ITEM_ID,
    version,
    presentAtAllLocations: false,
    locationIds: ["LOC1"],
    currency: "USD",
    rawJson: {
      type: "ITEM",
      id: ITEM_ID,
      item_data: {
        name: "Tea",
        buyer_facing_name: "Ceremonial tea",
        tax_ids: ["TAX1"],
        categories: [{ id: "CAT1" }],
        reporting_category: { id: "CAT1" },
      },
    },
    variations: [
      {
        squareVariationId: "VAR1",
        name: "Tin",
        sku: "TEA-1",
        currency: "USD",
        rawJson: {
          type: "ITEM_VARIATION",
          id: "VAR1",
          item_variation_data: {
            name: "Tin",
            sku: "TEA-1",
            upc: "123456789012",
            pricing_type: "FIXED_PRICING",
            price_money: { amount: 1250, currency: "USD" },
          },
        },
      },
    ],
  };
}

// Category deliberately untouched: the shape whose categoryIds come from the
// cached object rather than the edit.
function edit(version: string): BulkItemEdit {
  return {
    squareItemId: ITEM_ID,
    version,
    name: "Tea",
    status: "ACTIVE",
    variations: [{ id: "VAR1", sku: "TEA-1", price: "12.50" }],
  };
}

function saveRequest(payload: BulkItemEdit): ActionFunctionArgs {
  const body = new FormData();
  body.set("intent", "save-item");
  body.set("squareItemId", payload.squareItemId);
  body.set("edit", JSON.stringify(payload));
  return {
    request: new Request("https://quadru.test/app/square/bulk-edit", {
      method: "POST",
      body,
    }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs;
}

beforeEach(() => {
  authenticateMock.mockResolvedValue({ session: { shop: SHOP } });
  updateSquareItemMock.mockResolvedValue({ version: 2 });
  refreshSingleItemMock.mockResolvedValue(undefined);
});

describe("bulk edit save guards its merge base", () => {
  it("refuses a save whose cached row is not the version the edit was composed against", async () => {
    db.squareItem.findUnique.mockResolvedValue(cachedItem(1n));

    const result = (await action(saveRequest(edit("2")))) as {
      saved: boolean;
      code?: string;
      error?: string;
    };

    expect(result.saved).toBe(false);
    expect(result.code).toBe("changed");
    expect(result.error).toMatch(/reload this page/i);
    // Nothing reached Square, so the stale categories were never written back.
    expect(updateSquareItemMock).not.toHaveBeenCalled();
  });

  it("saves when the cached row is the version the edit was composed against", async () => {
    db.squareItem.findUnique.mockResolvedValue(cachedItem(1n));

    const result = (await action(saveRequest(edit("1")))) as {
      saved: boolean;
      newVersion?: string;
    };

    expect(result.saved).toBe(true);
    expect(result.newVersion).toBe("2");
    expect(updateSquareItemMock).toHaveBeenCalledTimes(1);
  });
});
