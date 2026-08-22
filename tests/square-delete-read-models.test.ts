import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

// A merchant-initiated Square delete has TWO read models to invalidate, and the
// audit found only one of them wired up (to-do.md P1-4.2): the in-process
// comparison cache was cleared, but SidekickSkuEntry — a durable table — kept
// its SQUARE rows for the item until the next Square refresh, so Sidekick could
// answer a SKU lookup with an item the merchant had just deleted. Both routes
// that expose the delete are covered, because the Library and the Catalog run
// the same operation from different surfaces.
const {
  authenticateMock,
  deleteSquareItemMock,
  archiveSquareItemMock,
  unarchiveSquareItemMock,
  clearComparisonContextCacheMock,
  refreshSidekickSquareIndexInBackgroundMock,
  deleteSidekickShopifyProductsMock,
} = vi.hoisted(() => ({
  authenticateMock: vi.fn(),
  deleteSquareItemMock: vi.fn(async () => {}),
  archiveSquareItemMock: vi.fn(async () => {}),
  unarchiveSquareItemMock: vi.fn(async () => {}),
  clearComparisonContextCacheMock: vi.fn(),
  refreshSidekickSquareIndexInBackgroundMock: vi.fn(),
  deleteSidekickShopifyProductsMock: vi.fn(async () => {}),
}));

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: authenticateMock },
}));
vi.mock("../app/.server/square/catalog-mutations", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../app/.server/square/catalog-mutations")
    >();
  return {
    ...actual,
    deleteSquareItem: deleteSquareItemMock,
    archiveSquareItem: archiveSquareItemMock,
    unarchiveSquareItem: unarchiveSquareItemMock,
  };
});
vi.mock("../app/.server/catalog-compare", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/catalog-compare")>();
  return {
    ...actual,
    clearComparisonContextCache: clearComparisonContextCacheMock,
  };
});
vi.mock("../app/.server/sidekick-read-model", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../app/.server/sidekick-read-model")>();
  return {
    ...actual,
    refreshSidekickSquareIndexInBackground:
      refreshSidekickSquareIndexInBackgroundMock,
    deleteSidekickShopifyProducts: deleteSidekickShopifyProductsMock,
  };
});

// Imported by the route modules for their components; irrelevant to the action.
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({}) }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({
  boundary: { error: vi.fn(), headers: vi.fn() },
}));

import { action as catalogAction } from "../app/routes/app.catalog";
import { action as squareAction } from "../app/routes/app.square";

const SHOP = "shop-a.myshopify.com";

function itemRequest(
  intent: string,
  squareItemId = "SQ-ITEM-1",
): ActionFunctionArgs {
  const body = new FormData();
  body.set("intent", intent);
  body.set("squareItemId", squareItemId);
  return {
    request: new Request("https://quadru.test/app/square", {
      method: "POST",
      body,
    }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs;
}

function deleteRequest(squareItemId = "SQ-ITEM-1"): ActionFunctionArgs {
  return itemRequest("delete-item", squareItemId);
}

beforeEach(() => {
  vi.resetAllMocks();
  authenticateMock.mockResolvedValue({
    admin: { graphql: vi.fn() },
    session: { shop: SHOP },
  });
  deleteSquareItemMock.mockResolvedValue(undefined);
  archiveSquareItemMock.mockResolvedValue(undefined);
  unarchiveSquareItemMock.mockResolvedValue(undefined);
});

describe("merchant Square delete invalidates both read models (P1-4.2)", () => {
  it("refreshes the Sidekick SKU index from the Library's delete", async () => {
    const result = await squareAction(deleteRequest());

    expect(result).toEqual({ itemDeleted: true });
    expect(deleteSquareItemMock).toHaveBeenCalledWith(SHOP, "SQ-ITEM-1");
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
    // The point of the fix: without this the durable SQUARE rows outlive the
    // item they describe until the next Square refresh happens to run.
    expect(refreshSidekickSquareIndexInBackgroundMock).toHaveBeenCalledWith(
      SHOP,
    );
  });

  it("refreshes the Sidekick SKU index from the Catalog's delete", async () => {
    const result = await catalogAction(deleteRequest("SQ-ITEM-2"));

    expect(result).toEqual({ itemDeleted: true });
    expect(deleteSquareItemMock).toHaveBeenCalledWith(SHOP, "SQ-ITEM-2");
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
    expect(refreshSidekickSquareIndexInBackgroundMock).toHaveBeenCalledWith(
      SHOP,
    );
  });

  it("leaves the index alone when the delete failed", async () => {
    // A refused or failed delete removed nothing, so the index still describes
    // reality. Refreshing anyway would be harmless but dishonest: this asserts
    // the call sits after the awaited mutation, not before it.
    deleteSquareItemMock.mockRejectedValue(new Error("Square said no"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await squareAction(deleteRequest());

    expect(refreshSidekickSquareIndexInBackgroundMock).not.toHaveBeenCalled();
    expect(clearComparisonContextCacheMock).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

// Archiving is the SAME failure class as deleting, not a lesser one.
// setSquareItemArchived writes SquareItem.status into the local cache, and
// stageSquareVariations projects item.status straight into
// SidekickSkuEntry.status, so a lookup that HITS keeps reporting the old
// status, and a hit never self-heals, because sidekickResultNeedsRepair only
// fires on a miss. Clearing the in-process comparison cache fixes the Catalog's
// badges and nothing else.
describe("merchant Square archive invalidates both read models (P1-4.2)", () => {
  it("refreshes the Sidekick SKU index from the Library's archive", async () => {
    const result = await squareAction(itemRequest("archive-item"));

    expect(result).toEqual({ itemArchived: true });
    expect(archiveSquareItemMock).toHaveBeenCalledWith(SHOP, "SQ-ITEM-1");
    expect(clearComparisonContextCacheMock).toHaveBeenCalledWith(SHOP);
    expect(refreshSidekickSquareIndexInBackgroundMock).toHaveBeenCalledWith(
      SHOP,
    );
  });

  it("refreshes the Sidekick SKU index from the Library's unarchive", async () => {
    const result = await squareAction(itemRequest("unarchive-item"));

    expect(result).toEqual({ itemUnarchived: true });
    expect(unarchiveSquareItemMock).toHaveBeenCalledWith(SHOP, "SQ-ITEM-1");
    expect(refreshSidekickSquareIndexInBackgroundMock).toHaveBeenCalledWith(
      SHOP,
    );
  });

  it("refreshes the Sidekick SKU index from the Catalog's archive", async () => {
    const result = await catalogAction(itemRequest("archive-item", "SQ-ITEM-2"));

    expect(result).toEqual({ itemArchived: true });
    expect(archiveSquareItemMock).toHaveBeenCalledWith(SHOP, "SQ-ITEM-2");
    expect(refreshSidekickSquareIndexInBackgroundMock).toHaveBeenCalledWith(
      SHOP,
    );
  });

  it("leaves the index alone when the archive failed", async () => {
    // Placed after the awaited mutation, same as the delete: a refused archive
    // changed nothing, so the index still describes reality.
    archiveSquareItemMock.mockRejectedValue(new Error("Square said no"));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await squareAction(itemRequest("archive-item"));

    expect(refreshSidekickSquareIndexInBackgroundMock).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
