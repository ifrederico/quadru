// scripts/resolve-direct-database-url.sh — the NON-BREAKING half of the
// DATABASE_URL / DIRECT_DATABASE_URL split.
//
// prisma/schema.prisma declares `directUrl = env("DIRECT_DATABASE_URL")`, and
// prisma treats that as mandatory: without it every migrate command dies with
// "Environment variable not found" BEFORE it connects. Since the schema-level
// requirement cannot be softened, the fallback has to live in the one place
// every migrate path funnels through, and it has to hold for the paths that run
// unattended: `npm run dev` (shopify.web.toml migrates before starting the
// server) and scripts/deploy-production.sh. Both would hard-fail on a checkout
// whose .env predates the split, which is every checkout at the moment the
// split lands.
//
// These tests drive the real script, because the behaviour under test IS the
// shell script; a reimplementation in TypeScript would pass while production
// still broke.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(
  __dirname,
  "..",
  "scripts",
  "resolve-direct-database-url.sh",
);

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "quadru-direct-url-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Run the script with a CLEAN environment (neither variable inherited unless
 *  this call sets it), plus an optional .env file argument. */
function resolve(
  env: Record<string, string> = {},
  envFileContents?: string,
): { stdout: string; status: number; stderr: string } {
  const args: string[] = [];
  if (envFileContents !== undefined) {
    const envFile = path.join(tempDir, ".env");
    fs.writeFileSync(envFile, envFileContents);
    args.push(envFile);
  }
  try {
    const stdout = execFileSync("sh", [SCRIPT, ...args], {
      // PATH only: DATABASE_URL / DIRECT_DATABASE_URL must never leak in from
      // the developer machine running the suite.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      encoding: "utf8",
    });
    return { stdout: stdout.trim(), status: 0, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stderr?: string };
    return {
      stdout: "",
      status: failure.status ?? -1,
      stderr: String(failure.stderr ?? ""),
    };
  }
}

describe("resolve-direct-database-url.sh", () => {
  it("defaults to DATABASE_URL when DIRECT_DATABASE_URL is unset", () => {
    // The whole point: an environment that predates the split still migrates,
    // exactly where it migrated before.
    const result = resolve({ DATABASE_URL: "postgresql://app@host/quadru" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("postgresql://app@host/quadru");
  });

  it("prefers an explicit DIRECT_DATABASE_URL over DATABASE_URL", () => {
    // Setting it is what buys the guarantee that no statement_timeout on
    // DATABASE_URL can abort a long index build, so it has to win.
    const result = resolve({
      DATABASE_URL: "postgresql://app@host/quadru?options=-c%20statement_timeout%3D5000",
      DIRECT_DATABASE_URL: "postgresql://app@host/quadru",
    });
    expect(result.stdout).toBe("postgresql://app@host/quadru");
  });

  it("reads either variable out of the env file, since prisma loads .env itself", () => {
    // On a dev machine NEITHER variable is exported: they live only in .env,
    // which prisma loads on its own. A wrapper that inspected just its own
    // environment would wrongly conclude nothing is configured.
    expect(
      resolve({}, 'DATABASE_URL="postgresql://dev@localhost:5432/quadru_dev"\n')
        .stdout,
    ).toBe("postgresql://dev@localhost:5432/quadru_dev");

    expect(
      resolve(
        {},
        [
          "DATABASE_URL=postgresql://dev@localhost:5432/quadru_dev?pool=1",
          "export DIRECT_DATABASE_URL='postgresql://dev@localhost:5432/quadru_dev'",
        ].join("\n"),
      ).stdout,
    ).toBe("postgresql://dev@localhost:5432/quadru_dev");
  });

  it("lets the real environment override the env file", () => {
    const result = resolve(
      { DIRECT_DATABASE_URL: "postgresql://ci@localhost/quadru_test" },
      "DIRECT_DATABASE_URL=postgresql://stale@localhost/old\n",
    );
    expect(result.stdout).toBe("postgresql://ci@localhost/quadru_test");
  });

  it("never sources the file, so a value with shell metacharacters is inert", () => {
    // A connection string is a value. Sourcing one would execute whatever it
    // contains, and passwords legitimately carry $, ` and ;.
    const marker = path.join(tempDir, "pwned");
    const result = resolve(
      {},
      `DATABASE_URL="postgresql://a:p\`touch ${marker}\`@h/db"\n`,
    );
    expect(result.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stdout).toContain("touch");
  });

  it("fails with an actionable message only when BOTH are absent", () => {
    const result = resolve({}, "SHOPIFY_API_KEY=abc\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DIRECT_DATABASE_URL");
    expect(result.stderr).toContain("DATABASE_URL");
  });
});

// A correct resolver that nothing calls fixes nothing. These pin the WIRING: the
// unattended migrate paths, which are the ones that would break a checkout whose
// .env predates the split.
describe("every unattended migrate path goes through the resolver", () => {
  const repoRoot = path.resolve(__dirname, "..");

  function read(relative: string): string {
    return fs.readFileSync(path.join(repoRoot, relative), "utf8");
  }

  it("the Shopify dev command migrates through scripts/prisma.sh", () => {
    // `shopify app dev` runs this before starting the server, so a failure here
    // is a failure of `npm run dev` itself.
    const web = read("shopify.web.toml");
    const devLine = web
      .split("\n")
      .find((line) => line.trimStart().startsWith("dev ="));
    expect(devLine).toBeDefined();
    expect(devLine).toContain("scripts/prisma.sh");
    expect(devLine).not.toMatch(/npx prisma migrate/);
  });

  it("the npm setup scripts migrate through scripts/prisma.sh", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<
      string,
      string
    >;
    for (const [name, command] of Object.entries(scripts)) {
      if (!/prisma (migrate deploy|db push)/.test(command)) continue;
      expect(
        command,
        `npm script "${name}" migrates without the DIRECT_DATABASE_URL default`,
      ).toContain("scripts/prisma.sh");
    }
  });

  it("the production deploy resolves DIRECT_DATABASE_URL before migrating", () => {
    const deploy = read("scripts/deploy-production.sh");
    expect(deploy).toContain("resolve-direct-database-url.sh");
    // And it must no longer hard-fail merely because the variable is absent.
    expect(deploy).not.toMatch(/DIRECT_DATABASE_URL is not set/);
    expect(deploy.indexOf("resolve-direct-database-url.sh")).toBeLessThan(
      deploy.indexOf("prisma migrate deploy"),
    );
  });
});
