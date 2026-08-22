import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPrismaMock, type PrismaMock } from "./helpers/prisma-mock";

vi.mock("../app/db.server", () => ({ default: createPrismaMock() }));

import prisma from "../app/db.server";
import {
  loadShopifyCatalogSnapshot,
  persistShopifyCatalogSnapshot,
} from "../app/.server/catalog-snapshot";
import type {
  SweepVariantRow,
  VariantSweep,
} from "../app/.server/shopify-products";

const db = prisma as unknown as PrismaMock;
const SHOP = "shop-a.myshopify.com";

function row(sku: string): SweepVariantRow {
  return {
    variantId: `variant-${sku}`,
    variantTitle: null,
    sku,
    priceCents: 1000,
    inventoryQuantity: 3,
    productId: `product-${sku}`,
    productTitle: sku,
    productStatus: "ACTIVE",
    productType: null,
    productTotalInventory: 3,
    productCreatedAtMs: null,
    productUpdatedAtMs: null,
    variantImageUrl: null,
    productImageUrl: null,
  };
}

function sweep(rows: SweepVariantRow[], partial = false): VariantSweep {
  return { variants: rows, shopCurrency: "USD", partial };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("persistShopifyCatalogSnapshot", () => {
  it("atomically inserts or replaces when the incoming snapshot wins", async () => {
    db.$queryRaw.mockResolvedValue([{ shop: SHOP }]);
    const at = new Date("2026-07-24T00:00:00Z");

    const won = await persistShopifyCatalogSnapshot(
      SHOP,
      sweep([row("A")]),
      at,
    );

    expect(won).toBe(true);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = db.$queryRaw.mock.calls[0];
    expect(strings.join("?")).toContain(
      'WHERE "ShopifyCatalogSnapshot"."snapshotAt" < EXCLUDED."snapshotAt"',
    );
    expect(values).toContain(SHOP);
    expect(values).toContain(at);
  });

  it("reports a monotonic no-op when the database rejects an older snapshot", async () => {
    db.$queryRaw.mockResolvedValue([]);

    const won = await persistShopifyCatalogSnapshot(
      SHOP,
      sweep([row("A")]),
      new Date("2026-07-24T00:00:00Z"),
    );

    expect(won).toBe(false);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("hands out the jsonb payload size it already serialized", async () => {
    // The single-jsonb blob is what actually bounds SWEEP_MAX_PAGES, and its
    // size in app/lib/catalog-limits.ts is an ESTIMATE (to-do.md P2-10.5). This
    // is the one place the real number exists without serializing the whole
    // sweep a second time.
    db.$queryRaw.mockResolvedValue([{ shop: SHOP }]);
    const rows = [row("A"), row("B")];
    const onPayloadBytes = vi.fn();

    await persistShopifyCatalogSnapshot(
      SHOP,
      sweep(rows),
      new Date("2026-07-24T00:00:00Z"),
      { onPayloadBytes },
    );

    expect(onPayloadBytes).toHaveBeenCalledExactlyOnceWith(
      Buffer.byteLength(JSON.stringify(rows), "utf8"),
    );
  });
});

describe("loadShopifyCatalogSnapshot", () => {
  it("returns null when no snapshot is stored", async () => {
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue(null);
    expect(await loadShopifyCatalogSnapshot(SHOP)).toBeNull();
  });

  it("deserializes the stored sweep and its snapshot time", async () => {
    const at = new Date("2026-07-24T00:00:00Z");
    db.shopifyCatalogSnapshot.findUnique.mockResolvedValue({
      variants: [row("A"), row("B")],
      shopCurrency: "USD",
      partial: true,
      snapshotAt: at,
    });

    const loaded = await loadShopifyCatalogSnapshot(SHOP);

    expect(loaded).not.toBeNull();
    expect(loaded?.snapshotAt).toBe(at);
    expect(loaded?.partial).toBe(true);
    expect(loaded?.variants.map((v) => v.sku)).toEqual(["A", "B"]);
  });
});
