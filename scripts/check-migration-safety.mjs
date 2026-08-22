#!/usr/bin/env node

// -----------------------------------------------------------------------
// Expand/contract migration guard (to-do.md P2-11.3).
//
// WHY THIS EXISTS: scripts/deploy-production.sh runs `prisma migrate deploy`
// BEFORE it restarts the service (line order is deliberate: the build has to
// succeed against the migrated schema). For the whole window between the
// migration committing and systemd finishing the restart, the PREVIOUS
// release's process is still serving live traffic against the NEW schema. Any
// migration that the old code cannot survive is a self-inflicted outage, and
// one that has already committed cannot be undone by failing the deploy.
//
// So the rule is structural, not stylistic: a release may only ADD things the
// old code ignores. Anything that removes, narrows, renames or retypes what the
// old code still reads has to wait for a LATER release, once the expand half is
// confirmed live. prisma/migrations/README.md spells out the two-release split.
//
// SCOPE: only migrations ADDED in the diff under review are checked. The
// migrations already in the repo were written before this guard existed and are
// long since applied in production, so re-litigating them would only teach
// everyone to pass --all=false and move on. What matters is that the NEXT one is
// safe.
//
// ESCAPE HATCHES (both are marker comments in the migration.sql itself, so the
// justification lives next to the statement forever, not in a PR comment):
//
//   -- migration-safety: contract-of <expand-migration-directory>
//     Declares this migration the CONTRACT half of a split, naming the expand
//     migration that already shipped. The name is verified: it must be a real
//     migration directory, it must sort BEFORE this one, and it must not be
//     added in this same diff — expand and contract shipping together is exactly
//     the bug this guard exists to catch.
//
//   -- migration-safety: index-lock-reviewed <reason>
//     Clears the non-unique CREATE INDEX rule only. Needed because `prisma
//     migrate deploy` wraps each migration file in a transaction and CREATE
//     INDEX CONCURRENTLY cannot run inside one, so on Prisma the honest options
//     are "this table is small enough that the ACCESS EXCLUSIVE lock is a
//     non-event" or "build the index out of band". The marker forces the author
//     to say which, in writing. It deliberately CANNOT clear a unique index:
//     that one is a compatibility problem, not a lock-duration problem, and it
//     has its own rule.
//
// MARKERS ARE STATEMENT-SCOPED, NOT FILE-SCOPED. A marker applies to the next
// statement that ends after it (which includes a trailing comment on the
// statement's own line), and to nothing else. File-scoped markers meant one
// justified DROP COLUMN silently cleared every other destructive statement in
// the same file, including one added later by someone who never read the marker.
//
// A TABLE CREATED IN THE SAME MIGRATION IS EXEMPT from the compatibility rules.
// The whole hazard is the PREVIOUS release reading and writing an object while
// the schema moves under it, and the previous release cannot be using a table
// this migration is introducing. Without this, every ordinary Prisma migration
// that adds a model would trip the guard: Prisma emits CREATE TABLE, then
// CREATE UNIQUE INDEX for each @unique and ALTER TABLE ... ADD CONSTRAINT ...
// FOREIGN KEY for each relation, all in the one file.
// -----------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "prisma", "migrations");

// -----------------------------------------------------------------------
// SQL scanning
// -----------------------------------------------------------------------

/** @typedef {{ contractOf: string | null, indexLockReviewed: boolean }} Markers */

/** @returns {Markers} */
function noMarkers() {
  return { contractOf: null, indexLockReviewed: false };
}

/**
 * Read marker comments out of one comment's text and fold them into `into`.
 *
 * The reason/name has to be on the SAME line as the marker. `\s` would run past
 * the newline and happily accept the next SQL statement as the argument, which
 * turns "the marker requires a justification" into "the marker requires that
 * something follows it".
 *
 * @param {string} comment
 * @param {Markers} into
 */
function foldMarkers(comment, into) {
  const contract = /migration-safety:[^\S\n]*contract-of[^\S\n]+(\S+)/i.exec(comment);
  if (contract) into.contractOf = contract[1];
  if (/migration-safety:[^\S\n]*index-lock-reviewed[^\S\n]+\S+/i.test(comment)) {
    into.indexLockReviewed = true;
  }
}

/**
 * Split into statements, each carrying the markers that preceded it.
 *
 * Comments are stripped from the code text so a rule can never fire on prose
 * (several of this repo's migrations explain in a comment exactly which index
 * they are replacing, using the words the rules match on), but they are read for
 * markers on the way past, which is what binds a marker to ONE statement rather
 * than to the whole file. Block comments are blanked in place rather than
 * removed so line structure, and therefore that binding, survives them.
 *
 * @param {string} sql
 * @returns {{ statement: string, markers: Markers }[]}
 */
export function extractAnnotatedStatements(sql) {
  const blanked = sql.replace(/\/\*[\s\S]*?\*\//g, (block) =>
    block.replace(/[^\n]/g, " "),
  );

  const statements = [];
  let pending = noMarkers();
  let buffer = "";

  for (const line of blanked.split("\n")) {
    const commentAt = line.indexOf("--");
    // Markers are folded BEFORE the line's code is split, so a trailing
    // `DROP TABLE "A"; -- migration-safety: contract-of X` binds to the
    // statement on its own line, which is the other idiom authors reach for.
    if (commentAt >= 0) foldMarkers(line.slice(commentAt), pending);
    buffer += (commentAt >= 0 ? line.slice(0, commentAt) : line) + "\n";

    let terminator = buffer.indexOf(";");
    while (terminator >= 0) {
      const statement = buffer.slice(0, terminator).replace(/\s+/g, " ").trim();
      buffer = buffer.slice(terminator + 1);
      if (statement.length > 0) {
        statements.push({ statement, markers: pending });
        pending = noMarkers();
      }
      terminator = buffer.indexOf(";");
    }
  }

  // A final statement with no trailing semicolon still has to be checked.
  const tail = buffer.replace(/\s+/g, " ").trim();
  if (tail.length > 0) statements.push({ statement: tail, markers: pending });

  return statements;
}

/**
 * @param {string} sql
 * @returns {string[]} whitespace-collapsed statements, comments removed
 */
export function extractStatements(sql) {
  return extractAnnotatedStatements(sql).map((entry) => entry.statement);
}

/**
 * The table a statement operates on, upper-cased and unquoted, or null when the
 * statement names none. Only the two shapes the rules below can fire on are
 * recognised: ALTER TABLE and CREATE ... INDEX ... ON.
 *
 * @param {string} statement
 * @returns {string | null}
 */
export function targetTable(statement) {
  const alter = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?("[^"]+"|[\w.]+)/i.exec(
    statement,
  );
  if (alter) return alter[1].replace(/"/g, "").toUpperCase();

  const index = /^CREATE\s+(?:UNIQUE\s+)?INDEX\b[\s\S]*?\sON\s+(?:ONLY\s+)?("[^"]+"|[\w.]+)/i.exec(
    statement,
  );
  if (index) return index[1].replace(/"/g, "").toUpperCase();

  return null;
}

/**
 * Every table CREATEd by these statements, upper-cased and unquoted. See the
 * "a table created in the same migration is exempt" note in the header.
 *
 * @param {string[]} statements
 * @returns {Set<string>}
 */
export function tablesCreatedBy(statements) {
  const created = new Set();
  for (const statement of statements) {
    const match = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[\w.]+)/i.exec(
      statement,
    );
    if (match) created.add(match[1].replace(/"/g, "").toUpperCase());
  }
  return created;
}

/**
 * The rules. Each one names a change the PREVIOUS release's code cannot survive
 * while it is still serving, except non-concurrent-index, which is about lock
 * duration rather than compatibility.
 *
 * `newTableIsFine` marks the rules whose whole hazard is the previous release
 * touching the object. Those are skipped when the statement's table is CREATEd
 * by the same migration: nothing is reading or writing a table that did not
 * exist a statement ago, and nothing holds a lock on it either.
 */
export const RULES = [
  {
    id: "drop-column",
    matches: (s) => /\bDROP\s+COLUMN\b/.test(s),
    explain:
      "old code still SELECTs and INSERTs this column; dropping it errors every query that names it",
  },
  {
    id: "drop-table",
    matches: (s) => /\bDROP\s+TABLE\b/.test(s),
    explain: "old code still reads and writes this table",
  },
  {
    id: "set-not-null",
    matches: (s) => /\bALTER\b[\s\S]*\bSET\s+NOT\s+NULL\b/.test(s),
    explain:
      "old code still INSERTs rows without this column; the constraint rejects them",
  },
  {
    id: "rename",
    matches: (s) => /\bRENAME\b/.test(s),
    explain:
      "a rename is a drop and an add at once: old code addresses the old name, new code the new one, and no single schema serves both",
  },
  {
    id: "drop-constraint",
    matches: (s) => /\bDROP\s+CONSTRAINT\b/.test(s),
    explain:
      "old code may rely on the constraint for correctness (unique keys back its upserts and idempotency guarantees)",
  },
  {
    id: "alter-column-type",
    matches: (s) =>
      /\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/.test(s),
    explain:
      "old code reads and writes the old type; a rewrite also takes an ACCESS EXCLUSIVE lock for the whole table",
  },
  {
    // The other half of set-not-null: that rule catches tightening an EXISTING
    // column, this one catches introducing an already-tightened one. A default
    // clears it, because then the old release's INSERT still produces a row.
    id: "add-not-null-column",
    matches: (s) =>
      /\bADD\s+COLUMN\b/.test(s) &&
      /\bNOT\s+NULL\b/.test(s) &&
      !/\bDEFAULT\b/.test(s),
    explain:
      "old code INSERTs rows without this column, and a required column with no default rejects every one of them from the moment the migration commits",
    newTableIsFine: true,
  },
  {
    // Prisma writes foreign keys this way for a NEW model too, which is why the
    // created-table exemption is load-bearing rather than a nicety.
    id: "add-constraint",
    matches: (s) =>
      /\bADD\s+CONSTRAINT\b/.test(s) &&
      /\b(?:CHECK|UNIQUE|FOREIGN\s+KEY|PRIMARY\s+KEY|EXCLUDE)\b/.test(s),
    explain:
      "the constraint is enforced the instant it commits, and old code is still writing rows that were written to satisfy the OLD shape; it also validates the existing rows under a lock",
    newTableIsFine: true,
  },
  {
    // Split out of non-concurrent-index. A unique index is a COMPATIBILITY
    // problem, not a lock-duration one, so index-lock-reviewed must not clear
    // it: "the table is small" says nothing about whether the previous release
    // is free to write the duplicate that this index forbids.
    id: "unique-index",
    matches: (s) => /^CREATE\s+UNIQUE\s+INDEX\b/.test(s),
    explain:
      "old code has no idea this pair has to be unique and is still free to write a duplicate; the build fails outright if one already exists",
    newTableIsFine: true,
  },
  {
    id: "non-concurrent-index",
    matches: (s) =>
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/.test(s) && !/\bCONCURRENTLY\b/.test(s),
    explain:
      "a plain CREATE INDEX holds an ACCESS EXCLUSIVE lock for the whole build, blocking every reader and writer of the table",
    marker: "index-lock-reviewed",
    newTableIsFine: true,
  },
];

/**
 * Every rule violated by this SQL, one entry per (rule, statement) pair, each
 * carrying the markers of the statement that produced it.
 *
 * @param {string} sql
 * @returns {{ rule: string, explain: string, marker: string, markers: Markers, statement: string }[]}
 */
export function findViolations(sql) {
  const annotated = extractAnnotatedStatements(sql);
  const createdTables = tablesCreatedBy(annotated.map((entry) => entry.statement));

  const violations = [];
  for (const { statement, markers } of annotated) {
    const upper = statement.toUpperCase();
    const table = targetTable(statement);
    for (const rule of RULES) {
      if (!rule.matches(upper)) continue;
      if (rule.newTableIsFine && table !== null && createdTables.has(table)) continue;
      violations.push({
        rule: rule.id,
        explain: rule.explain,
        marker: rule.marker ?? "contract-of",
        markers,
        statement: statement.length > 160 ? `${statement.slice(0, 157)}...` : statement,
      });
    }
  }
  return violations;
}

/**
 * Every marker in the file, folded together. Reporting and diagnostics only:
 * clearing a violation uses the violation's OWN statement-scoped markers.
 *
 * @param {string} sql
 * @returns {Markers}
 */
export function readMarkers(sql) {
  const all = noMarkers();
  for (const { markers } of extractAnnotatedStatements(sql)) {
    if (markers.contractOf) all.contractOf = markers.contractOf;
    if (markers.indexLockReviewed) all.indexLockReviewed = true;
  }
  return all;
}

/**
 * Check one added migration. Returns human-readable failure lines; an empty
 * array means the migration is safe to ship in a single release.
 *
 * `knownMigrations` is every migration directory in the repo and
 * `addedMigrations` is the subset added in this diff: together they are what
 * makes the contract-of marker verifiable rather than decorative.
 *
 * @param {{ name: string, sql: string, knownMigrations?: string[], addedMigrations?: string[] }} input
 * @returns {string[]}
 */
export function checkMigration({
  name,
  sql,
  knownMigrations = [],
  addedMigrations = [],
}) {
  const violations = findViolations(sql);
  if (violations.length === 0) return [];

  const failures = [];

  // Validate a contract-of marker BEFORE letting it clear anything. An
  // unverified marker would be a hole big enough to drive the whole guard
  // through: "contract-of whatever" in a comment and the deploy proceeds.
  // Memoised per named expand migration, so a file that names the same one over
  // several statements reports the problem once.
  /** @type {Map<string, boolean>} */
  const contractVerdicts = new Map();
  const contractSatisfiedBy = (expand) => {
    const cached = contractVerdicts.get(expand);
    if (cached !== undefined) return cached;

    let satisfied = false;
    if (!knownMigrations.includes(expand)) {
      failures.push(
        `${name}: contract-of names "${expand}", which is not a migration directory in prisma/migrations.`,
      );
    } else if (expand >= name) {
      failures.push(
        `${name}: contract-of names "${expand}", which does not sort before it. The expand half has to have shipped ALREADY.`,
      );
    } else if (addedMigrations.includes(expand)) {
      failures.push(
        `${name}: contract-of names "${expand}", which is added in this same change. Expand and contract must ship in DIFFERENT releases, with the expand confirmed live in between.`,
      );
    } else {
      satisfied = true;
    }

    contractVerdicts.set(expand, satisfied);
    return satisfied;
  };

  for (const violation of violations) {
    // The violation's OWN markers, not the file's. One justified DROP COLUMN
    // used to clear an unrelated DROP TABLE three statements later.
    const cleared =
      violation.marker === "contract-of"
        ? violation.markers.contractOf !== null &&
          contractSatisfiedBy(violation.markers.contractOf)
        : violation.markers.indexLockReviewed;
    if (cleared) continue;
    failures.push(
      `${name}: ${violation.rule} is unsafe while the previous release is still serving (${violation.explain}).\n` +
        `    ${violation.statement}\n` +
        `    Split the change across two releases, or add: -- migration-safety: ${violation.marker} <${
          violation.marker === "contract-of" ? "already-deployed expand migration" : "reason"
        }>`,
    );
  }

  return failures;
}

// -----------------------------------------------------------------------
// Repository / git plumbing
// -----------------------------------------------------------------------

/** Every migration directory currently in the repo, sorted as Prisma orders them. */
export function listMigrations(migrationsDir = MIGRATIONS_DIR) {
  if (!fs.existsSync(migrationsDir)) return [];
  return fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function git(args) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
}

function refExists(ref) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Migration directories whose migration.sql is ADDED between baseRef and HEAD.
 * Three-dot: on a pull request the base is the target branch tip, and on a push
 * it is the previous tip, so comparing against the merge base is correct in both
 * cases and never reports migrations that merely arrived on the base branch.
 *
 * @param {string} baseRef
 * @returns {string[]}
 */
export function addedMigrationsSince(baseRef) {
  const output = git([
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${baseRef}...HEAD`,
    "--",
    "prisma/migrations",
  ]);

  const names = new Set();
  for (const line of output.split("\n")) {
    const match = /^prisma\/migrations\/([^/]+)\/migration\.sql$/.exec(line.trim());
    if (match) names.add(match[1]);
  }
  return [...names].sort();
}

function readMigrationSql(name, migrationsDir = MIGRATIONS_DIR) {
  return fs.readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8");
}

function main(argv) {
  const args = argv.slice(2);
  const all = args.includes("--all");
  const baseIndex = args.indexOf("--base");
  const baseRef =
    baseIndex >= 0
      ? args[baseIndex + 1]
      : process.env.QUADRU_MIGRATION_BASE_REF || "origin/main";

  const knownMigrations = listMigrations();
  let targets;

  if (all) {
    targets = knownMigrations;
  } else if (!refExists(baseRef)) {
    // No baseline to diff against (a shallow clone, a brand-new branch, or the
    // first push to a repository). Say so loudly and pass: failing here would
    // block every deploy for a reason that has nothing to do with the schema,
    // and scanning everything would fail on migrations that shipped years of
    // releases ago.
    console.log(
      `check:migrations: base ref "${baseRef}" is not available; no added migrations to check.`,
    );
    return 0;
  } else {
    targets = addedMigrationsSince(baseRef);
  }

  if (targets.length === 0) {
    console.log(`check:migrations: no migrations added since ${baseRef}. OK.`);
    return 0;
  }

  const failures = [];
  for (const name of targets) {
    failures.push(
      ...checkMigration({
        name,
        sql: readMigrationSql(name),
        knownMigrations,
        addedMigrations: all ? [] : targets,
      }),
    );
  }

  if (failures.length > 0) {
    console.error(
      "check:migrations: this release migrates the database while the PREVIOUS release is still serving.\n" +
        "See prisma/migrations/README.md for the expand/contract split.\n",
    );
    for (const failure of failures) console.error(`  - ${failure}\n`);
    return 1;
  }

  console.log(
    `check:migrations: ${targets.length} added migration(s) checked, all expand-only. OK.`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv));
}
