#!/usr/bin/env node

// Assert that a gated test suite actually RAN (to-do.md P2-11.5).
//
// WHY THIS EXISTS: every Postgres suite in this repository is wrapped in
// `describe.runIf(process.env.SOMETHING === "1")`, and a suite whose flag never
// reaches it does not fail. It reports zero tests and vitest exits 0, so the
// workflow step goes green having proven nothing. That is the worst possible
// failure mode for a guard: a mis-wired env var in .github/workflows/deploy.yml
// (a renamed DATABASE_URL, a typo in a flag, a suite moved to another npm
// script) silently removes coverage, and the first sign of it is an incident.
//
// A floor on the test count catches it. The counts here are deliberately BELOW
// what the suites currently report, so adding a test never has to touch this
// file, but they are far above zero, so skipping does.
//
// Usage: assert-suite-ran.mjs <vitest-json-report> --min-tests N [--min-files N] [--label "..."]

import fs from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @param {unknown} report a parsed vitest --reporter=json report
 * @param {{ minTests: number, minFiles?: number, label?: string }} expected
 * @returns {string | null} an error message, or null when the suite ran
 */
export function suiteRunError(report, { minTests, minFiles = 1, label = "suite" }) {
  if (!report || typeof report !== "object") {
    return `${label}: no vitest JSON report was produced, so it cannot be shown to have run at all.`;
  }

  const files = Array.isArray(report.testResults) ? report.testResults.length : 0;
  const total = Number(report.numTotalTests ?? 0);
  const passed = Number(report.numPassedTests ?? 0);
  const skipped = Number(report.numPendingTests ?? 0) + Number(report.numTodoTests ?? 0);

  if (files < minFiles) {
    return `${label}: ${files} test file(s) ran, expected at least ${minFiles}. A file was renamed out of the npm script, or the run was filtered.`;
  }

  if (total < minTests || passed < minTests) {
    return (
      `${label}: ${passed} of ${total} test(s) passed, expected at least ${minTests}.\n` +
      "    Every Postgres suite is env-gated and SKIPS silently when its flag or DATABASE_URL is wrong,\n" +
      "    which is what this count exists to catch. Check the env block for this step in deploy.yml."
    );
  }

  if (skipped > 0) {
    return `${label}: ${skipped} test(s) were skipped. A gated suite that skips proves nothing; fix its env rather than lowering this floor.`;
  }

  return null;
}

function readReport(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function main(argv) {
  const args = argv.slice(2);
  const file = args.find((arg) => !arg.startsWith("--"));
  const valueOf = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };

  if (!file) {
    console.error(
      "Usage: assert-suite-ran.mjs <vitest-json-report> --min-tests N [--min-files N] [--label ...]",
    );
    return 1;
  }

  const label = valueOf("--label") ?? file;
  const error = suiteRunError(readReport(file), {
    minTests: Number(valueOf("--min-tests") ?? 1),
    minFiles: Number(valueOf("--min-files") ?? 1),
    label,
  });

  if (error) {
    console.error(error);
    return 1;
  }

  console.log(`${label}: ran.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv));
}
