#!/usr/bin/env node

// The release gate (to-do.md P2-11.5). Reads a /readyz body on stdin and fails
// unless the host reports the commit that was just deployed.
//
// This is the check the old health gate could not make. `curl --head
// http://127.0.0.1:$PORT/` reaches a loader that touches no database, no worker
// and no version, so a restart that silently no-op'd leaves the PREVIOUS
// process serving and the gate passes with a perfectly healthy 200. Comparing
// the reported SHA is the only way to tell "the new release is live" from
// "something is live".
//
// THREE OUTCOMES, NOT TWO. "The host is serving something else" and "the host
// cannot tell me what it is serving" are different facts, and only the first is
// unambiguously a deploy failure. The host reports a SHA only once
// QUADRU_RELEASE_SHA reaches the service environment, which the artifact flow
// does by writing release.env on every activation; the workflow therefore passes
// --require-sha and the middle outcome is fatal there. The tolerant outcome
// stays because this is also the tool an operator runs by hand against a host
// that has not adopted the flow, where "cannot say" is a fact about the host and
// not a reason to make the tool lie.
//
// Usage: curl ... /readyz | scripts/assert-release-sha.mjs <expected-sha> [--require-sha]

import { pathToFileURL } from "node:url";

/**
 * @typedef {{ outcome: "confirmed" | "unconfirmed" | "failed", message: string }} ReleaseVerdict
 */

/**
 * @param {string} body raw /readyz response body
 * @param {string} expectedSha the commit the workflow just deployed
 * @returns {ReleaseVerdict}
 */
export function releaseVerdict(body, expectedSha) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {
      outcome: "failed",
      message:
        "The /readyz body was not JSON. The host may be behind a proxy error page rather than the app.",
    };
  }

  if (parsed.status !== "ready") {
    const failed = Array.isArray(parsed.failed) ? parsed.failed.join(", ") : "";
    return {
      outcome: "failed",
      message: `The host reports ${parsed.status ?? "no status"}${failed ? ` (failed: ${failed})` : ""}.`,
    };
  }

  if (typeof parsed.sha !== "string" || parsed.sha.length === 0) {
    // Either the readiness token did not authenticate (the body is redacted to
    // the status alone), or QUADRU_RELEASE_SHA is not in the host's environment.
    // Neither is evidence that the deploy went wrong, and /readyz answering
    // "ready" at all already proves more than the old `curl --head /` gate did:
    // the database is reachable, the schema is at or past what the build
    // expects, and the worker loops are running in the process that answered.
    return {
      outcome: "unconfirmed",
      message:
        "The host is ready but did not report a release SHA, so this workflow cannot confirm WHICH release is serving. Either the readiness token did not authenticate or QUADRU_RELEASE_SHA is unset on the host; see docs/deployment.md.",
    };
  }

  if (parsed.sha !== expectedSha) {
    return {
      outcome: "failed",
      message: `The host is serving ${parsed.sha}, not the deployed ${expectedSha}. The restart did not pick up this release.`,
    };
  }

  return { outcome: "confirmed", message: `Host confirmed serving ${expectedSha}.` };
}

/**
 * The strict form: anything short of a confirmed match is an error. Kept as the
 * one-call answer for callers that have a host which DOES report its SHA.
 *
 * @param {string} body raw /readyz response body
 * @param {string} expectedSha the commit the workflow just deployed
 * @returns {string | null} an error message, or null when the release matches
 */
export function releaseMismatchError(body, expectedSha) {
  const verdict = releaseVerdict(body, expectedSha);
  return verdict.outcome === "confirmed" ? null : verdict.message;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv) {
  const args = argv.slice(2);
  const requireSha = args.includes("--require-sha");
  const expectedSha = args.find((arg) => !arg.startsWith("--"));
  if (!expectedSha) {
    console.error("Usage: assert-release-sha.mjs <expected-sha> [--require-sha]");
    return 1;
  }

  const verdict = releaseVerdict(await readStdin(), expectedSha);

  if (verdict.outcome === "failed") {
    console.error(verdict.message);
    return 1;
  }

  if (verdict.outcome === "unconfirmed") {
    if (requireSha) {
      console.error(verdict.message);
      return 1;
    }
    // ::warning:: so it is visible on the workflow run rather than buried in a
    // log nobody opens once the job is green.
    console.log(`::warning::${verdict.message}`);
    return 0;
  }

  console.log(verdict.message);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv));
}
