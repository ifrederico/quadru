import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// .github/workflows/deploy.yml is the least testable file in the repository and
// the one whose mistakes are most expensive: nothing it does is exercised until
// a commit is already on main and already on its way to production. Every
// decision that CAN live in a script does (assert-release-sha.mjs,
// assert-suite-ran.mjs, shopify-app-version-tag.mjs, and their suites), but the
// wiring itself only exists here, so these assert the wiring.
//
// They are deliberately about facts that were each a real, verified defect, not
// about formatting.

const WORKFLOW = fs.readFileSync(
  path.join(__dirname, "..", ".github", "workflows", "deploy.yml"),
  "utf8",
);

const PRUNE_WORKFLOW = fs.readFileSync(
  path.join(
    __dirname,
    "..",
    ".github",
    "workflows",
    "prune-release-artifacts.yml",
  ),
  "utf8",
);

const ROLLBACK = fs.readFileSync(
  path.join(__dirname, "..", "scripts", "rollback-production.sh"),
  "utf8",
);

/** The workflow with its `#` comment lines dropped. Several comments quote the
 *  very flags and errors these assertions look for, so matching raw text would
 *  fire on the explanation rather than the command. */
function commandsOnly(yaml: string): string {
  return yaml
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

describe("the Shopify release step (to-do.md P2-11.5)", () => {
  it("never passes --json to `shopify app deploy`", () => {
    // VERIFIED BY EXECUTION against the pinned CLI: `shopify app deploy --json`
    // prints "Nonexistent flag: --json" and exits non-zero. `shopify app deploy
    // --help` on @shopify/cli 4.4.0 lists --no-release, --allow-updates,
    // --allow-deletes, --no-build, --message, --version and
    // --source-control-url, and no --json. This step runs AFTER the host deploy
    // has already succeeded, so getting it wrong reds a deploy that worked.
    const commands = commandsOnly(WORKFLOW);
    const step = commands.slice(
      commands.indexOf("Release the matching Shopify app version"),
      commands.indexOf("Verify the host is serving this release"),
    );

    expect(step).toContain("shopify app deploy");
    expect(step).not.toContain("--json");
    // `--version <tag>` is the supported way to know which version was cut.
    expect(step).toContain("--version");
    expect(step).toContain("shopify-app-version-tag.mjs");
  });
});

describe("the release verification step (to-do.md P2-11.5)", () => {
  const step = WORKFLOW.slice(WORKFLOW.indexOf("Verify the host is serving this release"));

  it("FAILS when QUADRU_READINESS_TOKEN is not installed", () => {
    // INVERTED (to-do.md retired item: immutable artifact deployments). This
    // used to assert the opposite, and the
    // reason was real: nothing wrote release.env, so demanding the token would
    // have redded the first push to main and stayed red until an operator SSHed
    // into production. What removed the tolerance is that the artifact flow
    // writes release.env from the artifact's own RELEASE.json on every
    // activation, and the systemd unit reads it as a NON-optional
    // EnvironmentFile — so a host that cannot report its release is a host that
    // did not deploy what this run built, and that must be loud.
    expect(step).toMatch(/if \[ -z "\$READINESS_TOKEN" \][\s\S]{0,400}?exit 1/);
    expect(step).not.toContain("::warning::QUADRU_READINESS_TOKEN is not set");
  });

  it("demands the SHA back, now that the host can report one", () => {
    // INVERTED for the same reason. assert-release-sha.mjs treats a missing SHA
    // as unconfirmed-but-passing unless --require-sha is passed; the gate was
    // unsatisfiable while release.env did not exist. It exists now, and a
    // restart that silently no-op'd is exactly what this flag catches.
    expect(step).toContain("assert-release-sha.mjs");
    expect(step).toContain("--require-sha");
  });

  it("bounds the readiness probe with --max-time", () => {
    // Without it, a connection that opens and then stalls hangs the step until
    // the job's own timeout and never reaches the retry.
    expect(step).toMatch(/curl[\s\S]{0,120}--max-time/);
  });
});

describe("the artifact deploy wiring (to-do.md section 4)", () => {
  const commands = commandsOnly(WORKFLOW);

  it("builds the artifact from the branch head on a pull request", () => {
    // On a pull_request the default checkout is a MERGE commit that exists
    // nowhere after the run, and the tarball is named after `git rev-parse
    // HEAD`. The cutover bootstrap downloads the PR's artifact and asks the
    // host to activate that SHA, which has to be a commit the host can resolve.
    const job = commands.slice(commands.indexOf("  artifact:"), commands.indexOf("  deploy:"));

    expect(job).toContain("ref: ${{ github.event.pull_request.head.sha || github.sha }}");
    expect(job).toContain("./scripts/build-release-artifact.sh");
    expect(job).toContain("if-no-files-found: error");
  });

  it("NEVER puts the signing key in a job that runs on a pull request", () => {
    // The artifact job runs on every pull_request, and it used to run
    // `ssh-keygen -Y sign` with QUADRU_RELEASE_SIGNING_KEY in the step
    // environment, with no environment gate and no branch condition. Any
    // non-fork PR could have printed, uploaded or exfiltrated the one key that
    // makes the host trust bytes at all — and the whole point of splitting it
    // from the transport key is that stealing the transport key is not enough.
    const job = commands.slice(commands.indexOf("  artifact:"), commands.indexOf("  sign:"));

    expect(job).not.toContain("QUADRU_RELEASE_SIGNING_KEY");
    expect(job).not.toContain("ssh-keygen -Y sign");
    expect(job).not.toContain("secrets.DEPLOY_SSH_KEY");
    // It still builds and uploads on a PR: the cutover bootstrap downloads
    // that tarball, and a PR that cannot build one should red in review.
    expect(job).toContain("./scripts/build-release-artifact.sh");
    expect(job).toContain("actions/upload-artifact");
  });

  it("signs only on a push to main, behind the production environment", () => {
    const job = commands.slice(commands.indexOf("  sign:"), commands.indexOf("  deploy:"));

    expect(job).toContain(
      "if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
    expect(job).toMatch(/environment:\n\s+name: production/);
    expect(job).toContain("secrets.QUADRU_RELEASE_SIGNING_KEY");
    expect(job).toMatch(/ssh-keygen -Y sign/);
    expect(job).toContain("-n quadru-release");
    expect(job).not.toContain("secrets.DEPLOY_SSH_KEY");
    // Nothing else happens in the job that holds the key: no checkout of the
    // commit's own code, no npm install, so no third-party script is in the
    // process while it is unlocked.
    expect(job).not.toContain("actions/checkout");
    expect(job).not.toContain("npm ci");
  });

  it("makes the deploy job wait for the checks, the artifact AND the signature", () => {
    // `needs: check` alone would let the deploy start while the only bytes it
    // is allowed to ship are still being built; without `sign` it would race
    // the signature the host refuses to unpack without.
    expect(commands).toContain("needs: [check, artifact, sign]");
    expect(commands).toContain("name: quadru-release-sig-${{ github.sha }}");
  });

  it("streams the tarball into the receive verb and compares what came back", () => {
    const step = commands.slice(
      commands.indexOf("Transfer the artifact to the host"),
      commands.indexOf("Deliver the release signature"),
    );

    expect(step).toMatch(/"receive \$DEPLOY_SHA" < "\$tarball"/);
    expect(step).toContain('if [ "$returned" != "$expected  quadru-$DEPLOY_SHA.tar.gz" ]');
  });

  it("bounds the transfer retry and keeps the connection alive", () => {
    // A ~100MB stream over one SSH channel: without keepalives a quiet
    // middlebox drops it and the job hangs. Without a bound, a host that
    // rejects every attempt is retried forever.
    const step = commands.slice(
      commands.indexOf("Transfer the artifact to the host"),
      commands.indexOf("Deliver the release signature"),
    );

    expect(step).toContain("-o ServerAliveInterval=15");
    expect(step).toContain("-o ServerAliveCountMax=8");
    expect(step).toContain('[ "$attempt" -ge 3 ]');
    // A rejection is a decision, not a flake: only ssh's own transport failure
    // is retried.
    expect(step).toContain('[ "$status" -ne 255 ]');
  });

  it("signs before it activates, and activates only after the transfer", () => {
    // The host verifies the detached signature BEFORE it unpacks anything, so
    // an activate that overtakes the signature refuses and deletes the upload.
    const transfer = commands.indexOf("Transfer the artifact to the host");
    const sign = commands.indexOf('"sign $DEPLOY_SHA"');
    const activate = commands.indexOf('"deploy $DEPLOY_SHA"');

    expect(transfer).toBeGreaterThan(-1);
    expect(sign).toBeGreaterThan(transfer);
    expect(activate).toBeGreaterThan(sign);
  });

  it("checksums the downloaded artifact locally before sending it", () => {
    expect(commands).toContain("sha256sum -c");
    expect(commands).toContain("actions/download-artifact");
  });

  it("keeps the Shopify app version release AFTER the host is activated", () => {
    // Backend behaviour comes from the host SHA and scopes come from the app
    // version. Releasing the version first would grant scopes to code that is
    // not serving yet, and a failed activation would leave them granted.
    expect(commands.indexOf('"deploy $DEPLOY_SHA"')).toBeLessThan(
      commands.indexOf("Release the matching Shopify app version"),
    );
  });
});

describe("release artifact retention", () => {
  it("prunes after each Deploy run and keeps two releases", () => {
    expect(PRUNE_WORKFLOW).toContain("workflow_run:");
    expect(PRUNE_WORKFLOW).toContain('workflows: ["Deploy"]');
    expect(PRUNE_WORKFLOW).toContain("types: [completed]");
    expect(PRUNE_WORKFLOW).toContain('KEEP_RELEASES: "2"');
    expect(PRUNE_WORKFLOW).toContain(
      "node ./scripts/prune-github-release-artifacts.mjs",
    );
  });

  it("can delete artifacts but cannot change repository contents", () => {
    expect(PRUNE_WORKFLOW).toMatch(
      /permissions:\n\s+actions: write\n\s+contents: read/,
    );
    expect(PRUNE_WORKFLOW).not.toContain("pull_request_target");
  });
});

describe("the rollback readiness probe (to-do.md P2-11.2)", () => {
  it("bounds its curl with --max-time", () => {
    // Same failure, worse context: this one runs at 2am during an incident, and
    // its first attempt would hang forever rather than retry.
    expect(ROLLBACK).toMatch(/curl[\s\S]{0,160}--max-time/);
  });
});

describe("the Postgres steps prove they ran (to-do.md P2-11.5)", () => {
  it("follows every gated Postgres suite with a count assertion", () => {
    // Each suite is `describe.runIf(<env flag>)`. A mis-wired env var does not
    // fail them, it SKIPS them: zero tests, exit 0, green step, no coverage.
    for (const script of [
      "test:postgres:shared",
      "test:postgres:catalog-index",
      "test:postgres:migration",
    ]) {
      expect(WORKFLOW).toContain(`npm run ${script} --`);
      expect(WORKFLOW).toContain(`--label "${script}"`);
    }

    const assertions =
      commandsOnly(WORKFLOW).match(/node \.\/scripts\/assert-suite-ran\.mjs/g) ?? [];
    expect(assertions).toHaveLength(3);
  });

  it("keeps the non-UTC timezone suite's session override last in the URL", () => {
    // refresh-lease-timezone.postgres.test.ts APPENDS its own `options=` to
    // DATABASE_URL and asserts `SHOW timezone` is not UTC, so the pinned UTC
    // here must be the earlier occurrence. Verified by execution against
    // PostgreSQL through Prisma: with `options=-c TimeZone=UTC` followed by
    // `options=-c timezone=America/New_York`, `SHOW timezone` answers
    // America/New_York; reversed, it answers UTC.
    const url = /DATABASE_URL: (postgresql:\S+quadru_test\S*)/.exec(WORKFLOW)?.[1];

    expect(url).toBeDefined();
    expect(url).toContain("options=-c%20TimeZone%3DUTC");
    expect(url!.endsWith("options=-c%20TimeZone%3DUTC")).toBe(true);
  });
});
