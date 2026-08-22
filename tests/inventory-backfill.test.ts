import { describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import { backfillInventoryItemIds } from "../app/.server/shopify/inventory-sync";

const db = prisma as unknown as PrismaMock;

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("backfillInventoryItemIds", () => {
  it("returns 0 without calling Shopify when every link already has an inventoryItemId", async () => {
    db.variantLink.findMany.mockResolvedValueOnce([]);
    const admin = { graphql: vi.fn() };

    await expect(
      backfillInventoryItemIds(admin, "shop.example"),
    ).resolves.toBe(0);
    expect(admin.graphql).not.toHaveBeenCalled();
  });

  it("updates only the links Shopify could resolve an InventoryItem id for", async () => {
    db.variantLink.findMany.mockResolvedValueOnce([
      { id: "link-1", shopifyVariantId: "gid://shopify/ProductVariant/1" },
      { id: "link-2", shopifyVariantId: "gid://shopify/ProductVariant/2" },
    ]);
    const admin = {
      graphql: vi.fn(async () =>
        response({
          data: {
            nodes: [
              {
                id: "gid://shopify/ProductVariant/1",
                inventoryItem: { id: "gid://shopify/InventoryItem/101" },
              },
              // Variant 2 was deleted in Shopify since the link was created:
              // nodes() answers with null for it, so it should be skipped.
              null,
            ],
          },
        }),
      ),
    };

    await expect(
      backfillInventoryItemIds(admin, "shop.example"),
    ).resolves.toBe(1);

    expect(db.variantLink.update).toHaveBeenCalledTimes(1);
    expect(db.variantLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { inventoryItemId: "gid://shopify/InventoryItem/101" },
    });
  });

  it("only looks up links whose inventoryItemId is still null", async () => {
    const admin = { graphql: vi.fn(async () => response({ data: { nodes: [] } })) };

    await backfillInventoryItemIds(admin, "shop.example");

    expect(db.variantLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Only ACTIVE links are healed — a tombstoned link never syncs.
        where: { shop: "shop.example", status: "ACTIVE", inventoryItemId: null },
      }),
    );
  });

  it("chunks variant ids into batches of 250", async () => {
    const links = Array.from({ length: 260 }, (_, index) => ({
      id: `link-${index}`,
      shopifyVariantId: `gid://shopify/ProductVariant/${index}`,
    }));
    db.variantLink.findMany.mockResolvedValueOnce(links);
    const admin = {
      graphql: vi.fn(async () => response({ data: { nodes: [] } })),
    };

    await backfillInventoryItemIds(admin, "shop.example");

    expect(admin.graphql).toHaveBeenCalledTimes(2);
    type GraphqlCall = [string, { variables?: { ids?: string[] } }?];
    const calls = admin.graphql.mock.calls as unknown as GraphqlCall[];
    const firstBatchIds = calls[0][1]?.variables?.ids;
    const secondBatchIds = calls[1][1]?.variables?.ids;
    expect(firstBatchIds).toHaveLength(250);
    expect(secondBatchIds).toHaveLength(10);
  });
});
