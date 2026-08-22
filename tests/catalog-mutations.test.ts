import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";
import { jsonResponse, makeSquareConnection } from "./helpers/square-fixtures";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  SquareCatalogWritePermissionError,
  SquareItemChangedError,
  SquareItemValidationError,
  archiveSquareItem,
  deleteSquareItem,
  moneyToMinorUnits,
  parseSquareItemUpdateInput,
  unarchiveSquareItem,
  updateSquareItem,
} from "../app/.server/square/catalog-mutations";
import { ItemNotFoundError } from "../app/.server/square/refresh";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a";
const ITEM_ID = "ITEM1";

const activeItem = {
  type: "ITEM",
  id: ITEM_ID,
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-02T00:00:00Z",
  is_deleted: false,
  version: 123,
  present_at_all_locations: true,
  item_data: {
    name: "Tea",
    is_archived: false,
    variations: [
      {
        type: "ITEM_VARIATION",
        id: "VAR1",
        created_at: "2026-07-01T00:00:00Z",
        updated_at: "2026-07-02T00:00:00Z",
        is_deleted: false,
        version: 123,
        item_variation_data: {
          item_id: ITEM_ID,
          name: "Regular",
          pricing_type: "FIXED_PRICING",
        },
      },
    ],
  },
};

beforeEach(() => {
  db.squareConnection.findUnique.mockResolvedValue(makeSquareConnection(SHOP));
  db.squareItem.findUnique.mockResolvedValue({
    id: "row-1",
    shop: SHOP,
    squareItemId: ITEM_ID,
  });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("catalog mutation guards", () => {
  it("never sends an item ID to Square unless it is cached for this shop", async () => {
    db.squareItem.findUnique.mockResolvedValue(null);

    await expect(deleteSquareItem(SHOP, ITEM_ID)).rejects.toBeInstanceOf(
      ItemNotFoundError,
    );

    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires the ITEMS_WRITE grant before calling Square", async () => {
    db.squareConnection.findUnique.mockResolvedValue(
      makeSquareConnection(SHOP, { scopes: "ITEMS_READ" }),
    );

    await expect(archiveSquareItem(SHOP, ITEM_ID)).rejects.toBeInstanceOf(
      SquareCatalogWritePermissionError,
    );

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("archiveSquareItem", () => {
  it("archives the full current Square item and updates the cached status", async () => {
    const archivedItem = {
      ...activeItem,
      version: 124,
      updated_at: "2026-07-03T00:00:00Z",
      item_data: { ...activeItem.item_data, is_archived: true },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v2/catalog/object/${ITEM_ID}`) && !init?.method) {
        return jsonResponse({ object: activeItem });
      }
      if (url.endsWith("/v2/catalog/object") && init?.method === "POST") {
        return jsonResponse({ catalog_object: archivedItem });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    await archiveSquareItem(SHOP, ITEM_ID);

    const upsertRequest = fetchMock.mock.calls[1][1];
    const body = JSON.parse(String(upsertRequest?.body));
    expect(body.idempotency_key).toEqual(expect.any(String));
    expect(body.object).toMatchObject({
      type: "ITEM",
      id: ITEM_ID,
      version: 123,
      present_at_all_locations: true,
      item_data: {
        name: "Tea",
        is_archived: true,
        variations: [
          {
            type: "ITEM_VARIATION",
            id: "VAR1",
            version: 123,
          },
        ],
      },
    });
    expect(body.object).not.toHaveProperty("created_at");
    expect(body.object).not.toHaveProperty("updated_at");
    expect(body.object).not.toHaveProperty("is_deleted");
    expect(body.object.item_data.variations[0]).not.toHaveProperty(
      "created_at",
    );

    // Revision-guarded write (to-do.md P2-6.1): updateMany, whose WHERE also
    // refuses the write if the cache already holds a NEWER Square revision.
    expect(db.squareItem.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ shop: SHOP, squareItemId: ITEM_ID }),
      data: expect.objectContaining({
        status: "ARCHIVED",
        version: 124n,
        rawJson: archivedItem,
        refreshError: null,
      }),
    });
  });
});

describe("unarchiveSquareItem", () => {
  it("clears is_archived and reactivates the cached row", async () => {
    const archivedItem = {
      ...activeItem,
      item_data: { ...activeItem.item_data, is_archived: true },
    };
    const unarchivedItem = {
      ...archivedItem,
      version: 124,
      item_data: { ...archivedItem.item_data, is_archived: false },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v2/catalog/object/${ITEM_ID}`) && !init?.method) {
        return jsonResponse({ object: archivedItem });
      }
      if (url.endsWith("/v2/catalog/object") && init?.method === "POST") {
        return jsonResponse({ catalog_object: unarchivedItem });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    await unarchiveSquareItem(SHOP, ITEM_ID);

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.object.item_data.is_archived).toBe(false);
    expect(db.squareItem.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ shop: SHOP, squareItemId: ITEM_ID }),
      data: expect.objectContaining({
        status: "ACTIVE",
        version: 124n,
        rawJson: unarchivedItem,
      }),
    });
  });
});

describe("Square item editor input", () => {
  function validInput() {
    return {
      version: "123",
      status: "ACTIVE",
      name: "Tea",
      buyerFacingName: "Ceremonial tea",
      description: "Stone-ground green tea",
      taxIds: [],
      categoryIds: [],
      modifierListIds: [],
      presentAtAllLocations: true,
      locationIds: [],
      variations: [
        {
          id: "VAR1",
          name: "Regular",
          sku: "TEA-1",
          gtin: "123456789012",
          price: "12.50",
          currency: "USD",
        },
      ],
      customAttributes: [],
    };
  }

  it("normalizes the editor payload and keeps optional arrays empty", () => {
    const parsed = parseSquareItemUpdateInput({
      ...validInput(),
      name: "  Tea  ",
      taxIds: ["TAX1", "TAX1"],
    });

    expect(parsed.name).toBe("Tea");
    expect(parsed.taxIds).toEqual(["TAX1"]);
    expect(parsed.variations[0]).toMatchObject({
      gtin: "123456789012",
      price: "12.50",
      currency: "USD",
    });
  });

  it("requires an item name", () => {
    expect(() =>
      parseSquareItemUpdateInput({ ...validInput(), name: "   " }),
    ).toThrow(SquareItemValidationError);
  });

  it("rejects an unknown catalog status", () => {
    expect(() =>
      parseSquareItemUpdateInput({ ...validInput(), status: "DRAFT" }),
    ).toThrow("Item status is invalid.");
    expect(() =>
      parseSquareItemUpdateInput({ ...validInput(), status: "SOLD_OUT" }),
    ).toThrow("Item status is invalid.");
  });

  it("rejects a dashboard-incompatible GTIN", () => {
    const input = validInput();
    input.variations[0].gtin = "ABC-123";

    expect(() => parseSquareItemUpdateInput(input)).toThrow(
      "GTIN must contain 12 to 14 digits.",
    );
  });

  it("converts decimal prices to currency minor units without floating-point drift", () => {
    expect(moneyToMinorUnits("12.50", "USD")).toBe(1250);
    expect(moneyToMinorUnits("1250", "JPY")).toBe(1250);
    expect(() => moneyToMinorUnits("12.345", "USD")).toThrow(
      "Price can have at most 2 decimal places",
    );
  });
});

describe("updateSquareItem", () => {
  it("patches editable fields while stripping Square response-only properties", async () => {
    const liveItem = {
      ...activeItem,
      present_at_all_locations: true,
      custom_attribute_values: {
        existing: {
          key: "existing",
          name: "Existing",
          type: "STRING",
          custom_attribute_definition_id: "DEF1",
          string_value: "keep",
        },
      },
      item_data: {
        ...activeItem.item_data,
        description_plaintext: "Old description",
        channels: ["CHANNEL1"],
        product_type: "REGULAR",
        variations: activeItem.item_data.variations.map((variation) => ({
          ...variation,
          item_variation_data: {
            ...variation.item_variation_data,
            ordinal: 0,
            channels: ["CHANNEL1"],
            sku: "OLD-SKU",
            sellable: true,
          },
        })),
      },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v2/catalog/object/${ITEM_ID}`) && !init?.method) {
        return jsonResponse({ object: liveItem });
      }
      if (url.endsWith("/v2/catalog/object") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return jsonResponse({
          catalog_object: { ...body.object, version: 124 },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const editor = parseSquareItemUpdateInput({
      version: "123",
      status: "ARCHIVED",
      name: "Tea Deluxe",
      buyerFacingName: "Ceremonial tea",
      description: "First line\nSecond line",
      taxIds: ["TAX1"],
      categoryIds: ["CAT1", "CAT2"],
      modifierListIds: ["MODIFIERS1"],
      presentAtAllLocations: false,
      locationIds: ["LOC1"],
      variations: [
        {
          id: "VAR1",
          name: "Tin",
          sku: "TEA-1",
          gtin: "123456789012",
          price: "12.50",
          currency: "USD",
        },
      ],
      customAttributes: [{ key: "origin", type: "STRING", value: "Japan" }],
    });

    await updateSquareItem(SHOP, ITEM_ID, editor);

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.object).toMatchObject({
      type: "ITEM",
      id: ITEM_ID,
      version: 123,
      present_at_all_locations: false,
      present_at_location_ids: ["LOC1"],
      custom_attribute_values: {
        existing: { string_value: "keep" },
        origin: { string_value: "Japan" },
      },
      item_data: {
        name: "Tea Deluxe",
        is_archived: true,
        buyer_facing_name: "Ceremonial tea",
        description_html: "<p>First line<br>Second line</p>",
        product_type: "REGULAR",
        is_taxable: true,
        tax_ids: ["TAX1"],
        categories: [{ id: "CAT1" }, { id: "CAT2" }],
        reporting_category: { id: "CAT1" },
        modifier_list_info: [{ modifier_list_id: "MODIFIERS1", enabled: true }],
        variations: [
          {
            type: "ITEM_VARIATION",
            id: "VAR1",
            version: 123,
            item_variation_data: {
              item_id: ITEM_ID,
              name: "Tin",
              sku: "TEA-1",
              upc: "123456789012",
              sellable: true,
              pricing_type: "FIXED_PRICING",
              price_money: { amount: 1250, currency: "USD" },
            },
          },
        ],
      },
    });
    expect(body.object.item_data).not.toHaveProperty("description_plaintext");
    expect(body.object.item_data).not.toHaveProperty("channels");
    expect(
      body.object.item_data.variations[0].item_variation_data,
    ).not.toHaveProperty("ordinal");
    expect(
      body.object.item_data.variations[0].item_variation_data,
    ).not.toHaveProperty("channels");
  });

  it("unarchives an item through the editor status", async () => {
    const archivedItem = {
      ...activeItem,
      item_data: { ...activeItem.item_data, is_archived: true },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v2/catalog/object/${ITEM_ID}`) && !init?.method) {
        return jsonResponse({ object: archivedItem });
      }
      if (url.endsWith("/v2/catalog/object") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return jsonResponse({
          catalog_object: { ...body.object, version: 124 },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });
    const editor = parseSquareItemUpdateInput({
      version: "123",
      status: "ACTIVE",
      name: "Tea",
      buyerFacingName: "",
      description: "",
      taxIds: [],
      categoryIds: [],
      modifierListIds: [],
      presentAtAllLocations: true,
      locationIds: [],
      variations: [
        {
          id: "VAR1",
          name: "Regular",
          sku: "",
          gtin: "",
          price: "",
          currency: "USD",
        },
      ],
      customAttributes: [],
    });

    await updateSquareItem(SHOP, ITEM_ID, editor);

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.object.item_data.is_archived).toBe(false);
  });

  it("leaves description_html untouched when description is null", async () => {
    const liveItem = {
      ...activeItem,
      item_data: {
        ...activeItem.item_data,
        description_html: "<p>Rich <b>formatting</b></p>",
      },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/v2/catalog/object/${ITEM_ID}`) && !init?.method) {
        return jsonResponse({ object: liveItem });
      }
      if (url.endsWith("/v2/catalog/object") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return jsonResponse({
          catalog_object: { ...body.object, version: 124 },
        });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const editor = parseSquareItemUpdateInput({
      version: "123",
      status: "ACTIVE",
      name: "Tea",
      buyerFacingName: "",
      description: null,
      taxIds: [],
      categoryIds: [],
      modifierListIds: [],
      presentAtAllLocations: true,
      locationIds: [],
      variations: [
        {
          id: "VAR1",
          name: "Regular",
          sku: "",
          gtin: "",
          price: "",
          currency: "USD",
        },
      ],
      customAttributes: [],
    });
    expect(editor.description).toBeNull();

    await updateSquareItem(SHOP, ITEM_ID, editor);

    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(body.object.item_data.description_html).toBe(
      "<p>Rich <b>formatting</b></p>",
    );
  });

  it("rejects a stale form before sending an upsert", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ object: activeItem }));
    const editor = parseSquareItemUpdateInput({
      version: "122",
      status: "ACTIVE",
      name: "Tea",
      buyerFacingName: "",
      description: "",
      taxIds: [],
      categoryIds: [],
      modifierListIds: [],
      presentAtAllLocations: true,
      locationIds: [],
      variations: [
        {
          id: "VAR1",
          name: "Regular",
          sku: "",
          gtin: "",
          price: "10.00",
          currency: "USD",
        },
      ],
      customAttributes: [],
    });

    await expect(
      updateSquareItem(SHOP, ITEM_ID, editor),
    ).rejects.toBeInstanceOf(SquareItemChangedError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("deleteSquareItem", () => {
  it("deletes the Square item before removing its cached row", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      jsonResponse({ deleted_object_ids: [ITEM_ID, "VAR1"] }),
    );

    await deleteSquareItem(SHOP, ITEM_ID);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/v2/catalog/object/${ITEM_ID}`),
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
  });

  it("removes a stale cached row when Square says the item is already gone", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ errors: [{ code: "NOT_FOUND" }] }, 404),
    );

    await deleteSquareItem(SHOP, ITEM_ID);

    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: [ITEM_ID] } },
    });
  });

  it("drops the cache row and tombstones the link in ONE transaction", async () => {
    // Regression (P1-4.2): the cache delete and the link delete used to be two
    // independent statements, so a crash between them left an ACTIVE
    // ProductLink pointing at a Square item that no longer exists — exactly the
    // orphan the lifecycle exists to prevent.
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ deleted_object_ids: [ITEM_ID] }),
    );
    vi.mocked(db.productLink.findMany).mockResolvedValue([
      { id: "LINK_1", source: "EXPORT" },
    ]);

    await deleteSquareItem(SHOP, ITEM_ID);

    expect(db.$transaction).toHaveBeenCalled();
    // Only ACTIVE links are considered, and the link is TOMBSTONED, not
    // hard-deleted: the audit trail survives, and a re-export still works
    // because recordProductLink clears whatever row holds the unique slot.
    expect(db.productLink.findMany).toHaveBeenCalledWith({
      where: { shop: SHOP, status: "ACTIVE", squareItemId: { in: [ITEM_ID] } },
      select: { id: true, source: true },
    });
    const [updateArgs] = db.productLink.updateMany.mock.calls[0];
    // The write repeats the read's shop + ACTIVE predicate so a concurrent
    // tombstone or merchant disconnect can't be clobbered under READ COMMITTED.
    expect(updateArgs.where).toEqual({
      shop: SHOP,
      id: { in: ["LINK_1"] },
      status: "ACTIVE",
    });
    expect(updateArgs.data.status).toBe("TARGET_DELETED");
    expect(updateArgs.data.statusReason).toBe("Square item deleted from Quadru");
    expect(db.productLink.deleteMany).not.toHaveBeenCalled();
  });
});
