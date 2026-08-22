import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import { buildItemOrderBy, buildItemWhere } from "../app/.server/library-query";

// Real-PostgreSQL suite for the Item Library query indexes (to-do.md P2-10.2).
// The index choices were justified by a synthetic EXPLAIN (ANALYZE, BUFFERS)
// harness; this test locks in the two invariants that matter — that the planner
// actually PICKS those indexes for the loader's real query shapes — so a future
// schema/migration edit that drops or defeats an index (e.g. flipping a sort's
// NULLS ordering) fails loudly instead of silently regressing to a seqscan.
//
// Env-gated exactly like sidekick-read-model.postgres.test.ts /
// refresh-lease.postgres.test.ts: a no-op unless CATALOG_INDEX_POSTGRES_TESTS=1
// and DATABASE_URL points at a throwaway Postgres with the migrations applied
// (which creates the pg_trgm extension the SKU index needs). Run locally via:
//   CATALOG_INDEX_POSTGRES_TESTS=1 DATABASE_URL=... \
//     npx vitest run tests/catalog-search-index.postgres.test.ts
const RUN_POSTGRES_TESTS = process.env.CATALOG_INDEX_POSTGRES_TESTS === "1";
const SHOP = "catalog-index-postgres-test-shop.example";
const control = new PrismaClient();

// Enough rows that a full seqscan + sort is strictly costlier than an index
// scan, so the planner has a real reason to choose the composites. The planner
// also needs statistics, so we ANALYZE after seeding.
const ITEM_COUNT = 2000;

async function deleteTestRows(): Promise<void> {
  await control.squareVariation.deleteMany({ where: { shop: SHOP } });
  await control.squareItem.deleteMany({ where: { shop: SHOP } });
}

async function seed(): Promise<void> {
  await deleteTestRows();
  const now = Date.now();
  for (let batch = 0; batch < ITEM_COUNT; batch += 200) {
    const items = [];
    const variations = [];
    for (let i = batch; i < Math.min(batch + 200, ITEM_COUNT); i += 1) {
      const id = `${SHOP}-item-${i}`;
      items.push({
        id,
        shop: SHOP,
        squareItemId: `SQI_${i}`,
        name: `Item ${String(i).padStart(5, "0")} Tea`,
        status: i % 7 === 0 ? "ARCHIVED" : "ACTIVE",
        categoryName: i % 11 === 0 ? null : `Category ${i % 20}`,
        categorySquareId: i % 11 === 0 ? null : `CAT_${i % 20}`,
        locationsLabel: `Location ${i % 6}`,
        priceMinCents: i % 13 === 0 ? null : (i * 37) % 5000,
        rawJson: {},
        lastRefreshedAt: new Date(now),
        createdAt: new Date(now - (i % 1000) * 60_000),
      });
      variations.push({
        id: `${id}-v0`,
        shop: SHOP,
        squareVariationId: `SQV_${i}`,
        itemId: id,
        squareItemId: `SQI_${i}`,
        sku: `SKU-${String(i).padStart(6, "0")}`,
        rawJson: {},
      });
    }
    await control.squareItem.createMany({ data: items });
    await control.squareVariation.createMany({ data: variations });
  }
  await control.$executeRawUnsafe('ANALYZE "SquareItem"');
  await control.$executeRawUnsafe('ANALYZE "SquareVariation"');
  await assertFixtureIsolated();
}

// The assertions below read EXPLAIN output, so they depend on the planner seeing
// this fixture's distribution and nothing else. Rows left behind by another
// Postgres suite sharing the database shift the statistics enough that the
// planner legitimately prefers a different (still correct) plan — the trigram
// scan loses to an itemId index scan once SquareVariation holds foreign rows.
// That surfaces as an opaque "expected plan to contain <index>" failure, so fail
// early with the actual cause instead, mirroring how the lease suites guard their
// UTC-session precondition.
async function assertFixtureIsolated(): Promise<void> {
  const [{ foreign }] = await control.$queryRawUnsafe<Array<{ foreign: bigint }>>(
    'SELECT count(*)::bigint AS foreign FROM "SquareVariation" WHERE shop <> $1',
    SHOP,
  );
  if (Number(foreign) > 0) {
    throw new Error(
      `This suite asserts query plans and needs a database holding only its own ` +
        `fixture, but SquareVariation has ${foreign} row(s) from another shop. ` +
        `Run it against a fresh database (see npm run test:postgres:catalog-index).`,
    );
  }
}

async function explain(sql: string, params: unknown[]): Promise<string> {
  const rows = await control.$queryRawUnsafe<Array<Record<string, string>>>(
    `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF) ${sql}`,
    ...params,
  );
  return rows.map((r) => Object.values(r)[0]).join("\n");
}

describe.runIf(RUN_POSTGRES_TESTS)(
  "catalog search/sort indexes (postgres)",
  () => {
    beforeAll(async () => {
      await seed();
    }, 60_000);

    afterAll(async () => {
      await deleteTestRows();
      await control.$disconnect();
      await prisma.$disconnect();
    });

    it("serves the price keyset sort from the composite, not a seqscan+sort", async () => {
      // The keyset order is (priceMinCents ASC NULLS LAST, id ASC) — the id
      // tie-breaker is what a stable cursor needs, and the [shop, col, id]
      // composite returns it already ordered.
      const plan = await explain(
        `SELECT id FROM "SquareItem"
           WHERE shop = $1
           ORDER BY "priceMinCents" ASC NULLS LAST, id ASC
           LIMIT 50`,
        [SHOP],
      );
      expect(plan).toContain("SquareItem_shop_priceMinCents_id_idx");
      expect(plan).not.toContain("Seq Scan");
      // No blocking sort node — the index already returns rows in order.
      expect(plan).not.toContain("Sort Method:");
    });

    it("serves category and location keyset sorts from their composites", async () => {
      for (const col of ["categoryName", "locationsLabel"] as const) {
        const plan = await explain(
          `SELECT id FROM "SquareItem"
             WHERE shop = $1
             ORDER BY "${col}" ASC NULLS LAST, id ASC
             LIMIT 50`,
          [SHOP],
        );
        expect(plan).toContain(`SquareItem_shop_${col}_id_idx`);
        expect(plan).not.toContain("Seq Scan");
      }
    });

    it("resolves SKU substring search via the trigram GIN, not a variation seqscan", async () => {
      // At small row counts a seqscan of the variation table is genuinely
      // cheaper, so the planner only PREFERS the trigram index once the table is
      // large (measured in the P2-10.2 harness: chosen at ~159k variation rows,
      // cutting the variation scan from ~4.8k to ~13 shared buffers). To keep
      // this a deterministic, cardinality-independent regression test we instead
      // assert the index is APPLICABLE to the ILIKE predicate: with seqscans
      // penalized the planner must reach for the trigram index, which it can
      // only do if the migration created it (and the pg_trgm extension). Without
      // the index the same query falls back to a Seq Scan on "SquareVariation".
      const plan = await control.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
        const rows = await tx.$queryRawUnsafe<Array<Record<string, string>>>(
          `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF)
             SELECT count(*) FROM "SquareItem" i
               WHERE shop = $1
                 AND EXISTS (
                   SELECT 1 FROM "SquareVariation" v
                   WHERE v."itemId" = i.id AND v.sku ILIKE '%SKU-0012%'
                 )`,
          SHOP,
        );
        return rows.map((r) => Object.values(r)[0]).join("\n");
      });
      expect(plan).toContain("SquareVariation_sku_trgm_idx");
      expect(plan).not.toContain('Seq Scan on "SquareVariation"');
    });

    it("the loader builders emit the query shapes these indexes back", () => {
      // Guards that the where/orderBy the loader actually passes to Prisma still
      // match what was measured — the trigram arm keys off the `variations.some`
      // sku filter, and the price sort still uses nulls:"last".
      const where = buildItemWhere(SHOP, {
        q: "SKU-0012",
        category: null,
        location: null,
        status: null,
        type: null,
      });
      expect(JSON.stringify(where)).toContain("variations");
      expect(JSON.stringify(where)).toContain("sku");

      const orderBy = buildItemOrderBy("price-asc");
      expect(orderBy).toEqual([
        { priceMinCents: { sort: "asc", nulls: "last" } },
        { id: "asc" },
      ]);
    });
  },
);
