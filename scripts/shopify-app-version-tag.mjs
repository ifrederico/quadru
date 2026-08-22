#!/usr/bin/env node

// Name the Shopify app version the deploy is about to cut (to-do.md P2-11.5).
//
// WHY WE NAME IT INSTEAD OF READING IT BACK. This step used to run
// `shopify app deploy --json` and parse the version tag out of the result. That
// flag DOES NOT EXIST: `@shopify/cli` 4.4.0, the version this repository pins,
// answers "Nonexistent flag: --json" and exits non-zero, which would have failed
// every deploy at the release step. `shopify app deploy` has no JSON output at
// all. What it does have is `--version <tag>`, which sets the tag rather than
// generating one, so the workflow can decide the name up front and record the
// same string it passed. Nothing has to be parsed and there is no CLI output
// shape to depend on.
//
// WHY THE TAG IS NOT JUST THE SHA. A version tag has to be unique for the app:
// re-running a deploy for the same commit (which operators do, and which the
// workflow's own re-run button offers) would collide. The run id makes the tag
// unique per attempt while the short SHA keeps it readable and greppable back to
// a commit.
//
// Usage: shopify-app-version-tag.mjs <sha> <run-id>

import { pathToFileURL } from "node:url";

/** Shopify rejects a tag with characters outside this set, so build one that
 *  cannot contain them rather than hoping the inputs are clean. */
const SAFE = /[^A-Za-z0-9._-]+/g;

/**
 * @param {{ sha?: string, runId?: string | number }} input
 * @returns {string} a version tag, never empty
 */
export function buildAppVersionTag({ sha, runId } = {}) {
  const shortSha = String(sha ?? "")
    .replace(SAFE, "")
    .slice(0, 12);
  const run = String(runId ?? "").replace(SAFE, "");

  // A tag is required to be non-empty and useful even when the workflow context
  // is missing (someone running this by hand). Falling back keeps the deploy
  // step working rather than failing on a naming detail.
  if (!shortSha && !run) return `quadru-${Date.now()}`;
  if (!run) return `quadru-${shortSha}`;
  if (!shortSha) return `quadru-run-${run}`;
  return `quadru-${shortSha}-${run}`;
}

function main(argv) {
  console.log(buildAppVersionTag({ sha: argv[2], runId: argv[3] }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv));
}
