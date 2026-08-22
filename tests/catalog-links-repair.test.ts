import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  disconnectProductLink,
  findProductLinkBySquareItem,
  listBrokenProductLinks,
  recordProductLink,
  relinkProductLink,
} from "../app/.server/catalog-links";
import type { PrismaCallArgs, PrismaMock } from "./helpers/prisma-mock";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

describe("findProductLinkBySquareItem", () => {
  it("only matches an ACTIVE link (a tombstoned link is not 'already linked')", async () => {
    await findProductLinkBySquareItem(SHOP, "SQUARE_ITEM_1");
    expect(db.productLink.findFirst).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: "SQUARE_ITEM_1", status: "ACTIVE" },
    });
  });
});

const BROKEN_VARIANT = { status: { notIn: ["ACTIVE", "DISCONNECTED"] } };

describe("listBrokenProductLinks", () => {
  it("queries broken product links AND live links with broken variant grains", async () => {
    await listBrokenProductLinks(SHOP);
    const call = db.productLink.findMany.mock.calls[0][0];
    expect(call.where).toEqual({
      shop: SHOP,
      OR: [
        { status: { in: ["SOURCE_DELETED", "TARGET_DELETED", "BROKEN"] } },
        // A VARIANT_BREAKS grain under a still-ACTIVE parent stops syncing but
        // was invisible to the merchant before — it has to be listed too.
        { status: "ACTIVE", variantLinks: { some: BROKEN_VARIANT } },
      ],
    });
    expect(call.orderBy).toEqual({ updatedAt: "desc" });
    // The broken grains themselves come back so the row can say how many.
    expect(call.select.variantLinks).toEqual({
      where: BROKEN_VARIANT,
      select: { id: true, statusReason: true },
    });
  });

  it("serializes timestamps to ISO strings for the client", async () => {
    vi.mocked(db.productLink.findMany).mockResolvedValue([
      {
        id: "LINK_1",
        shopifyProductId: "gid://shopify/Product/9",
        squareItemId: "SQUARE_ITEM_1",
        source: "EXPORT",
        status: "TARGET_DELETED",
        statusReason: "Square delta sweep observed deletion",
        sourceDeletedAt: null,
        targetDeletedAt: new Date("2026-07-20T10:00:00.000Z"),
        updatedAt: new Date("2026-07-20T10:00:00.000Z"),
        variantLinks: [],
      },
    ]);

    const rows = await listBrokenProductLinks(SHOP);
    expect(rows).toEqual([
      {
        id: "LINK_1",
        shopifyProductId: "gid://shopify/Product/9",
        squareItemId: "SQUARE_ITEM_1",
        source: "EXPORT",
        status: "TARGET_DELETED",
        statusReason: "Square delta sweep observed deletion",
        sourceDeletedAt: null,
        targetDeletedAt: "2026-07-20T10:00:00.000Z",
        updatedAt: "2026-07-20T10:00:00.000Z",
        variantIssues: 0,
        variantIssueReason: null,
      },
    ]);
  });

  it("reports a still-ACTIVE parent whose variant grains broke", async () => {
    vi.mocked(db.productLink.findMany).mockResolvedValue([
      {
        id: "LINK_2",
        shopifyProductId: "gid://shopify/Product/10",
        squareItemId: "SQUARE_ITEM_2",
        source: "CONFIRMED",
        status: "ACTIVE",
        statusReason: null,
        sourceDeletedAt: null,
        targetDeletedAt: null,
        updatedAt: new Date("2026-07-21T10:00:00.000Z"),
        variantLinks: [
          { id: "VL_1", statusReason: "Square variation no longer exists" },
          { id: "VL_2", statusReason: null },
        ],
      },
    ]);

    const [row] = await listBrokenProductLinks(SHOP);
    expect(row.status).toBe("ACTIVE");
    expect(row.variantIssues).toBe(2);
    expect(row.variantIssueReason).toBe("Square variation no longer exists");
  });
});

describe("disconnectProductLink", () => {
  it("severs a broken link into DISCONNECTED, keeping the row and its grains", async () => {
    vi.mocked(db.productLink.updateMany).mockResolvedValue({ count: 1 });

    await expect(disconnectProductLink(SHOP, "LINK_1")).resolves.toBe(true);

    // Scoped to the shop and the id, and never touches an ACTIVE (live) link
    // or an already-DISCONNECTED one.
    expect(db.productLink.updateMany).toHaveBeenCalledWith({
      where: {
        id: "LINK_1",
        shop: SHOP,
        status: { notIn: ["ACTIVE", "DISCONNECTED"] },
      },
      data: { status: "DISCONNECTED", statusReason: "Unlinked by merchant" },
    });
    // EVERY grain is severed, healthy ones included. Nothing joins a
    // VariantLink to its parent's status, so an ACTIVE grain left under a
    // DISCONNECTED parent would keep syncing inventory for a pair the merchant
    // just unlinked.
    expect(db.variantLink.updateMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        productLinkId: "LINK_1",
        status: { not: "DISCONNECTED" },
      },
      data: { status: "DISCONNECTED", statusReason: "Unlinked by merchant" },
    });
    // Never a hard delete — the audit row survives.
    expect(db.productLink.deleteMany).not.toHaveBeenCalled();
  });

  it("is a no-op that leaves the variant grains alone when no row matches", async () => {
    // Default mock updateMany returns { count: 0 }.
    await expect(disconnectProductLink(SHOP, "MISSING")).resolves.toBe(false);
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });

  it("only severs an ACTIVE parent when it is genuinely broken at some grain", async () => {
    vi.mocked(db.productLink.updateMany).mockResolvedValue({ count: 1 });

    await expect(
      disconnectProductLink(SHOP, "LINK_1", { includeActive: true }),
    ).resolves.toBe(true);

    // includeActive drops the blanket ACTIVE exclusion, but the row still has
    // to be product-broken OR carry a broken variant grain — a forged link id
    // for a healthy pairing matches nothing and severs nothing.
    expect(db.productLink.updateMany).toHaveBeenCalledWith({
      where: {
        id: "LINK_1",
        shop: SHOP,
        status: { not: "DISCONNECTED" },
        OR: [
          { status: { in: ["SOURCE_DELETED", "TARGET_DELETED", "BROKEN"] } },
          { variantLinks: { some: BROKEN_VARIANT } },
        ],
      },
      data: { status: "DISCONNECTED", statusReason: "Unlinked by merchant" },
    });
  });
});

describe("relinkProductLink", () => {
  it("releases a non-ACTIVE link and never deletes a live one", async () => {
    vi.mocked(db.productLink.deleteMany).mockResolvedValue({ count: 1 });

    await expect(relinkProductLink(SHOP, "LINK_1")).resolves.toBe(true);
    expect(db.productLink.deleteMany).toHaveBeenCalledWith({
      where: { id: "LINK_1", shop: SHOP, status: { not: "ACTIVE" } },
    });
  });

  it("reports false when nothing was released", async () => {
    // Default mock deleteMany returns { count: 0 }.
    await expect(relinkProductLink(SHOP, "LINK_1")).resolves.toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P1-4.4 re-export / relink over an ACTUAL tombstone row.
//
// The point of these two is the unique slot. `@@unique([shop, squareItemId])`
// and `@@unique([shop, shopifyProductId])` are full-table uniques with no status
// predicate, so a tombstoned link keeps owning its slot and a naive insert would
// hit P2002 forever. Asserting on `.mock.calls` alone can't show that: it needs
// a table that actually enforces the constraint.
// ---------------------------------------------------------------------------

interface FakeLinkRow {
  id: string;
  shop: string;
  shopifyProductId: string;
  squareItemId: string;
  source: string;
  status: string;
}

// A minimal ProductLink table that enforces both per-shop uniques on insert.
// Mutations happen synchronously inside each method body, before any await, so
// the array form of $transaction — which builds all its promises eagerly —
// still observes them in call order, exactly as real Prisma runs the array
// sequentially.
function installFakeProductLinkTable(rows: FakeLinkRow[]) {
  db.productLink.deleteMany.mockImplementation(async (args: PrismaCallArgs) => {
    const where = args.where ?? {};
    const before = rows.length;
    const survivors = rows.filter((row) => {
      if (where.shop && row.shop !== where.shop) return true;
      if (where.id && row.id !== where.id) return true;
      if (where.status?.not && row.status === where.status.not) return true;
      if (where.OR) {
        const hit = (where.OR as PrismaCallArgs[]).some(
          (clause) =>
            (clause.shopifyProductId &&
              row.shopifyProductId === clause.shopifyProductId) ||
            (clause.squareItemId && row.squareItemId === clause.squareItemId),
        );
        if (!hit) return true;
      }
      return false;
    });
    rows.splice(0, rows.length, ...survivors);
    return { count: before - rows.length };
  });

  db.productLink.create.mockImplementation(async (args: PrismaCallArgs) => {
    const data = args.data;
    const clash = rows.find(
      (row) =>
        row.shop === data.shop &&
        (row.shopifyProductId === data.shopifyProductId ||
          row.squareItemId === data.squareItemId),
    );
    if (clash) {
      // What Prisma raises when a unique constraint is violated.
      throw Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
      });
    }
    const row: FakeLinkRow = {
      id: "NEW_LINK",
      shop: data.shop,
      shopifyProductId: data.shopifyProductId,
      squareItemId: data.squareItemId,
      source: data.source,
      status: "ACTIVE",
    };
    rows.push(row);
    return row;
  });

  return rows;
}

const SHOPIFY_PRODUCT = "gid://shopify/Product/9";

describe("re-export and relink over a real tombstone row", () => {
  it("re-export reclaims the slot a tombstoned link still occupies", async () => {
    // The Square counterpart was deleted, so the link is TARGET_DELETED but
    // still owns (shop, shopifyProductId). recordProductLink's
    // deleteMany-then-create has to clear it, or the merchant can never export
    // this product again.
    const rows = installFakeProductLinkTable([
      {
        id: "TOMBSTONE",
        shop: SHOP,
        shopifyProductId: SHOPIFY_PRODUCT,
        squareItemId: "OLD_SQUARE_ITEM",
        source: "EXPORT",
        status: "TARGET_DELETED",
      },
    ]);

    await expect(
      recordProductLink(SHOP, "EXPORT", SHOPIFY_PRODUCT, "NEW_SQUARE_ITEM", [
        { shopifyVariantId: "gid://shopify/ProductVariant/1", squareVariationId: "NEW_VAR" },
      ]),
    ).resolves.toBeUndefined();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      shopifyProductId: SHOPIFY_PRODUCT,
      squareItemId: "NEW_SQUARE_ITEM",
      status: "ACTIVE",
    });
  });

  it("relink releases the slot, and a fresh link can then be recorded", async () => {
    const rows = installFakeProductLinkTable([
      {
        id: "TOMBSTONE",
        shop: SHOP,
        shopifyProductId: SHOPIFY_PRODUCT,
        squareItemId: "SQUARE_ITEM_1",
        source: "IMPORT",
        status: "SOURCE_DELETED",
      },
    ]);

    await expect(relinkProductLink(SHOP, "TOMBSTONE")).resolves.toBe(true);
    expect(rows).toHaveLength(0);

    await recordProductLink(
      SHOP,
      "CONFIRMED",
      SHOPIFY_PRODUCT,
      "SQUARE_ITEM_1",
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("ACTIVE");
  });

  it("relink refuses to release a live link", async () => {
    const rows = installFakeProductLinkTable([
      {
        id: "LIVE",
        shop: SHOP,
        shopifyProductId: SHOPIFY_PRODUCT,
        squareItemId: "SQUARE_ITEM_1",
        source: "EXPORT",
        status: "ACTIVE",
      },
    ]);

    await expect(relinkProductLink(SHOP, "LIVE")).resolves.toBe(false);
    expect(rows).toHaveLength(1);
  });
});
