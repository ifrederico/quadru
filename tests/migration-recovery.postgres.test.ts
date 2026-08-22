import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real-PostgreSQL MIGRATION forward-recovery suite (to-do.md P2-12.3). Prisma's
// migration chain is deployed to a LIVE database with `prisma migrate deploy`,
// which applies only the not-yet-applied migrations onto whatever schema state
// is already there — production is never reset. Two forward-recovery properties
// have to hold for a deploy to be safe, and neither is exercised by any unit
// suite (they are `prisma migrate deploy` behaviours against a real server):
//
//   1. FROM SCRATCH — an empty database can have the WHOLE chain applied in
//      order, cleanly, with no pending migrations and no drift afterwards.
//   2. FROM THE PREVIOUSLY-RELEASED SCHEMA — a database already at the last
//      pre-wave release (every migration whose timestamp is before the
//      20260723 wave work) can have the newer wave migrations applied ON TOP,
//      cleanly, reaching the same up-to-date state. This is what the actual
//      production deploy of this branch will do.
//
// The suite creates and drops its OWN throwaway databases (never touching
// quadru_dev or the crash-recovery suite's DB) and shells out to the repo's
// pinned Prisma CLI. It is env-gated and SKIPS cleanly unless
// MIGRATION_POSTGRES_TESTS=1 and MIGRATION_POSTGRES_BASE_URL is set to a base
// libpq URL WITHOUT a database name, e.g.:
//   MIGRATION_POSTGRES_TESTS=1 \
//   MIGRATION_POSTGRES_BASE_URL=postgresql://user@localhost:5432 \
//     vitest run tests/migration-recovery.postgres.test.ts
// It also needs the local `psql` client on PATH; it skips (not fails) when it is
// absent, mirroring the other Postgres suites' assumption of a real local
// server.
const BASE_URL = process.env.MIGRATION_POSTGRES_BASE_URL;
const RUN =
  process.env.MIGRATION_POSTGRES_TESTS === "1" &&
  typeof BASE_URL === "string" &&
  BASE_URL.length > 0;

const REPO_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "prisma", "migrations");
// The wave work all starts at 20260723; everything lexically before it is the
// previously-released baseline (0_init sorts first, as required).
const WAVE_CUTOFF = "20260723";

function hasTool(tool: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const TOOLS_PRESENT = hasTool("psql");

// The libpq maintenance connection used only to CREATE/DROP the throwaway DBs.
function maintenanceUrl(): string {
  const sep = BASE_URL!.endsWith("/") ? "" : "/";
  return `${BASE_URL}${sep}postgres`;
}

function baselineMigrations(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name !== "migration_lock.toml")
    .filter((name) =>
      fs.statSync(path.join(MIGRATIONS_DIR, name)).isDirectory(),
    )
    .filter((name) => name < WAVE_CUTOFF)
    .sort();
}

function dbUrl(dbName: string): string {
  // UTC session for the same reason the other suites require it; the migrations
  // themselves are timezone-agnostic but production deploys in UTC.
  const sep = BASE_URL!.endsWith("/") ? "" : "/";
  return `${BASE_URL}${sep}${dbName}?options=-c%20timezone%3DUTC`;
}

function createDb(dbName: string): void {
  // dbName is a fixed internal identifier (see suffix below), never user input.
  execFileSync(
    "psql",
    [maintenanceUrl(), "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE "${dbName}"`],
    { stdio: "ignore" },
  );
}

function dropDb(dbName: string): void {
  try {
    execFileSync(
      "psql",
      [
        maintenanceUrl(),
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`,
      ],
      { stdio: "ignore" },
    );
  } catch {
    // Best-effort teardown; a leaked throwaway DB is harmless.
  }
}

function migrateDeploy(dbName: string, schemaPath: string): string {
  return execFileSync(
    "npx",
    ["prisma", "migrate", "deploy", "--schema", schemaPath],
    {
      cwd: REPO_ROOT,
      // Both, and to the SAME throwaway database: the schema declares
      // directUrl, and the prisma migrate commands connect through THAT one.
      // Set only DATABASE_URL here and they would run against whatever
      // DIRECT_DATABASE_URL the environment happens to carry (in CI, the shared
      // quadru_test database) instead of the disposable one under test.
      env: {
        ...process.env,
        DATABASE_URL: dbUrl(dbName),
        DIRECT_DATABASE_URL: dbUrl(dbName),
      },
      encoding: "utf8",
    },
  );
}

function migrateStatus(dbName: string, schemaPath: string): string {
  // `migrate status` exits non-zero when migrations are pending or drift is
  // detected, so a clean up-to-date database returns 0 and this does not throw.
  return execFileSync(
    "npx",
    ["prisma", "migrate", "status", "--schema", schemaPath],
    {
      cwd: REPO_ROOT,
      // Both, and to the SAME throwaway database: the schema declares
      // directUrl, and the prisma migrate commands connect through THAT one.
      // Set only DATABASE_URL here and they would run against whatever
      // DIRECT_DATABASE_URL the environment happens to carry (in CI, the shared
      // quadru_test database) instead of the disposable one under test.
      env: {
        ...process.env,
        DATABASE_URL: dbUrl(dbName),
        DIRECT_DATABASE_URL: dbUrl(dbName),
      },
      encoding: "utf8",
    },
  );
}

/** Build a temp Prisma project whose migrations dir holds ONLY the baseline
 *  subset, so `migrate deploy` against it stops at the previously-released
 *  schema. Returns the temp schema path. */
function stageBaselineSchema(): { schemaPath: string; cleanup: () => void } {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "quadru-migbase-"));
  const migDir = path.join(tempRoot, "migrations");
  fs.mkdirSync(migDir);
  fs.copyFileSync(
    path.join(MIGRATIONS_DIR, "migration_lock.toml"),
    path.join(migDir, "migration_lock.toml"),
  );
  for (const name of baselineMigrations()) {
    fs.cpSync(path.join(MIGRATIONS_DIR, name), path.join(migDir, name), {
      recursive: true,
    });
  }
  // schema.prisma must sit beside the migrations dir; copy the real one verbatim
  // (it reads env("DATABASE_URL")/env("DIRECT_DATABASE_URL"), both of which we
  // set per-invocation).
  const schemaPath = path.join(tempRoot, "schema.prisma");
  fs.copyFileSync(
    path.join(REPO_ROOT, "prisma", "schema.prisma"),
    schemaPath,
  );
  return { schemaPath, cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }) };
}

const SUITE_ENABLED = RUN && TOOLS_PRESENT;
const REAL_SCHEMA = path.join(REPO_ROOT, "prisma", "schema.prisma");
const suffix = `${Date.now()}_${process.pid}`;
const FRESH_DB = `quadru_migchain_fresh_${suffix}`;
const PREV_DB = `quadru_migchain_prev_${suffix}`;

describe.runIf(SUITE_ENABLED)("Migration forward-recovery (PostgreSQL)", () => {
  beforeAll(() => {
    dropDb(FRESH_DB);
    dropDb(PREV_DB);
  });

  afterAll(() => {
    dropDb(FRESH_DB);
    dropDb(PREV_DB);
  });

  // Each case shells out to `prisma migrate deploy` over the full chain against a
  // throwaway database. That is ~6-10s of real work locally and slower on CI, so
  // both cases carry an explicit timeout: vitest's 5s default fails them every
  // time the suite is actually enabled, which is invisible while it is env-gated.
  it("applies the whole migration chain from scratch with no pending migrations or drift", { timeout: 180_000 }, () => {
    createDb(FRESH_DB);
    try {
      const out = migrateDeploy(FRESH_DB, REAL_SCHEMA);
      expect(out).toMatch(/migrations have been successfully applied|No pending migrations/i);
      const status = migrateStatus(FRESH_DB, REAL_SCHEMA);
      expect(status).toMatch(/up to date/i);
    } finally {
      dropDb(FRESH_DB);
    }
  });

  it("applies the wave migrations forward onto the previously-released schema", { timeout: 180_000 }, () => {
    const { schemaPath, cleanup } = stageBaselineSchema();
    createDb(PREV_DB);
    try {
      // (1) Bring the DB to the previously-released schema (baseline only).
      const baselineOut = migrateDeploy(PREV_DB, schemaPath);
      expect(baselineOut).toMatch(/successfully applied|No pending migrations/i);

      // (2) Forward-apply the wave migrations on top, exactly as this branch's
      //     production deploy will. This is the real forward-recovery path.
      const forwardOut = migrateDeploy(PREV_DB, REAL_SCHEMA);
      expect(forwardOut).toMatch(/successfully applied/i);

      // (3) The upgraded DB is clean and up to date — no pending, no drift.
      const status = migrateStatus(PREV_DB, REAL_SCHEMA);
      expect(status).toMatch(/up to date/i);
    } finally {
      dropDb(PREV_DB);
      cleanup();
    }
  });
});
