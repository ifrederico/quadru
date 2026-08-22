import { describe, expect, it } from "vitest";

import {
  buildBulkUpdateInput,
  parseBulkItemEdit,
  type BulkEditableItemRow,
  type BulkItemEdit,
} from "../app/.server/square/bulk-edit";
import {
  SquareItemChangedError,
  SquareItemValidationError,
} from "../app/.server/square/catalog-mutations";

function makeItemRow(): BulkEditableItemRow {
  return {
    squareItemId: "ITEM1",
    presentAtAllLocations: false,
    locationIds: ["LOC1", "LOC2"],
    currency: "USD",
    rawJson: {
      type: "ITEM",
      id: "ITEM1",
      version: 123,
      item_data: {
        name: "Tea",
        buyer_facing_name: "Ceremonial tea",
        description_html: "<p>Rich <b>formatting</b></p>",
        tax_ids: ["TAX1", "TAX2"],
        categories: [{ id: "CAT1" }, { id: "CAT2" }],
        reporting_category: { id: "CAT2" },
        modifier_list_info: [
          { modifier_list_id: "MOD1", enabled: true },
          { modifier_list_id: "MOD2", enabled: false },
        ],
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
      {
        squareVariationId: "VAR2",
        name: "Bag",
        sku: null,
        currency: "USD",
        rawJson: {
          type: "ITEM_VARIATION",
          id: "VAR2",
          item_variation_data: {
            name: "Bag",
            pricing_type: "VARIABLE_PRICING",
          },
        },
      },
    ],
  };
}

function makeEdit(overrides: Partial<BulkItemEdit> = {}): BulkItemEdit {
  return {
    squareItemId: "ITEM1",
    version: "123",
    name: "Tea",
    status: "ACTIVE",
    variations: [
      { id: "VAR1", sku: "TEA-1", price: "12.50" },
      { id: "VAR2", sku: "", price: "" },
    ],
    ...overrides,
  };
}

describe("buildBulkUpdateInput", () => {
  it("round-trips every field the grid cannot touch from the cached object", () => {
    const input = buildBulkUpdateInput(makeItemRow(), makeEdit());

    expect(input.taxIds).toEqual(["TAX1", "TAX2"]);
    expect(input.categoryIds).toEqual(["CAT1", "CAT2"]);
    expect(input.modifierListIds).toEqual(["MOD1"]);
    expect(input.buyerFacingName).toBe("Ceremonial tea");
    expect(input.presentAtAllLocations).toBe(false);
    expect(input.locationIds).toEqual(["LOC1", "LOC2"]);
    expect(input.customAttributes).toEqual([]);
    // null = leave Square's description_html untouched — the cache only has
    // plaintext, so any string here would flatten rich formatting.
    expect(input.description).toBeNull();
    expect(input.variations[0]).toMatchObject({
      id: "VAR1",
      name: "Tin",
      gtin: "123456789012",
      currency: "USD",
    });
  });

  it("takes the version from the edit, not the cached row", () => {
    const input = buildBulkUpdateInput(
      makeItemRow(),
      makeEdit({ version: "999" }),
    );
    expect(input.version).toBe("999");
  });

  it("applies edited name, status, sku and price", () => {
    const input = buildBulkUpdateInput(
      makeItemRow(),
      makeEdit({
        name: "Tea Deluxe",
        status: "ARCHIVED",
        variations: [
          { id: "VAR1", sku: "TEA-1X", price: "15.00" },
          { id: "VAR2", sku: "", price: "" },
        ],
      }),
    );

    expect(input.name).toBe("Tea Deluxe");
    expect(input.status).toBe("ARCHIVED");
    expect(input.variations[0]).toMatchObject({
      sku: "TEA-1X",
      price: "15.00",
    });
    // Empty price on a variable-priced variation keeps it variable.
    expect(input.variations[1]).toMatchObject({ id: "VAR2", price: "" });
  });

  it("leaves categories untouched when categoryId is absent", () => {
    const input = buildBulkUpdateInput(makeItemRow(), makeEdit());
    expect(input.categoryIds).toEqual(["CAT1", "CAT2"]);
  });

  it("replaces all categories with the chosen one", () => {
    const input = buildBulkUpdateInput(
      makeItemRow(),
      makeEdit({ categoryId: "CAT9" }),
    );
    expect(input.categoryIds).toEqual(["CAT9"]);
  });

  it("clears categories when categoryId is an empty string", () => {
    const input = buildBulkUpdateInput(
      makeItemRow(),
      makeEdit({ categoryId: "" }),
    );
    expect(input.categoryIds).toEqual([]);
  });

  it("omits variations the grid did not submit so they pass through untouched", () => {
    const input = buildBulkUpdateInput(
      makeItemRow(),
      makeEdit({ variations: [{ id: "VAR1", sku: "TEA-1", price: "12.50" }] }),
    );
    expect(input.variations.map((variation) => variation.id)).toEqual(["VAR1"]);
  });

  it("rejects an edit naming a variation the cache no longer has", () => {
    expect(() =>
      buildBulkUpdateInput(
        makeItemRow(),
        makeEdit({ variations: [{ id: "GONE", sku: "", price: "" }] }),
      ),
    ).toThrow(SquareItemChangedError);
  });
});

describe("parseBulkItemEdit", () => {
  it("accepts a well-formed edit and preserves the optional categoryId", () => {
    const parsed = parseBulkItemEdit({ ...makeEdit(), categoryId: "" });
    expect(parsed.categoryId).toBe("");
    expect(parsed.variations).toHaveLength(2);
  });

  it("keeps categoryId absent when it was not sent", () => {
    const parsed = parseBulkItemEdit(makeEdit());
    expect("categoryId" in parsed).toBe(false);
  });

  it("rejects a missing version", () => {
    expect(() => parseBulkItemEdit({ ...makeEdit(), version: "" })).toThrow(
      SquareItemValidationError,
    );
  });

  it("rejects an unknown status", () => {
    expect(() => parseBulkItemEdit({ ...makeEdit(), status: "DRAFT" })).toThrow(
      SquareItemValidationError,
    );
  });
});
