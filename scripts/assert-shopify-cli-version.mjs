#!/usr/bin/env node

// Guard for the deployment-tooling pin (to-do.md P2-11.1).
//
// The deploy workflow used to `npm install --global @shopify/cli@latest` and
// then call the global binary, so the CLI that validated the production config
// and cut the production app version was whatever had been published that
// morning: unreviewed, unpinned, and different from the one every developer and
// every PR check runs. @shopify/cli is a devDependency the lockfile already
// resolves exactly, and `npm ci` already installs it, so the global install was
// pure drift risk.
//
// This asserts that the version npm actually resolved is the exact version
// package.json pins. It runs after `npm ci`, which is the only moment where
// "what the manifest says" and "what is on disk" can still be told apart before
// something ships.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Compare a pin against an installed version. An exact pin is required: a range
 * ("^4.4.0") would let the lockfile drift on any refresh, which is the same
 * floating-version problem in a slower form.
 *
 * @param {string | undefined} pinned
 * @param {string | undefined} installed
 * @returns {string | null} an error message, or null when the pin holds
 */
export function shopifyCliPinError(pinned, installed) {
  if (!pinned) {
    return "@shopify/cli is not listed in devDependencies; the deploy workflow depends on it being there.";
  }
  if (!/^\d+\.\d+\.\d+$/.test(pinned)) {
    return `@shopify/cli must be pinned to an exact version, not "${pinned}". A range lets the CLI that cuts a production app version change without review.`;
  }
  if (!installed) {
    return "@shopify/cli is not installed. Run npm ci before this check.";
  }
  if (installed !== pinned) {
    return `@shopify/cli is pinned to ${pinned} but node_modules holds ${installed}.`;
  }
  return null;
}

function main() {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  );
  const pinned = manifest.devDependencies?.["@shopify/cli"];

  let installed;
  try {
    installed = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "node_modules", "@shopify", "cli", "package.json"),
        "utf8",
      ),
    ).version;
  } catch {
    installed = undefined;
  }

  const error = shopifyCliPinError(pinned, installed);
  if (error) {
    console.error(error);
    return 1;
  }

  console.log(`@shopify/cli ${installed} matches the pin.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
