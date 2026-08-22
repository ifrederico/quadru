import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  loadShopifyCatalogSnapshot,
  persistShopifyCatalogSnapshot,
} from "../app/.server/catalog-snapshot";
import type {
  SweepVariantRow,
  VariantSweep,
} from "../app/.server/shopify-products";
import prisma from "../app/db.server";

const RUN_POSTGRES_TESTS = process.env.CATALOG_SNAPSHOT_POSTGRES_TESTS === "1";
const SHOP = "catalog-snapshot-race-test.myshopify.com";
const TRIGGER = "catalog_snapshot_race_test_delay";
const FUNCTION = "catalog_snapshot_race_test_delay_old";
const OLD_AT = new Date("2026-07-24T00:00:00.000Z");
const NEW_AT = new Date("2026-07-24T01:00:00.000Z");

const control = new PrismaClient();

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

function sweep(sku: string): VariantSweep {
  return { variants: [row(sku)], shopCurrency: "USD", partial: false };
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "Shopify catalog snapshot monotonic replacement (PostgreSQL)",
  () => {
    beforeAll(async () => {
      // Force the older writer to pause after its statement begins but before
      // its row is inserted. The newer writer then commits first. The former
      // read-then-unconditional-upsert implementation deterministically
      // overwrites that newer row when the delayed writer resumes.
      await control.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${FUNCTION}"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF NEW."shop" = '${SHOP}'
             AND NEW."variants"::text LIKE '%OLD%' THEN
            PERFORM pg_sleep(0.4);
          END IF;
          RETURN NEW;
        END;
        $$
      `);
      await control.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS "${TRIGGER}" ON "ShopifyCatalogSnapshot"`,
      );
      await control.$executeRawUnsafe(`
        CREATE TRIGGER "${TRIGGER}"
        BEFORE INSERT OR UPDATE ON "ShopifyCatalogSnapshot"
        FOR EACH ROW EXECUTE FUNCTION "${FUNCTION}"()
      `);
    });

    beforeEach(async () => {
      await control.shopifyCatalogSnapshot.deleteMany({
        where: { shop: SHOP },
      });
    });

    afterAll(async () => {
      await control.shopifyCatalogSnapshot.deleteMany({
        where: { shop: SHOP },
      });
      await control.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS "${TRIGGER}" ON "ShopifyCatalogSnapshot"`,
      );
      await control.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS "${FUNCTION}"()`,
      );
      await Promise.all([prisma.$disconnect(), control.$disconnect()]);
    });

    it("cannot let a delayed older rebuild overwrite a newer snapshot", async () => {
      const older = persistShopifyCatalogSnapshot(SHOP, sweep("OLD"), OLD_AT);
      // Let the older statement enter the trigger's deliberate pause.
      await new Promise((resolve) => setTimeout(resolve, 75));
      const newer = persistShopifyCatalogSnapshot(SHOP, sweep("NEW"), NEW_AT);

      const [olderWon, newerWon] = await Promise.all([older, newer]);
      const stored = await loadShopifyCatalogSnapshot(SHOP);

      expect(olderWon).toBe(false);
      expect(newerWon).toBe(true);
      expect(stored?.snapshotAt).toEqual(NEW_AT);
      expect(stored?.variants.map((variant) => variant.sku)).toEqual(["NEW"]);
    });
  },
);
