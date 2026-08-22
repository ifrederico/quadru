import { describe, expect, it, vi } from "vitest";

import { createPrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { tombstoneDeletedObjects } from "../app/.server/catalog-links";
import type { PrismaCallArgs, PrismaMock } from "./helpers/prisma-mock";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

function productLinkUpdateCalls() {
  return db.productLink.updateMany.mock.calls.map(
    ([args]: [PrismaCallArgs]) => args,
  );
}
function variantLinkUpdateCalls() {
  return db.variantLink.updateMany.mock.calls.map(
    ([args]: [PrismaCallArgs]) => args,
  );
}

describe("tombstoneDeletedObjects — empty input", () => {
  it("does nothing and touches no table when there are no ids", async () => {
    const outcome = await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: [],
      reason: "noop",
    });
    expect(outcome).toEqual({
      cacheItemsDeleted: 0,
      productLinksTombstoned: 0,
      variantLinksTombstoned: 0,
    });
    expect(db.squareItem.deleteMany).not.toHaveBeenCalled();
    expect(db.productLink.findMany).not.toHaveBeenCalled();
    expect(db.productLink.updateMany).not.toHaveBeenCalled();
  });
});

describe("tombstoneDeletedObjects — Square item vanished", () => {
  it("deletes the cache row and tombstones an IMPORT link as SOURCE_DELETED", async () => {
    // IMPORT: Square is the SOURCE, so a Square deletion is a SOURCE_DELETED.
    db.squareItem.deleteMany.mockResolvedValue({ count: 1 });
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-1", source: "IMPORT" },
    ]);
    db.productLink.updateMany.mockResolvedValue({ count: 1 });
    db.variantLink.updateMany.mockResolvedValue({ count: 2 });

    const outcome = await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: ["sq-item-1"],
      reason: "Square delta: item flagged deleted in Square",
    });

    expect(outcome).toEqual({
      cacheItemsDeleted: 1,
      productLinksTombstoned: 1,
      variantLinksTombstoned: 2,
    });

    // Cache row deleted (cascades variations), keyed by the vanished id.
    expect(db.squareItem.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, squareItemId: { in: ["sq-item-1"] } },
    });

    // Only ACTIVE links referencing the deleted square item are considered.
    expect(db.productLink.findMany).toHaveBeenCalledWith({
      where: { shop: SHOP, status: "ACTIVE", squareItemId: { in: ["sq-item-1"] } },
      select: { id: true, source: true },
    });

    const [productArgs] = productLinkUpdateCalls();
    expect(productArgs.where).toEqual({
      shop: SHOP,
      id: { in: ["pl-1"] },
      status: "ACTIVE",
    });
    expect(productArgs.data.status).toBe("SOURCE_DELETED");
    expect(productArgs.data.statusReason).toBe(
      "Square delta: item flagged deleted in Square",
    );
    expect(productArgs.data.sourceDeletedAt).toBeInstanceOf(Date);
    expect(productArgs.data.targetDeletedAt).toBeUndefined();

    const [variantArgs] = variantLinkUpdateCalls();
    // Only still-ACTIVE variant grains under the tombstoned parents move.
    expect(variantArgs.where).toEqual({
      shop: SHOP,
      productLinkId: { in: ["pl-1"] },
      status: "ACTIVE",
    });
    expect(variantArgs.data.status).toBe("SOURCE_DELETED");
    expect(variantArgs.data.sourceDeletedAt).toBeInstanceOf(Date);
  });

  it("tombstones EXPORT/CONFIRMED/AUTO Square-deleted links as TARGET_DELETED", async () => {
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-e", source: "EXPORT" },
    ]);

    await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: ["sq-item-2"],
      reason: "gone",
    });

    const [productArgs] = productLinkUpdateCalls();
    expect(productArgs.data.status).toBe("TARGET_DELETED");
    expect(productArgs.data.targetDeletedAt).toBeInstanceOf(Date);
    expect(productArgs.data.sourceDeletedAt).toBeUndefined();
  });

  it("buckets mixed link orientations into separate status updates", async () => {
    // Same Square deletion, but one IMPORT (SOURCE_DELETED) and one AUTO
    // (TARGET_DELETED) link point at the vanished items.
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-import", source: "IMPORT" },
      { id: "pl-auto", source: "AUTO" },
    ]);

    await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: ["sq-a", "sq-b"],
      reason: "gone",
    });

    const calls = productLinkUpdateCalls();
    expect(calls).toHaveLength(2);
    const sourceDeleted = calls.find(
      (c: PrismaCallArgs) => c.data.status === "SOURCE_DELETED",
    );
    const targetDeleted = calls.find(
      (c: PrismaCallArgs) => c.data.status === "TARGET_DELETED",
    );
    expect(sourceDeleted?.where).toEqual({
      shop: SHOP,
      id: { in: ["pl-import"] },
      status: "ACTIVE",
    });
    expect(targetDeleted?.where).toEqual({
      shop: SHOP,
      id: { in: ["pl-auto"] },
      status: "ACTIVE",
    });
  });

  it("is a link no-op when the vanished item was never linked", async () => {
    db.squareItem.deleteMany.mockResolvedValue({ count: 1 });
    db.productLink.findMany.mockResolvedValue([]);

    const outcome = await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: ["sq-unlinked"],
      reason: "gone",
    });

    expect(outcome.cacheItemsDeleted).toBe(1);
    expect(outcome.productLinksTombstoned).toBe(0);
    expect(db.productLink.updateMany).not.toHaveBeenCalled();
    expect(db.variantLink.updateMany).not.toHaveBeenCalled();
  });
});

describe("tombstoneDeletedObjects — concurrent-writer safety", () => {
  // The findMany above reads `status: "ACTIVE"`, but Prisma interactive
  // transactions run at Postgres' default READ COMMITTED, so a competing
  // tombstone or a merchant's disconnectProductLink can commit between the read
  // and the write. Keyed by id alone the update would clobber that row's
  // status/statusReason/deletion side with whichever writer finished last,
  // breaking the ACTIVE-only idempotency this module documents. Every write
  // this function issues must therefore repeat both the shop scope and the
  // ACTIVE predicate.
  it("re-asserts shop + ACTIVE on every write, not just the read", async () => {
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-race", source: "CONFIRMED" },
    ]);

    await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SQUARE",
      objectIds: ["sq-race"],
      reason: "Square full refresh: item absent from snapshot",
    });

    for (const args of productLinkUpdateCalls()) {
      expect(args.where.status).toBe("ACTIVE");
      expect(args.where.shop).toBe(SHOP);
    }
    for (const args of variantLinkUpdateCalls()) {
      expect(args.where.status).toBe("ACTIVE");
      expect(args.where.shop).toBe(SHOP);
    }
  });

  it("reports zero tombstoned when a concurrent writer already moved the row", async () => {
    // The row was ACTIVE at read time and DISCONNECTED by commit time: the
    // guarded updateMany matches nothing, so this call must not claim it moved
    // a link (and must not have overwritten the merchant's sever reason).
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-lost-race", source: "AUTO" },
    ]);
    db.productLink.updateMany.mockResolvedValue({ count: 0 });
    db.variantLink.updateMany.mockResolvedValue({ count: 0 });

    const outcome = await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SHOPIFY",
      objectIds: ["gid://shopify/Product/77"],
      reason: "Shopify webhook: product deleted",
    });

    expect(outcome.productLinksTombstoned).toBe(0);
    expect(outcome.variantLinksTombstoned).toBe(0);
  });
});

describe("tombstoneDeletedObjects — Shopify product vanished", () => {
  it("tombstones by shopifyProductId and never deletes a Square cache row", async () => {
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-x", source: "EXPORT" },
    ]);

    await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SHOPIFY",
      objectIds: ["gid://shopify/Product/1"],
      reason: "Shopify webhook: product deleted",
    });

    // Shopify has no per-object catalog cache table here.
    expect(db.squareItem.deleteMany).not.toHaveBeenCalled();

    expect(db.productLink.findMany).toHaveBeenCalledWith({
      where: {
        shop: SHOP,
        status: "ACTIVE",
        shopifyProductId: { in: ["gid://shopify/Product/1"] },
      },
      select: { id: true, source: true },
    });

    // EXPORT: Shopify is the SOURCE, so a Shopify deletion is SOURCE_DELETED.
    const [productArgs] = productLinkUpdateCalls();
    expect(productArgs.data.status).toBe("SOURCE_DELETED");
  });

  it("classifies an IMPORT link's Shopify deletion as TARGET_DELETED", async () => {
    db.productLink.findMany.mockResolvedValue([
      { id: "pl-i", source: "IMPORT" },
    ]);

    await tombstoneDeletedObjects({
      shop: SHOP,
      platform: "SHOPIFY",
      objectIds: ["gid://shopify/Product/2"],
      reason: "gone",
    });

    const [productArgs] = productLinkUpdateCalls();
    expect(productArgs.data.status).toBe("TARGET_DELETED");
    expect(productArgs.data.targetDeletedAt).toBeInstanceOf(Date);
  });
});
