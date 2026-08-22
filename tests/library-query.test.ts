import { describe, expect, it } from "vitest";
import {
  buildItemOrderBy,
  buildItemWhere,
  buildKeysetWhere,
  decodeCursor,
  encodeCursor,
  parseCursorRequest,
  parseLibraryParams,
  type CursorRow,
} from "../app/.server/library-query";
import { UNCATEGORIZED } from "../app/lib/library";

// Pure URL-params -> Prisma where-clause mapping for the Item Library
// (app/.server/library-query.ts). No DB/network involved.

describe("parseLibraryParams", () => {
  it("trims values and turns empty strings into null", () => {
    const params = new URLSearchParams({
      q: "  widget  ",
      category: "",
      location: "   ",
      status: "ACTIVE",
      type: "",
    });

    expect(parseLibraryParams(params)).toEqual({
      q: "widget",
      category: null,
      location: null,
      status: "ACTIVE",
      type: null,
      sort: "updated-desc",
    });
  });

  it("defaults every filter to null when nothing is set", () => {
    expect(parseLibraryParams(new URLSearchParams())).toEqual({
      q: null,
      category: null,
      location: null,
      status: null,
      type: null,
      sort: "updated-desc",
    });
  });

  it("passes through a valid sort", () => {
    expect(
      parseLibraryParams(new URLSearchParams({ sort: "price-desc" })).sort,
    ).toBe("price-desc");
  });

  it("falls back to the default sort on garbage input", () => {
    expect(
      parseLibraryParams(new URLSearchParams({ sort: "nope-asc" })).sort,
    ).toBe("updated-desc");
    expect(parseLibraryParams(new URLSearchParams({ sort: "" })).sort).toBe(
      "updated-desc",
    );
  });
});

describe("buildItemWhere", () => {
  const shop = "shop-a.myshopify.com";

  it("scopes to just the shop when no filters are set", () => {
    const where = buildItemWhere(shop, {
      q: null,
      category: null,
      location: null,
      status: null,
      type: null,
    });

    expect(where).toEqual({ shop });
  });

  it("q alone produces a top-level OR (name or variation SKU)", () => {
    const where = buildItemWhere(shop, {
      q: "widget",
      category: null,
      location: null,
      status: null,
      type: null,
    });

    expect(where).toEqual({
      shop,
      OR: [
        { name: { contains: "widget", mode: "insensitive" } },
        {
          variations: {
            some: { sku: { contains: "widget", mode: "insensitive" } },
          },
        },
      ],
    });
  });

  it("the uncategorized sentinel matches items with no category", () => {
    const where = buildItemWhere(shop, {
      q: null,
      category: UNCATEGORIZED,
      location: null,
      status: null,
      type: null,
    });

    expect(where).toEqual({ shop, categorySquareId: null });
  });

  it("location alone produces a top-level OR (present everywhere or at this location)", () => {
    const where = buildItemWhere(shop, {
      q: null,
      category: null,
      location: "LOC1",
      status: null,
      type: null,
    });

    expect(where).toEqual({
      shop,
      OR: [{ presentAtAllLocations: true }, { locationIds: { has: "LOC1" } }],
    });
  });

  it("q + location combine as an AND of two OR groups, without key collision", () => {
    const where = buildItemWhere(shop, {
      q: "widget",
      category: null,
      location: "LOC1",
      status: null,
      type: null,
    }) as Record<string, unknown>;

    expect(where.OR).toBeUndefined();
    expect(Array.isArray(where.AND)).toBe(true);
    const andGroups = where.AND as Array<Record<string, unknown>>;
    expect(andGroups).toHaveLength(2);

    expect(andGroups).toContainEqual({
      OR: [
        { name: { contains: "widget", mode: "insensitive" } },
        {
          variations: {
            some: { sku: { contains: "widget", mode: "insensitive" } },
          },
        },
      ],
    });
    expect(andGroups).toContainEqual({
      OR: [{ presentAtAllLocations: true }, { locationIds: { has: "LOC1" } }],
    });
  });

  it("applies every filter together", () => {
    const where = buildItemWhere(shop, {
      q: "widget",
      category: "CAT1",
      location: "LOC1",
      status: "ACTIVE",
      type: "FOOD_AND_BEV",
    });

    expect(where).toEqual({
      shop,
      categorySquareId: "CAT1",
      status: "ACTIVE",
      itemType: "FOOD_AND_BEV",
      AND: [
        {
          OR: [
            { name: { contains: "widget", mode: "insensitive" } },
            {
              variations: {
                some: { sku: { contains: "widget", mode: "insensitive" } },
              },
            },
          ],
        },
        {
          OR: [
            { presentAtAllLocations: true },
            { locationIds: { has: "LOC1" } },
          ],
        },
      ],
    });
  });
});

describe("buildItemOrderBy", () => {
  it("appends id as the unique tie-breaker for name sorts", () => {
    expect(buildItemOrderBy("name-asc")).toEqual([
      { name: "asc" },
      { id: "asc" },
    ]);
    expect(buildItemOrderBy("name-desc")).toEqual([
      { name: "desc" },
      { id: "desc" },
    ]);
  });

  it("sorts price nulls last, with id (not name) as the tie-breaker", () => {
    expect(buildItemOrderBy("price-asc")).toEqual([
      { priceMinCents: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ]);
    expect(buildItemOrderBy("price-desc")).toEqual([
      { priceMinCents: { sort: "desc", nulls: "last" } },
      { id: "desc" },
    ]);
  });

  it("sorts createdAt (non-nullable) with a matching id direction", () => {
    expect(buildItemOrderBy("added-asc")).toEqual([
      { createdAt: "asc" },
      { id: "asc" },
    ]);
    expect(buildItemOrderBy("added-desc")).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });

  it("sorts sourceUpdatedAt (nullable) with nulls last and id tie-break", () => {
    expect(buildItemOrderBy("updated-desc")).toEqual([
      { sourceUpdatedAt: { sort: "desc", nulls: "last" } },
      { id: "desc" },
    ]);
    expect(buildItemOrderBy("updated-asc")).toEqual([
      { sourceUpdatedAt: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ]);
  });

  it("sorts category and location on their name columns, nulls last, id tie-break", () => {
    expect(buildItemOrderBy("category-asc")).toEqual([
      { categoryName: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ]);
    expect(buildItemOrderBy("location-desc")).toEqual([
      { locationsLabel: { sort: "desc", nulls: "last" } },
      { id: "desc" },
    ]);
  });

  it("sorts sku on skuMin, nulls last, id tie-break", () => {
    expect(buildItemOrderBy("sku-asc")).toEqual([
      { skuMin: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ]);
    expect(buildItemOrderBy("sku-desc")).toEqual([
      { skuMin: { sort: "desc", nulls: "last" } },
      { id: "desc" },
    ]);
  });

  it("inverts direction, id direction, AND the nulls position for a backward fetch", () => {
    // A Previous-page fetch reads the reversed order, then the loader flips the
    // rows back. Reversing ASC NULLS LAST => DESC NULLS FIRST.
    expect(buildItemOrderBy("name-asc", "backward")).toEqual([
      { name: "desc" },
      { id: "desc" },
    ]);
    expect(buildItemOrderBy("price-asc", "backward")).toEqual([
      { priceMinCents: { sort: "desc", nulls: "first" } },
      { id: "desc" },
    ]);
    // Reversing a DESC NULLS LAST natural sort => ASC NULLS FIRST.
    expect(buildItemOrderBy("price-desc", "backward")).toEqual([
      { priceMinCents: { sort: "asc", nulls: "first" } },
      { id: "asc" },
    ]);
  });
});

describe("buildKeysetWhere", () => {
  it("returns null when there is no cursor (first page)", () => {
    expect(buildKeysetWhere("name-asc", null, "forward")).toBeNull();
  });

  it("forward on a non-nullable ascending sort compares (name, id) with gt", () => {
    expect(
      buildKeysetWhere("name-asc", { value: "Mango", id: "id5" }, "forward"),
    ).toEqual({
      OR: [{ name: { gt: "Mango" } }, { name: "Mango", id: { gt: "id5" } }],
    });
  });

  it("backward flips the comparison to lt on both the column and the id", () => {
    expect(
      buildKeysetWhere("name-asc", { value: "Mango", id: "id5" }, "backward"),
    ).toEqual({
      OR: [{ name: { lt: "Mango" } }, { name: "Mango", id: { lt: "id5" } }],
    });
  });

  it("forward on a nullable sort sweeps the trailing NULL group past a non-null cursor", () => {
    expect(
      buildKeysetWhere("price-asc", { value: 500, id: "id5" }, "forward"),
    ).toEqual({
      OR: [
        { priceMinCents: { gt: 500 } },
        { priceMinCents: 500, id: { gt: "id5" } },
        { priceMinCents: null },
      ],
    });
  });

  it("a descending nullable sort still keeps NULLs last (forward)", () => {
    expect(
      buildKeysetWhere("price-desc", { value: 500, id: "id5" }, "forward"),
    ).toEqual({
      OR: [
        { priceMinCents: { lt: 500 } },
        { priceMinCents: 500, id: { lt: "id5" } },
        { priceMinCents: null },
      ],
    });
  });

  it("a null cursor forward walks only within the trailing NULL group", () => {
    expect(
      buildKeysetWhere("price-asc", { value: null, id: "id5" }, "forward"),
    ).toEqual({ priceMinCents: null, id: { gt: "id5" } });
  });

  it("a null cursor backward returns to the earlier NULLs and every non-null row", () => {
    // Reversed order puts NULLs first, so 'after' a null cursor is the rest of
    // the NULLs (smaller id) plus all the non-null rows that follow them.
    expect(
      buildKeysetWhere("price-asc", { value: null, id: "id5" }, "backward"),
    ).toEqual({
      OR: [
        { priceMinCents: null, id: { lt: "id5" } },
        { priceMinCents: { not: null } },
      ],
    });
  });

  it("forward on the sku sort sweeps the trailing NULL group past a non-null cursor", () => {
    expect(
      buildKeysetWhere("sku-asc", { value: "TEA-001", id: "id5" }, "forward"),
    ).toEqual({
      OR: [
        { skuMin: { gt: "TEA-001" } },
        { skuMin: "TEA-001", id: { gt: "id5" } },
        { skuMin: null },
      ],
    });
  });

  it("a null sku cursor forward walks only within the trailing NULL group", () => {
    expect(
      buildKeysetWhere("sku-asc", { value: null, id: "id5" }, "forward"),
    ).toEqual({ skuMin: null, id: { gt: "id5" } });
  });

  it("a null sku cursor backward returns to the earlier NULLs and every non-null row", () => {
    expect(
      buildKeysetWhere("sku-asc", { value: null, id: "id5" }, "backward"),
    ).toEqual({
      OR: [
        { skuMin: null, id: { lt: "id5" } },
        { skuMin: { not: null } },
      ],
    });
  });

  it("coerces a createdAt cursor's ISO string back to a Date for comparison", () => {
    const iso = "2026-01-15T12:00:00.000Z";
    expect(
      buildKeysetWhere("added-asc", { value: iso, id: "id5" }, "forward"),
    ).toEqual({
      OR: [
        { createdAt: { gt: new Date(iso) } },
        { createdAt: new Date(iso), id: { gt: "id5" } },
      ],
    });
  });
});

describe("cursor encode/decode", () => {
  const row: CursorRow = {
    id: "cuid-123",
    name: "Mango Black Tea",
    skuMin: "TEA-001",
    priceMinCents: 1299,
    categoryName: "Teas",
    locationsLabel: "Main St",
    createdAt: new Date("2026-01-15T12:00:00.000Z"),
    sourceUpdatedAt: new Date("2026-01-20T12:00:00.000Z"),
  };

  it("round-trips a name cursor", () => {
    const token = encodeCursor(row, "name-asc");
    expect(decodeCursor(token, "name-asc")).toEqual({
      value: "Mango Black Tea",
      id: "cuid-123",
    });
  });

  it("round-trips a sku cursor", () => {
    const token = encodeCursor(row, "sku-asc");
    expect(decodeCursor(token, "sku-asc")).toEqual({
      value: "TEA-001",
      id: "cuid-123",
    });
  });

  it("round-trips a null value for an item with no SKU", () => {
    const token = encodeCursor({ ...row, skuMin: null }, "sku-asc");
    expect(decodeCursor(token, "sku-asc")).toEqual({
      value: null,
      id: "cuid-123",
    });
  });

  it("round-trips a numeric price cursor", () => {
    const token = encodeCursor(row, "price-asc");
    expect(decodeCursor(token, "price-asc")).toEqual({
      value: 1299,
      id: "cuid-123",
    });
  });

  it("round-trips a null value for an unpriced item", () => {
    const token = encodeCursor({ ...row, priceMinCents: null }, "price-asc");
    expect(decodeCursor(token, "price-asc")).toEqual({
      value: null,
      id: "cuid-123",
    });
  });

  it("encodes createdAt as an ISO string", () => {
    const token = encodeCursor(row, "added-asc");
    expect(decodeCursor(token, "added-asc")).toEqual({
      value: "2026-01-15T12:00:00.000Z",
      id: "cuid-123",
    });
  });

  it("rejects a token whose value type does not match the sort column", () => {
    // A price cursor (numeric value) is meaningless under a name sort.
    const priceToken = encodeCursor(row, "price-asc");
    expect(decodeCursor(priceToken, "name-asc")).toBeNull();
  });

  it("rejects a null value under a NOT NULL sort column", () => {
    const token = encodeCursor({ ...row, priceMinCents: null }, "price-asc");
    // The very same null token is invalid for name (which can never be null).
    expect(decodeCursor(token, "name-asc")).toBeNull();
  });

  it("rejects a garbage token", () => {
    expect(decodeCursor("!!!not-base64-json!!!", "name-asc")).toBeNull();
    expect(decodeCursor("", "name-asc")).toBeNull();
  });
});

describe("parseCursorRequest", () => {
  const row: CursorRow = {
    id: "cuid-123",
    name: "Mango",
    skuMin: null,
    priceMinCents: 100,
    categoryName: null,
    locationsLabel: null,
    createdAt: new Date("2026-01-15T12:00:00.000Z"),
    sourceUpdatedAt: null,
  };

  it("defaults to a forward first-page request with no cursor", () => {
    expect(parseCursorRequest(new URLSearchParams(), "name-asc")).toEqual({
      direction: "forward",
      cursor: null,
    });
  });

  it("reads ?after= as a forward request", () => {
    const token = encodeCursor(row, "name-asc");
    expect(
      parseCursorRequest(new URLSearchParams({ after: token }), "name-asc"),
    ).toEqual({
      direction: "forward",
      cursor: { value: "Mango", id: "cuid-123" },
    });
  });

  it("reads ?before= as a backward request", () => {
    const token = encodeCursor(row, "name-asc");
    expect(
      parseCursorRequest(new URLSearchParams({ before: token }), "name-asc"),
    ).toEqual({
      direction: "backward",
      cursor: { value: "Mango", id: "cuid-123" },
    });
  });

  it("prefers ?before= when both are present", () => {
    const after = encodeCursor({ ...row, id: "after-id" }, "name-asc");
    const before = encodeCursor({ ...row, id: "before-id" }, "name-asc");
    expect(
      parseCursorRequest(new URLSearchParams({ after, before }), "name-asc"),
    ).toEqual({
      direction: "backward",
      cursor: { value: "Mango", id: "before-id" },
    });
  });

  it("falls back to the first page when the token is undecodable", () => {
    expect(
      parseCursorRequest(
        new URLSearchParams({ before: "garbage" }),
        "name-asc",
      ),
    ).toEqual({ direction: "forward", cursor: null });
  });
});
