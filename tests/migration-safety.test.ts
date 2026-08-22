import { describe, expect, it } from "vitest";

// Proves the expand/contract guard (to-do.md P2-11.3). The hazard it exists for
// is structural: scripts/deploy-production.sh runs `prisma migrate deploy`
// BEFORE it restarts the service, so the previous release keeps serving live
// traffic against the new schema for the whole build-and-restart window, and a
// migration that has already committed cannot be undone by failing the deploy.
import {
  checkMigration,
  extractStatements,
  findViolations,
  readMarkers,
} from "../scripts/check-migration-safety.mjs";

const EXPAND = "20260724010000_add_square_item_title";
const CONTRACT = "20260801000000_drop_square_item_name";
const KNOWN = [EXPAND, "20260730000000_unrelated", CONTRACT];

function check(sql: string, overrides: Record<string, unknown> = {}) {
  return checkMigration({
    name: CONTRACT,
    sql,
    knownMigrations: KNOWN,
    addedMigrations: [CONTRACT],
    ...overrides,
  });
}

describe("statement extraction", () => {
  it("ignores prose in comments, which several real migrations put the trigger words in", () => {
    // 20260726120000_keyset_pagination_indexes literally explains which indexes
    // it is replacing, in a comment, using the words DROP and CREATE INDEX. A
    // scanner that matched raw text would fail on the explanation.
    const sql = `
-- This replaces the old index; the previous release had to DROP COLUMN "name"
-- and RENAME the table, which we are NOT doing here.
ALTER TABLE "SquareItem" ADD COLUMN "title" TEXT;
`;

    expect(extractStatements(sql)).toEqual([
      'ALTER TABLE "SquareItem" ADD COLUMN "title" TEXT',
    ]);
    expect(findViolations(sql)).toEqual([]);
  });

  it("splits statements and collapses whitespace", () => {
    const sql = `CREATE TABLE "A" (
  "id" TEXT NOT NULL
);

ALTER TABLE "A" ADD COLUMN "b" TEXT;
`;

    expect(extractStatements(sql)).toEqual([
      'CREATE TABLE "A" ( "id" TEXT NOT NULL )',
      'ALTER TABLE "A" ADD COLUMN "b" TEXT',
    ]);
  });
});

describe("what a single release may not do", () => {
  const unsafe: Array<[string, string]> = [
    ["drop-column", 'ALTER TABLE "SquareItem" DROP COLUMN "name";'],
    ["drop-table", 'DROP TABLE "SquareItem";'],
    [
      "set-not-null",
      'ALTER TABLE "SquareItem" ALTER COLUMN "title" SET NOT NULL;',
    ],
    [
      "rename",
      'ALTER TABLE "SquareItem" RENAME COLUMN "name" TO "title";',
    ],
    [
      "drop-constraint",
      'ALTER TABLE "SquareItem" DROP CONSTRAINT "SquareItem_shop_squareItemId_key";',
    ],
    [
      "alter-column-type",
      'ALTER TABLE "SquareItem" ALTER COLUMN "priceMinCents" SET DATA TYPE BIGINT;',
    ],
    [
      "non-concurrent-index",
      'CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");',
    ],
    [
      // The most common N-1 break there is, and the guard had no rule for it:
      // the old release's INSERTs name every column but this one, and a required
      // column with no default rejects every one of them the instant the
      // migration commits, for the whole migrate-then-restart window.
      "add-not-null-column",
      'ALTER TABLE "SquareItem" ADD COLUMN "kind" TEXT NOT NULL;',
    ],
    [
      "add-constraint",
      'ALTER TABLE "SquareItem" ADD CONSTRAINT "SquareItem_price_nonneg" CHECK ("priceMinCents" >= 0);',
    ],
    [
      "add-constraint",
      'ALTER TABLE "SquareItem" ADD CONSTRAINT "SquareItem_shop_sku_key" UNIQUE ("shop", "sku");',
    ],
    [
      "add-constraint",
      'ALTER TABLE "VariantLink" ADD CONSTRAINT "VariantLink_productLinkId_fkey" FOREIGN KEY ("productLinkId") REFERENCES "ProductLink"("id") ON DELETE CASCADE;',
    ],
    [
      // Split out of non-concurrent-index: a uniqueness constraint is a
      // compatibility problem, not a lock-duration one.
      "unique-index",
      'CREATE UNIQUE INDEX CONCURRENTLY "SquareItem_shop_sku_key" ON "SquareItem"("shop", "sku");',
    ],
  ];

  for (const [index, [rule, sql]] of unsafe.entries()) {
    it(`fails on ${rule} (case ${index + 1})`, () => {
      expect(findViolations(sql).map((v) => v.rule)).toContain(rule);
      expect(check(sql)).not.toEqual([]);
    });
  }

  it("also catches a table rename and an ALTER COLUMN ... TYPE without SET DATA", () => {
    expect(
      findViolations('ALTER TABLE "SquareItem" RENAME TO "Item";').map((v) => v.rule),
    ).toContain("rename");
    expect(
      findViolations('ALTER TABLE "SquareItem" ALTER COLUMN "sku" TYPE VARCHAR(64);').map(
        (v) => v.rule,
      ),
    ).toContain("alter-column-type");
  });

  it("passes purely additive migrations, which is the whole point", () => {
    const sql = `
CREATE TABLE "ReleaseAudit" (
  "id" TEXT NOT NULL,
  "sha" TEXT,
  CONSTRAINT "ReleaseAudit_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "SquareItem" ADD COLUMN "title" TEXT;
ALTER TABLE "SquareItem" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'ITEM';
CREATE INDEX CONCURRENTLY "SquareItem_shop_title_idx" ON "SquareItem"("shop", "title");
`;

    expect(findViolations(sql)).toEqual([]);
    expect(check(sql)).toEqual([]);
  });

  it("exempts a table CREATEd by the same migration", () => {
    // This is the shape Prisma emits for one new model, verbatim: the table,
    // then a unique index per @unique, then a foreign key per relation, and
    // often a plain index. None of it can break the previous release, which has
    // never heard of the table. Without the exemption the guard would fire on
    // every ordinary migration and be routed around within a week.
    const sql = `
CREATE TABLE "ReleaseAudit" (
  "id" TEXT NOT NULL,
  "shop" TEXT NOT NULL,
  "linkId" TEXT NOT NULL,
  CONSTRAINT "ReleaseAudit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReleaseAudit_shop_key" ON "ReleaseAudit"("shop");
CREATE INDEX "ReleaseAudit_linkId_idx" ON "ReleaseAudit"("linkId");
ALTER TABLE "ReleaseAudit" ADD COLUMN "sha" TEXT NOT NULL;
ALTER TABLE "ReleaseAudit" ADD CONSTRAINT "ReleaseAudit_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "ProductLink"("id") ON DELETE CASCADE;
`;

    expect(findViolations(sql)).toEqual([]);
    expect(check(sql)).toEqual([]);
  });

  it("does NOT extend that exemption to a table the migration only touches", () => {
    // Same statements, aimed at a table that already exists. The exemption is
    // about the object being new, not about the migration having created
    // something somewhere.
    const sql = `
CREATE TABLE "ReleaseAudit" ("id" TEXT NOT NULL);
CREATE UNIQUE INDEX "SquareItem_shop_sku_key" ON "SquareItem"("shop", "sku");
ALTER TABLE "SquareItem" ADD COLUMN "sha" TEXT NOT NULL;
`;

    const rules = findViolations(sql).map((v) => v.rule);
    expect(rules).toContain("unique-index");
    expect(rules).toContain("add-not-null-column");
  });
});

describe("the contract-of escape hatch", () => {
  const DROP = 'ALTER TABLE "SquareItem" DROP COLUMN "name";';

  it("clears a destructive statement when it names an already-shipped expand", () => {
    const sql = `-- migration-safety: contract-of ${EXPAND}\n${DROP}`;

    expect(readMarkers(sql).contractOf).toBe(EXPAND);
    expect(check(sql)).toEqual([]);
  });

  it("refuses a marker that names a migration that does not exist", () => {
    const sql = `-- migration-safety: contract-of 19700101000000_invented\n${DROP}`;

    expect(check(sql).join("\n")).toContain("not a migration directory");
  });

  it("refuses a marker that names a LATER migration", () => {
    // "Already deployed" is the entire claim the marker makes. A migration that
    // sorts after this one has not been applied yet, by definition.
    const sql = `-- migration-safety: contract-of 20260830000000_later\n${DROP}`;

    expect(
      checkMigration({
        name: CONTRACT,
        sql,
        knownMigrations: [...KNOWN, "20260830000000_later"],
        addedMigrations: [CONTRACT],
      }).join("\n"),
    ).toContain("does not sort before it");
  });

  it("refuses expand and contract shipping in the same change", () => {
    // The failure the marker exists to make impossible by accident: both halves
    // in one pull request means the old code meets the contract immediately.
    const sql = `-- migration-safety: contract-of ${EXPAND}\n${DROP}`;

    expect(
      checkMigration({
        name: CONTRACT,
        sql,
        knownMigrations: KNOWN,
        addedMigrations: [EXPAND, CONTRACT],
      }).join("\n"),
    ).toContain("added in this same change");
  });

  it("does not let contract-of excuse a non-concurrent index build", () => {
    // Different failure, different justification. A lock-duration problem is
    // not solved by having shipped an expand migration last week.
    const sql =
      `-- migration-safety: contract-of ${EXPAND}\n` +
      'CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");';

    expect(check(sql).join("\n")).toContain("non-concurrent-index");
  });
});

describe("the index-lock escape hatch", () => {
  const INDEX =
    'CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");';

  it("clears the index rule when a reason is written down", () => {
    // prisma migrate deploy wraps each file in a transaction and CONCURRENTLY
    // cannot run inside one, so this hatch is load-bearing, not a convenience.
    const sql = `-- migration-safety: index-lock-reviewed per-tenant-row-counts-are-small\n${INDEX}`;

    expect(readMarkers(sql).indexLockReviewed).toBe(true);
    expect(check(sql)).toEqual([]);
  });

  it("requires an actual reason, not a bare marker", () => {
    const sql = `-- migration-safety: index-lock-reviewed\n${INDEX}`;

    expect(readMarkers(sql).indexLockReviewed).toBe(false);
    expect(check(sql)).not.toEqual([]);
  });

  it("does not let index-lock-reviewed excuse a DROP COLUMN", () => {
    const sql =
      "-- migration-safety: index-lock-reviewed small-table\n" +
      'ALTER TABLE "SquareItem" DROP COLUMN "name";';

    expect(check(sql).join("\n")).toContain("drop-column");
  });

  it("does not let index-lock-reviewed excuse a UNIQUE index", () => {
    // The hole this closes: index-lock-reviewed answers "how long is the lock",
    // which says nothing about whether the previous release is still free to
    // write the duplicate the new constraint forbids. A unique index needs the
    // expand/contract split, so only contract-of clears it.
    const sql =
      "-- migration-safety: index-lock-reviewed small-table\n" +
      'CREATE UNIQUE INDEX "SquareItem_shop_sku_key" ON "SquareItem"("shop", "sku");';

    expect(check(sql).join("\n")).toContain("unique-index");
  });

  it("still lets index-lock-reviewed clear a NON-unique index, which is its job", () => {
    const sql =
      "-- migration-safety: index-lock-reviewed per-tenant-row-counts-are-small\n" +
      'CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");';

    expect(check(sql)).toEqual([]);
  });
});

describe("markers bind to a statement, not to the file", () => {
  const EXPAND_MARKER = `-- migration-safety: contract-of ${EXPAND}`;

  it("does not let one justified DROP COLUMN clear an unrelated DROP TABLE", () => {
    // The whole failure mode: the marker was written for the drop below it, was
    // reviewed for the drop below it, and silently absolved a destructive
    // statement somebody appended months later without reading it.
    const sql = `${EXPAND_MARKER}
ALTER TABLE "SquareItem" DROP COLUMN "name";

DROP TABLE "ItemMapping";
`;

    const failures = check(sql).join("\n");
    expect(failures).toContain("drop-table");
    expect(failures).not.toContain("drop-column");
  });

  it("does not let a marker clear a statement that came BEFORE it", () => {
    const sql = `DROP TABLE "ItemMapping";

${EXPAND_MARKER}
ALTER TABLE "SquareItem" DROP COLUMN "name";
`;

    const failures = check(sql).join("\n");
    expect(failures).toContain("drop-table");
    expect(failures).not.toContain("drop-column");
  });

  it("clears each statement that carries its own marker", () => {
    const sql = `${EXPAND_MARKER}
ALTER TABLE "SquareItem" DROP COLUMN "name";

${EXPAND_MARKER}
DROP TABLE "ItemMapping";
`;

    expect(check(sql)).toEqual([]);
  });

  it("accepts a marker trailing the statement on its own line", () => {
    // The other idiom authors reach for. It is unambiguous (the marker is on the
    // statement's line), so it binds to that statement rather than the next.
    const sql = `ALTER TABLE "SquareItem" DROP COLUMN "name"; ${EXPAND_MARKER}\nDROP TABLE "ItemMapping";\n`;

    const failures = check(sql).join("\n");
    expect(failures).toContain("drop-table");
    expect(failures).not.toContain("drop-column");
  });

  it("keeps the index and contract hatches on separate statements", () => {
    const sql = `-- migration-safety: index-lock-reviewed small-table
CREATE INDEX "SquareItem_shop_sku_idx" ON "SquareItem"("shop", "sku");

${EXPAND_MARKER}
ALTER TABLE "SquareItem" DROP COLUMN "name";
`;

    expect(check(sql)).toEqual([]);
  });

  it("reports the unverifiable contract-of name once, however many statements name it", () => {
    const sql = `-- migration-safety: contract-of 19700101000000_invented
ALTER TABLE "SquareItem" DROP COLUMN "name";

-- migration-safety: contract-of 19700101000000_invented
DROP TABLE "ItemMapping";
`;

    const failures = check(sql);
    expect(
      failures.filter((line) => line.includes("not a migration directory")),
    ).toHaveLength(1);
  });
});
