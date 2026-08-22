import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import prisma from "../app/db.server";
import {
  PAGE_SIZE,
  buildItemOrderBy,
  buildKeysetWhere,
  decodeCursor,
  encodeCursor,
  type CursorRow,
  type LibrarySort,
} from "../app/.server/library-query";

// Real-PostgreSQL behaviour suite for keyset (cursor) pagination (to-do.md
// P2-10.3). The unit tests pin the WHERE/ORDER BY/cursor shapes; this suite
// proves the whole thing composes against a live planner: paging forward walks
// every row exactly once in the same order a single ORDER BY produces (no
// skips, no duplicates) even across null groups and value ties, and a backward
// fetch reconstructs the immediately-preceding page.
//
// Env-gated exactly like catalog-search-index.postgres.test.ts /
// sidekick-read-model.postgres.test.ts: a no-op unless KEYSET_POSTGRES_TESTS=1
// and DATABASE_URL points at a throwaway Postgres with the migrations applied.
// Run locally via:
//   KEYSET_POSTGRES_TESTS=1 DATABASE_URL=... \
//     npx vitest run tests/library-keyset.postgres.test.ts
const RUN_POSTGRES_TESTS = process.env.KEYSET_POSTGRES_TESTS === "1";
const SHOP = "keyset-postgres-test-shop.example";
const control = new PrismaClient();

// More than two pages so a full walk exercises real page boundaries, with
// deliberate value ties and NULLs so the id tie-breaker and the null-group
// ordering both get hit.
const ITEM_COUNT = 130;

const CURSOR_SELECT = {
  id: true,
  name: true,
  skuMin: true,
  priceMinCents: true,
  categoryName: true,
  locationsLabel: true,
  createdAt: true,
  sourceUpdatedAt: true,
} as const;

async function deleteTestRows(): Promise<void> {
  await control.squareItem.deleteMany({ where: { shop: SHOP } });
}

async function seed(): Promise<void> {
  await deleteTestRows();
  const base = Date.parse("2026-02-01T00:00:00.000Z");
  const items = [];
  for (let i = 0; i < ITEM_COUNT; i += 1) {
    items.push({
      id: `${SHOP}-item-${String(i).padStart(4, "0")}`,
      shop: SHOP,
      squareItemId: `SQI_${i}`,
      // Only ~10 distinct names => lots of ties the id tie-breaker must resolve.
      name: `Item ${String(i % 10)}`,
      status: "ACTIVE",
      // ~1 in 6 unpriced so the NULL group is non-trivial; the rest collide on
      // a handful of price points.
      priceMinCents: i % 6 === 0 ? null : (i % 7) * 100,
      // ~1 in 8 without a SKU so the NULL group is non-trivial; the rest
      // collide on a handful of SKU values (id breaks the tie).
      skuMin: i % 8 === 0 ? null : `SKU-${String(i % 11).padStart(4, "0")}`,
      categoryName: i % 5 === 0 ? null : `Cat ${i % 4}`,
      locationsLabel: `Loc ${i % 3}`,
      rawJson: {},
      lastRefreshedAt: new Date(base),
      // A few createdAt ties as well.
      createdAt: new Date(base + Math.floor(i / 2) * 60_000),
      // ~1 in 4 without a source revision stamp so the NULL group is
      // non-trivial; the rest collide on a handful of hours.
      sourceUpdatedAt:
        i % 4 === 0 ? null : new Date(base + (i % 9) * 3_600_000),
    });
  }
  await control.squareItem.createMany({ data: items });
}

const SORTS: LibrarySort[] = [
  "name-asc",
  "name-desc",
  "sku-asc",
  "sku-desc",
  "price-asc",
  "price-desc",
  "added-asc",
  "added-desc",
  "updated-asc",
  "updated-desc",
  "category-asc",
  "location-asc",
];

async function fullyOrdered(sort: LibrarySort): Promise<CursorRow[]> {
  return control.squareItem.findMany({
    where: { shop: SHOP },
    orderBy: buildItemOrderBy(sort, "forward"),
    select: CURSOR_SELECT,
  });
}

// Mirrors the loader's forward paging loop.
async function walkForward(sort: LibrarySort): Promise<CursorRow[]> {
  const collected: CursorRow[] = [];
  let cursor = null as ReturnType<typeof decodeCursor>;
  for (let guard = 0; guard < 100; guard += 1) {
    const keyset = buildKeysetWhere(sort, cursor, "forward");
    const where = keyset ? { AND: [{ shop: SHOP }, keyset] } : { shop: SHOP };
    const rows = await control.squareItem.findMany({
      where,
      orderBy: buildItemOrderBy(sort, "forward"),
      take: PAGE_SIZE + 1,
      select: CURSOR_SELECT,
    });
    const hasNext = rows.length > PAGE_SIZE;
    const page = hasNext ? rows.slice(0, PAGE_SIZE) : rows;
    collected.push(...page);
    if (!hasNext || page.length === 0) return collected;
    cursor = decodeCursor(encodeCursor(page[page.length - 1], sort), sort);
  }
  throw new Error("runaway pagination");
}

describe.runIf(RUN_POSTGRES_TESTS)("keyset pagination (postgres)", () => {
  beforeAll(async () => {
    await seed();
  }, 60_000);

  afterAll(async () => {
    await deleteTestRows();
    await control.$disconnect();
    await prisma.$disconnect();
  });

  it("forward paging walks every row exactly once, in the sort's order", async () => {
    for (const sort of SORTS) {
      const expected = await fullyOrdered(sort);
      const walked = await walkForward(sort);

      const walkedIds = walked.map((row) => row.id);
      // No duplicates.
      expect(new Set(walkedIds).size).toBe(walkedIds.length);
      // Complete coverage of the tenant.
      expect(walkedIds.length).toBe(ITEM_COUNT);
      // Identical to a single ORDER BY over the whole set.
      expect(walkedIds).toEqual(expected.map((row) => row.id));
    }
  });

  it("a backward fetch reconstructs the page immediately before a cursor", async () => {
    for (const sort of SORTS) {
      const ordered = await fullyOrdered(sort);
      // Boundary deep enough that a full previous page (plus the sentinel) sits
      // before it, so the trim-from-the-far-end + reverse both get exercised.
      const boundaryIndex = PAGE_SIZE + 10;
      const boundary = ordered[boundaryIndex];
      const cursor = decodeCursor(encodeCursor(boundary, sort), sort);

      const keyset = buildKeysetWhere(sort, cursor, "backward");
      const rows = await control.squareItem.findMany({
        where: { AND: [{ shop: SHOP }, keyset ?? {}] },
        orderBy: buildItemOrderBy(sort, "backward"),
        take: PAGE_SIZE + 1,
        select: CURSOR_SELECT,
      });
      const hasPrevious = rows.length > PAGE_SIZE;
      const page = (hasPrevious ? rows.slice(0, PAGE_SIZE) : rows).reverse();

      // The 50 rows ending just before the boundary, in natural order.
      const expected = ordered.slice(boundaryIndex - PAGE_SIZE, boundaryIndex);
      expect(page.map((row) => row.id)).toEqual(expected.map((row) => row.id));
      expect(hasPrevious).toBe(true);
    }
  });
});
