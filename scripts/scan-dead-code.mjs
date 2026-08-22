// Dead-code discovery for the janitor (report phase).
//
// Runs Knip twice — the complete graph (app + tests + scripts + config) and
// the strict production graph (shipped entry points only) — and intersects
// the two "unused files" lists. A file is a deletion CANDIDATE only when both
// graphs agree it is unreachable AND every deterministic guard below passes.
// The guards live HERE, not in the model prompt, so loosening one is a
// reviewable diff to this file rather than a quiet change in behaviour.
//
// This script only reports. It never deletes anything, and it always exits 0:
// findings are the artifact, not a failure. See
// .claude/skills/dead-code-janitor/SKILL.md for what is allowed to act on the
// manifest, and how.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPORTS_DIR = "reports";

// The version this parser was READ AGAINST, not merely the one that happened
// to be installed. The per-entry assertions in knipJson() cannot catch every
// shape change: on a clean tree no entry carries a `files` key at all, so a
// release that RENAMED that key would look exactly like "nothing is dead".
// The only reliable signal for that class of change is the version itself,
// and knip is pinned exact in package.json precisely so this stays meaningful.
//
// If this trips, do not just bump the constant. Re-read
// node_modules/knip/dist/reporters/json.d.ts, confirm unusedFiles() still
// reads the right field, and prove it with a throwaway unused file — an
// unverified bump silently re-opens the failure this guard exists to close.
const KNIP_VERIFIED_VERSION = "6.29.0";

// A candidate must live inside one of these. Everything else — routes (live
// URLs via flatRoutes without an importing caller), the server bootstrap and
// worker chain, extensions (reached from TOML, not imports), operator
// scripts, prisma, ops — is out of scope in version one no matter what the
// graphs say.
const ALLOWED_ZONES = ["app/components/", "app/lib/"];

// Defense in depth: even if ALLOWED_ZONES is widened later, these can never
// become candidates. Prefixes, matched against repo-relative paths.
const PROTECTED_PREFIXES = [
  ".github/",
  "prisma/",
  "ops/",
  "public/",
  "docs/",
  "scripts/",
  "tests/",
  "extensions/",
  "app/routes/",
  "app/root.tsx",
  "app/entry.server.tsx",
  "app/routes.ts",
  "app/db.server.ts",
  "app/shopify.server.ts",
  "app/.server/",
  "server.mjs",
];

// A file the graph only JUST stopped reaching is more likely mid-refactor
// than dead. Two weeks of stillness before it can be nominated.
const MIN_AGE_DAYS = 14;

function run(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function knipJson(extraArgs, outFile) {
  // --no-exit-code because findings are expected output, not an error.
  const stdout = run("npx", [
    "--no-install",
    "knip",
    "--reporter",
    "json",
    "--no-exit-code",
    ...extraArgs,
  ]);
  writeFileSync(join(REPORTS_DIR, outFile), stdout);
  const report = JSON.parse(stdout);

  // A zero-candidate scan is the EXPECTED result on a clean tree, so it cannot
  // also be allowed to mean "the reporter moved and we silently stopped
  // matching". Both readings print the same thing and exit green, which is how
  // this pipeline could sit dead for months looking healthy. Verified against
  // knip 6.29.0, whose reporter builds exactly one top-level key:
  //   const jsonReport = { issues: Object.values(json) };
  // and whose shipped types declare unused files nested per entry, not at the
  // top level:
  //   JSONReport      = { issues: Array<JSONReportEntry> }
  //   JSONReportEntry = { file: string, files?: Array<{ name: string }> }
  // So `issues` missing is a shape change, not an empty result. Fail loudly.
  if (!Array.isArray(report.issues)) {
    throw new Error(
      `knip JSON shape changed: expected a top-level "issues" array, got ` +
        `${JSON.stringify(Object.keys(report))}. Re-read ` +
        `node_modules/knip/dist/reporters/json.d.ts and update unusedFiles() ` +
        `before trusting this scan again.`,
    );
  }

  // The top-level check alone is not enough, and the gap is not hypothetical:
  // `issue.files ?? []` below swallows a RENAMED or restructured per-entry
  // field just as quietly as it handles the ordinary "this entry has no file
  // findings" case. An upgrade that keeps `issues` but moves the nested shape
  // would sail past the assertion above and report zero forever.
  //
  // What can and cannot be asserted here is decided by the clean-tree case:
  // when nothing is dead, NO entry carries a `files` key at all, so requiring
  // one would fail every healthy run. Two things are still checkable —
  // every entry names its file, and any `files` array that IS present holds
  // `{ name: string }` items.
  for (const entry of report.issues) {
    if (typeof entry?.file !== "string") {
      throw new Error(
        `knip JSON shape changed: an issues[] entry has no string "file" ` +
          `(got ${JSON.stringify(Object.keys(entry ?? {}))}). ` +
          `Re-verify unusedFiles() against the reporter before trusting this.`,
      );
    }
    if (entry.files !== undefined) {
      if (!Array.isArray(entry.files)) {
        throw new Error(
          `knip JSON shape changed: "files" on ${entry.file} is not an array.`,
        );
      }
      for (const f of entry.files) {
        if (typeof f?.name !== "string") {
          throw new Error(
            `knip JSON shape changed: a files[] item on ${entry.file} has no ` +
              `string "name" (got ${JSON.stringify(Object.keys(f ?? {}))}). ` +
              `unusedFiles() reads .name and would now collect undefined.`,
          );
        }
      }
    }
  }
  return report;
}

function unusedFiles(report) {
  const files = new Set();
  // Only "files" findings name whole dead files; an entry's other arrays
  // (exports, types, dependencies) describe live files with dead symbols in
  // them, and collecting those would nominate the file itself for deletion.
  for (const issue of report.issues) {
    for (const f of issue.files ?? []) files.add(f.name);
  }
  return files;
}

function lastCommitAgeDays(file) {
  const out = run("git", ["log", "-1", "--format=%ct", "--", file]).trim();
  if (!out) return null; // no history: brand new or untracked
  return Math.floor((Date.now() / 1000 - Number(out)) / 86400);
}

function isDirty(file) {
  return run("git", ["status", "--porcelain", "--", file]).trim() !== "";
}

function lineCount(file) {
  return readFileSync(file, "utf8").split("\n").length;
}

const installedKnip = JSON.parse(
  readFileSync("node_modules/knip/package.json", "utf8"),
).version;
if (installedKnip !== KNIP_VERIFIED_VERSION) {
  throw new Error(
    `knip ${installedKnip} is installed, but this parser was verified against ` +
      `${KNIP_VERIFIED_VERSION}. unusedFiles() reads issues[].files[].name, a ` +
      `shape the per-entry assertions cannot fully police (a clean tree has no ` +
      `"files" key anywhere, so a rename is indistinguishable from "nothing is ` +
      `dead"). Re-verify against node_modules/knip/dist/reporters/json.d.ts, ` +
      `prove it with a throwaway unused file, then update ` +
      `KNIP_VERIFIED_VERSION.`,
  );
}

mkdirSync(REPORTS_DIR, { recursive: true });

const all = knipJson([], "knip-all.json");
const production = knipJson(["--production", "--strict"], "knip-production.json");

const allUnused = unusedFiles(all);
const productionUnused = unusedFiles(production);
const intersection = [...allUnused].filter((f) => productionUnused.has(f)).sort();

const candidates = [];
const excluded = [];
for (const file of intersection) {
  const zone = ALLOWED_ZONES.some((z) => file.startsWith(z));
  const protectedHit = PROTECTED_PREFIXES.find((p) => file.startsWith(p));
  if (protectedHit) {
    excluded.push({ file, reason: `protected path (${protectedHit})` });
    continue;
  }
  if (!zone) {
    excluded.push({ file, reason: "outside allowed deletion zones" });
    continue;
  }
  if (isDirty(file)) {
    excluded.push({ file, reason: "uncommitted changes" });
    continue;
  }
  const ageDays = lastCommitAgeDays(file);
  if (ageDays === null || ageDays < MIN_AGE_DAYS) {
    excluded.push({
      file,
      reason: `changed too recently (${ageDays ?? "no history"} days < ${MIN_AGE_DAYS})`,
    });
    continue;
  }
  candidates.push({ file, lines: lineCount(file), lastCommitDays: ageDays });
}

const manifest = {
  generatedAt: new Date().toISOString(),
  rules: {
    allowedZones: ALLOWED_ZONES,
    minAgeDays: MIN_AGE_DAYS,
    // Enforced by the janitor contract, recorded here so the manifest is
    // self-describing: one chain per run, and hard size ceilings.
    maxChainsPerRun: 1,
    maxFilesPerRun: 3,
    maxDeletedLines: 500,
  },
  unusedFiles: {
    completeGraph: [...allUnused].sort(),
    productionGraph: [...productionUnused].sort(),
    intersection,
  },
  candidates,
  excluded,
};

writeFileSync(
  join(REPORTS_DIR, "dead-code-candidates.json"),
  JSON.stringify(manifest, null, 2) + "\n"
);

console.log(`Complete graph:   ${allUnused.size} unused file(s)`);
console.log(`Production graph: ${productionUnused.size} unused file(s)`);
console.log(`Intersection:     ${intersection.length}`);
console.log(`Candidates:       ${candidates.length}`);
for (const c of candidates) {
  console.log(`  - ${c.file} (${c.lines} lines, last commit ${c.lastCommitDays}d ago)`);
}
for (const e of excluded) {
  console.log(`  excluded: ${e.file} — ${e.reason}`);
}
