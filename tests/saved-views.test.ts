import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  SavedViewError,
  createSavedView,
  deleteSavedView,
  duplicateSavedView,
  parseSavedViewConfig,
  renameSavedView,
} from "../app/.server/saved-views";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a";
const PAGE = "square-products";

const CONFIG = {
  status: "ACTIVE",
  category: null,
  location: null,
  sort: "price-desc",
  columns: {
    sku: true,
    variants: true,
    category: true,
    locations: false,
    status: true,
    price: true,
    action: true,
  },
};

describe("parseSavedViewConfig", () => {
  it("round-trips a full config", () => {
    expect(parseSavedViewConfig(CONFIG)).toEqual(CONFIG);
  });

  it("degrades unknown shapes to defaults instead of failing", () => {
    expect(parseSavedViewConfig(null)).toEqual({
      status: null,
      category: null,
      location: null,
      sort: "updated-desc",
      columns: {
        sku: true,
        variants: true,
        category: true,
        locations: true,
        status: true,
        price: true,
        action: true,
      },
    });
    expect(parseSavedViewConfig({ sort: "bogus", columns: 7 }).sort).toBe(
      "updated-desc",
    );
  });

  it("treats only an explicit false as a hidden column", () => {
    const parsed = parseSavedViewConfig({
      columns: { category: false, locations: "nope" },
    });
    expect(parsed.columns.category).toBe(false);
    expect(parsed.columns.locations).toBe(true);
    // A view saved before SKU, Variants, and Action became toggleable
    // carries no key for them, so they have to come back visible instead of
    // vanishing.
    expect(parsed.columns.sku).toBe(true);
    expect(parsed.columns.variants).toBe(true);
    expect(parsed.columns.action).toBe(true);
  });
});

describe("createSavedView", () => {
  it("validates the name and appends at the end of the list", async () => {
    db.savedView.findFirst.mockResolvedValue({ position: 4 });

    const view = await createSavedView(SHOP, PAGE, "  Low stock  ", CONFIG);

    expect(view.name).toBe("Low stock");
    expect(db.savedView.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        shop: SHOP,
        page: PAGE,
        name: "Low stock",
        position: 5,
      }),
    });
  });

  it("rejects an empty or over-long name", async () => {
    await expect(createSavedView(SHOP, PAGE, "   ", CONFIG)).rejects.toThrow(
      SavedViewError,
    );
    await expect(
      createSavedView(SHOP, PAGE, "x".repeat(41), CONFIG),
    ).rejects.toThrow("40 characters or fewer");
  });
});

describe("view ownership", () => {
  it("never touches a view that is not this shop and page's", async () => {
    db.savedView.findFirst.mockResolvedValue(null);

    await expect(
      renameSavedView(SHOP, PAGE, "someone-elses", "Mine now"),
    ).rejects.toThrow(SavedViewError);
    await expect(deleteSavedView(SHOP, PAGE, "someone-elses")).rejects.toThrow(
      SavedViewError,
    );
    expect(db.savedView.update).not.toHaveBeenCalled();
    expect(db.savedView.delete).not.toHaveBeenCalled();
  });
});

describe("duplicateSavedView", () => {
  it("copies the config under a ' copy' name", async () => {
    // First findFirst = ownership lookup; second = position lookup in create.
    db.savedView.findFirst
      .mockResolvedValueOnce({
        id: "view-1",
        shop: SHOP,
        page: PAGE,
        name: "Low stock",
        config: CONFIG,
      })
      .mockResolvedValueOnce({ position: 0 });

    const copy = await duplicateSavedView(SHOP, PAGE, "view-1");

    expect(copy.name).toBe("Low stock copy");
    expect(copy.config).toEqual(CONFIG);
  });
});
