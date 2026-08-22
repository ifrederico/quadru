import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The two guards the deploy workflow leans on (to-do.md P2-11.1 and P2-11.5).
// Both are one-line shell steps in deploy.yml, which is the least testable place
// in the repository, so the decision each one makes lives in a function here.
import {
  releaseMismatchError,
  releaseVerdict,
} from "../scripts/assert-release-sha.mjs";
import { buildAppVersionTag } from "../scripts/shopify-app-version-tag.mjs";
import { shopifyCliPinError } from "../scripts/assert-shopify-cli-version.mjs";
import { suiteRunError } from "../scripts/assert-suite-ran.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD_SHA = "fedcba9876543210fedcba9876543210fedcba98";

function script(name: string): string {
  return fs.readFileSync(path.join(__dirname, "..", "scripts", name), "utf8");
}

const DEPLOY = script("deploy-production.sh");
const SSH_COMMAND = script("ssh-deploy-command.sh");

/** The script with its `#` comment lines dropped. The headers of these scripts
 *  quote the very commands and flags these assertions look for (that is what
 *  makes them readable), so matching raw text would fire on the explanation
 *  rather than on the code. */
function commandsOnly(sh: string): string {
  return sh
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

describe("the deployment tooling pin (to-do.md P2-11.1)", () => {
  it("accepts an exact pin that matches what npm installed", () => {
    expect(shopifyCliPinError("4.4.0", "4.4.0")).toBeNull();
  });

  it("rejects a RANGE, which is the floating version in a slower form", () => {
    // "^4.4.0" resolves to whatever is newest at the next lockfile refresh, so
    // the CLI that cuts a production app version could still change without
    // anyone reviewing it.
    expect(shopifyCliPinError("^4.4.0", "4.4.0")).toContain("exact version");
    expect(shopifyCliPinError("latest", "4.9.1")).toContain("exact version");
  });

  it("rejects a lockfile that resolved something else", () => {
    expect(shopifyCliPinError("4.4.0", "4.9.1")).toContain(
      "pinned to 4.4.0 but node_modules holds 4.9.1",
    );
  });

  it("rejects a missing dependency or a missing install", () => {
    expect(shopifyCliPinError(undefined, "4.4.0")).toContain("devDependencies");
    expect(shopifyCliPinError("4.4.0", undefined)).toContain("not installed");
  });
});

describe("the release gate (to-do.md P2-11.5)", () => {
  function body(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({ status: "ready", sha: SHA, failed: [], ...overrides });
  }

  it("passes when the host reports the commit that was just deployed", () => {
    expect(releaseMismatchError(body(), SHA)).toBeNull();
  });

  it("fails when the host is still serving the previous release", () => {
    // The exact failure the old `curl --head /` gate could not see: the restart
    // silently no-op'd and the old process answers 200 all day long.
    expect(releaseMismatchError(body({ sha: OLD_SHA }), SHA)).toContain(
      "did not pick up this release",
    );
  });

  it("reports a redacted body as UNCONFIRMED, which is not the same as failed", () => {
    // The workflow passes --require-sha now, so there this outcome IS fatal.
    // The tolerant verdict stays because this is also the tool an operator runs
    // by hand against a host that has not adopted the artifact flow, where "the
    // host cannot say" is a fact about the host rather than a reason to make
    // the tool report something it does not know.
    const body = JSON.stringify({ status: "ready" });

    expect(releaseVerdict(body, SHA).outcome).toBe("unconfirmed");
    expect(releaseVerdict(body, SHA).message).toContain("did not report a release SHA");
    // The strict wrapper is still available for a host that DOES report one.
    expect(releaseMismatchError(body, SHA)).toContain("did not report a release SHA");
  });

  it("keeps every OTHER failure fatal, so the tolerance is only about the SHA", () => {
    // A host that answers /readyz at all has already proven more than the old
    // `curl --head /` gate ever did: database reachable, schema at or past what
    // the build expects, worker loops running in the process that answered.
    expect(
      releaseVerdict(
        JSON.stringify({ status: "not_ready", failed: ["worker"] }),
        SHA,
      ).outcome,
    ).toBe("failed");
    expect(
      releaseVerdict(JSON.stringify({ status: "ready", sha: OLD_SHA }), SHA).outcome,
    ).toBe("failed");
    expect(releaseVerdict("<html>502</html>", SHA).outcome).toBe("failed");
    expect(
      releaseVerdict(JSON.stringify({ status: "ready", sha: SHA }), SHA).outcome,
    ).toBe("confirmed");
  });

  it("fails when the host reports not_ready, naming the failed checks", () => {
    const message = releaseMismatchError(
      JSON.stringify({ status: "not_ready", failed: ["migration", "worker"] }),
      SHA,
    );

    expect(message).toContain("not_ready");
    expect(message).toContain("migration, worker");
  });

  it("fails on a non-JSON body rather than treating it as a pass", () => {
    expect(releaseMismatchError("<html>502 Bad Gateway</html>", SHA)).toContain(
      "not JSON",
    );
  });
});

describe("naming the Shopify app version (to-do.md P2-11.5)", () => {
  // The workflow used to read this tag back out of `shopify app deploy --json`.
  // That flag does not exist: the pinned CLI (4.4.0) answers "Nonexistent flag:
  // --json" and exits non-zero, so every deploy would have failed at the release
  // step. `--version <tag>` is real, so the tag is chosen here instead and there
  // is no CLI output shape left to depend on.
  it("names the version after the commit and the run", () => {
    expect(buildAppVersionTag({ sha: SHA, runId: "987654" })).toBe(
      "quadru-0123456789ab-987654",
    );
  });

  it("includes the run id so re-running a deploy cannot collide", () => {
    // Version tags are unique per app. Tagging by SHA alone means the re-run
    // button on a failed deploy fails again, for a naming reason.
    const first = buildAppVersionTag({ sha: SHA, runId: "1" });
    const second = buildAppVersionTag({ sha: SHA, runId: "2" });

    expect(first).not.toBe(second);
    expect(first).toContain("0123456789ab");
    expect(second).toContain("0123456789ab");
  });

  it("never produces an empty or unsafe tag", () => {
    // A tag is a required argument once --version is passed, so this has to
    // answer with something usable even when the workflow context is missing.
    expect(buildAppVersionTag({})).toMatch(/^quadru-\d+$/);
    expect(buildAppVersionTag({ sha: SHA })).toBe("quadru-0123456789ab");
    expect(buildAppVersionTag({ runId: "42" })).toBe("quadru-run-42");
    expect(buildAppVersionTag({ sha: "a b/c;d", runId: "x y" })).toMatch(
      /^quadru-[A-Za-z0-9._-]+$/,
    );
  });
});

describe("proving a gated suite actually ran (to-do.md P2-11.5)", () => {
  // Every Postgres suite is `describe.runIf(env flag)`. A mis-wired env var in
  // deploy.yml does not fail them, it SKIPS them: zero tests, exit 0, green
  // step, no coverage. This is the assertion that makes the mis-wiring loud.
  const ran = { testResults: [{}, {}], numTotalTests: 12, numPassedTests: 12 };

  it("passes a run that met its floor", () => {
    expect(suiteRunError(ran, { minTests: 10, minFiles: 2 })).toBeNull();
  });

  it("fails a suite that silently skipped everything", () => {
    expect(
      suiteRunError(
        { testResults: [{}, {}], numTotalTests: 0, numPassedTests: 0 },
        { minTests: 10, minFiles: 2, label: "test:postgres:shared" },
      ),
    ).toContain("expected at least 10");
  });

  it("fails when a test FILE went missing from the npm script", () => {
    expect(
      suiteRunError({ testResults: [{}], numTotalTests: 12, numPassedTests: 12 }, {
        minTests: 10,
        minFiles: 2,
      }),
    ).toContain("expected at least 2");
  });

  it("fails when tests were skipped rather than run", () => {
    expect(
      suiteRunError(
        { ...ran, numPendingTests: 3 },
        { minTests: 10, minFiles: 2 },
      ),
    ).toContain("skipped");
  });

  it("fails when no report was produced at all", () => {
    expect(suiteRunError(null, { minTests: 1 })).toContain("no vitest JSON report");
  });
});

// ---------------------------------------------------------------------------
// The deploy scripts themselves (to-do.md retired item: immutable artifact
// deployments). Text assertions, in the
// same spirit as the rollback probe assertion in tests/deploy-workflow.test.ts:
// these scripts only ever run as one user on one machine, so the things that
// would be catastrophic to get wrong are asserted here rather than discovered
// there.
// ---------------------------------------------------------------------------

describe("the artifact deploy script (to-do.md section 4)", () => {
  const commands = commandsOnly(DEPLOY);

  it("builds nothing on the host", () => {
    // The whole premise: the bytes that serve production are the bytes CI
    // tested. An `npm ci` or `npm run build` here would re-resolve and re-build
    // them on a 512MB box, which is what the artifact flow exists to stop.
    expect(commands).not.toMatch(/\bnpm ci\b/);
    expect(commands).not.toMatch(/npm run build/);
  });

  it("never moves the checkout", () => {
    // /opt/quadruapp is a read-only object store now. `git merge --ff-only` was
    // how the old script produced a half-deployed tree when a later step
    // failed; there is nothing left for it to fast-forward.
    expect(commands).not.toContain("--ff-only");
  });

  it("polls /readyz rather than /", () => {
    // `curl --head /` reaches a loader that touches no database, no worker and
    // no version: it answers 200 from a process that never restarted.
    expect(commands).toContain("/readyz");
    expect(commands).not.toContain("curl --head");
  });

  it("keeps all three root-owned byte-compares", () => {
    // This is what stops the unprivileged deploy user from privilege-escalating
    // through a commit: the reviewed copies must already be installed.
    expect(commands).toContain("cmp -s - /usr/local/bin/quadru-deploy-production");
    expect(commands).toContain("cmp -s - /usr/local/bin/quadru-ssh-deploy-command");
    expect(commands).toContain("cmp -s - /etc/systemd/system/quadruapp.service");
    // Three, and only three, compares against an INSTALLED absolute path. The
    // fourth `git show | cmp` in this script is the artifact's source
    // verification, whose right-hand side is inside the unpack directory.
    expect(commands.match(/git show "\$sha:[^"]+" \| cmp -s - \//g) ?? []).toHaveLength(3);
  });

  it("moves the artifact somewhere receive cannot reach before reading it", () => {
    // TOCTOU. activate reads the artifact six times (checksum, signature
    // verify, two listings, RELEASE.json, unpack) and `receive <sha>` renames
    // new bytes over that path atomically. Upload benign bytes, let the
    // signature verify against them, swap the malicious ones in before the
    // unpack: a stolen TRANSPORT key alone would be enough, which is exactly
    // what the separate signing key exists to prevent.
    const move = commands.indexOf('mv -f "$tarball" "$staged_tarball"');

    expect(move).toBeGreaterThan(-1);
    expect(commands).toContain('verified_dir="$releases_dir/.verified"');
    // 0700, and created before the move rather than assumed.
    expect(commands).toMatch(/mkdir -p "\$verified_dir"\n\s+chmod 0700 "\$verified_dir"/);
    // Cleaned up on EVERY exit path, not just the happy one.
    expect(commands).toContain(
      `trap "rm -f '$staged_tarball' '$staged_signature'" EXIT`,
    );

    // NOTHING in activate reads the incoming path after the move. Every reader
    // below is pointed at the private copy.
    const activate = commands.slice(
      commands.indexOf("do_activate() {"),
      commands.indexOf("report_recovery() {"),
    );
    const after = activate.slice(
      activate.indexOf('mv -f "$tarball" "$staged_tarball"') + 1,
    );
    for (const reader of ["sha256sum", "ssh-keygen -Y verify", "tar -xzf"]) {
      expect(after).toContain(reader);
    }
    expect(after).not.toMatch(/(sha256sum|ssh-keygen|tar)[^\n]*"\$tarball"/);
    expect(after).not.toContain("$incoming_dir");
    // ...and the only reads of "$tarball" at all are receive's own write and
    // activate's existence check, both before the move.
    expect(commands.slice(0, move).match(/"\$tarball"/g) ?? []).toHaveLength(3);
    expect(commands.match(/"\$tarball"/g) ?? []).toHaveLength(4);
  });

  it("takes a per-SHA lock in every verb that touches the artifact", () => {
    // Defence in depth behind the move above: the move makes the race
    // unwinnable, the lock stops it being run at all.
    expect(commands.match(/take_release_lock$/gm) ?? []).toHaveLength(3);
    expect(commands).toContain("flock -x 9");
    // A host without flock must still deploy — it falls back to the move alone.
    expect(commands).toContain("command -v flock >/dev/null 2>&1 || return 0");
  });

  it("verifies the signature BEFORE it unpacks anything", () => {
    // tar is a parser, and a parser is the wrong place to spend the first byte
    // of trust. Ordering, not presence, is the property being asserted.
    //
    // Anchored on the FIRST tar invocation of ANY kind, not on `tar -xzf`. The
    // listings (`tar -tzf`, `tar -tzvf`) and the RELEASE.json read (`tar -xzO`)
    // all hand the same archive to the same parser, so an ordering test that
    // only watched the extraction would have gone green with three unverified
    // parses in front of it.
    //
    // Read inside do_activate, because the parsing lives in functions defined
    // above it and text order stopped meaning call order.
    const activate = commands.slice(
      commands.indexOf("do_activate() {"),
      commands.indexOf("report_recovery() {"),
    );
    const verify = activate.indexOf("ssh-keygen -Y verify");
    const firstParse = activate.search(/(^|[^\w-])(tar |audit_archive_entries )/m);

    expect(verify).toBeGreaterThan(-1);
    expect(firstParse).toBeGreaterThan(-1);
    expect(verify).toBeLessThan(firstParse);
    expect(commands).toContain("tar -xzf");
    // ...and against the ROOT-OWNED anchor, which the deploy user cannot edit.
    expect(commands).toContain("/etc/quadru/release-signers");
    expect(commands).toContain('stat -c %u "$signers_file"');
  });

  it("dispatches exactly three verbs", () => {
    expect(commands).toMatch(
      /case "\$verb" in\n\s+receive\) do_receive ;;\n\s+sign\) do_sign ;;\n\s+activate\) do_activate ;;\n\s+\*\)/,
    );
  });

  it("refuses a stale deploy against what is SERVING, not against git HEAD", () => {
    // `git rev-parse HEAD` no longer moves, so the old stale check would have
    // become a no-op that silently allowed an out-of-order deploy to revert
    // production.
    expect(commands).toContain('readlink "$current_link"');
    expect(commands).toContain("Refusing stale deploy request");
    expect(commands).not.toContain("git rev-parse HEAD");
  });

  it("writes release.env from RELEASE.json, never from the argument", () => {
    // Otherwise release.env can claim a SHA that differs from the tree it names,
    // and /readyz reports a release that is not what is running.
    const block = commands.slice(
      commands.indexOf('cat > "$release_env_file"'),
      commands.indexOf("ENV\n  then"),
    );

    expect(block).toContain("QUADRU_RELEASE_SHA=$(read_release_field");
    expect(block).not.toContain("QUADRU_RELEASE_SHA=$sha");
    expect(block).not.toContain("QUADRU_RELEASE_SHA=$requested_sha");
  });

  it("writes release.env AFTER the swap, so a half-deploy cannot lie", () => {
    // release.env is what /readyz answers "which release am I" with. Written
    // BEFORE the swap, a failure in between left the OLD process confidently
    // reporting the NEW sha — and the deploy's own verify step would believe
    // it. Between the swap and the restart nothing has been signalled yet.
    const swap = commands.indexOf('mv -Tf "$current_link.next" "$current_link"');
    const writeEnv = commands.indexOf('cat > "$release_env_file"');
    const restart = commands.indexOf("systemctl restart quadruapp");

    expect(swap).toBeGreaterThan(-1);
    expect(writeEnv).toBeGreaterThan(swap);
    expect(restart).toBeGreaterThan(writeEnv);
  });

  it("prints the rollback command when the restart itself fails", () => {
    // Both of these were bare commands under `set -e`: the script died with no
    // message, without report_recovery, and with `current` pointing at a
    // release that may be dead — which contradicts the runbook's recovery
    // table, the thing an operator reads at 2am.
    const tail = commands.slice(commands.indexOf('mv -Tf "$current_link.next"'));

    expect(tail).toMatch(
      /if ! sudo \/usr\/bin\/systemctl restart quadruapp; then[\s\S]{0,200}?report_recovery "\$previous_sha"/,
    );
    expect(tail).toMatch(
      /if ! \/usr\/bin\/systemctl is-active --quiet quadruapp; then[\s\S]{0,200}?report_recovery "\$previous_sha"/,
    );
    // Nothing after the swap may be a bare systemctl call again.
    expect(tail).not.toMatch(/^\s+sudo \/usr\/bin\/systemctl restart quadruapp$/m);
    expect(tail).not.toMatch(/^\s+\/usr\/bin\/systemctl is-active --quiet quadruapp$/m);
    // ...and a failed release.env write is the same class of failure.
    expect(tail).toMatch(/ENV\n\s+then\n[\s\S]{0,200}?report_recovery "\$previous_sha"/);
  });

  it("never rm -rf's a path that is not a 40-hex release directory", () => {
    const prune = commands.slice(commands.indexOf("prune_releases() {"));

    // Three independent guards, all of which must survive: the name is 40
    // characters, it is lowercase hex, and the path is literally
    // $releases_dir/$base rather than something that merely ends in it.
    expect(prune).toContain('[ "${#base}" -ne 40 ]');
    expect(prune).toContain("*[!0-9a-f]*) continue ;;");
    expect(prune).toContain('[ "$dir" != "$releases_dir/$base" ]');
    expect(prune.match(/rm -rf -- "\$dir"/g) ?? []).toHaveLength(1);
  });

  it("never prunes the release that is current, nor the newest three", () => {
    // Rollback only works against a release still unpacked on disk. Pruning the
    // running release, or every rollback target during a busy week, turns the
    // next incident into a rebuild.
    const prune = commands.slice(commands.indexOf("prune_releases() {"));

    expect(prune).toContain("head -n 3");
    expect(prune).toContain('"$newest" "$keep_dir"');
    expect(prune).toContain('grep -qxF "$dir"');
    // ...and the newest three must be RELEASES. .incoming is a directory under
    // $releases_dir whose mtime every receive bumps, so it was always one of
    // them and the real rollback floor was current plus one. .verified and
    // .locks are the same shape.
    expect(prune).toMatch(/-type d ! -name '\.\*'[\s\S]{0,40}-printf/);
    // The release that was just activated is what gets passed in.
    expect(commands).toContain('prune_releases "$release_dir"');
  });

  it("does not roll back by itself when readiness fails", () => {
    // An automatic rollback can flap (restart, fail, roll back, get redeployed
    // by a re-run) and it can cross a migration the older release was never
    // promised to survive. It prints the one command instead.
    expect(commands).toContain("quadru-rollback-production $previous_sha");
    expect(commands).not.toContain("exec /usr/local/bin/quadru-rollback-production");
  });
});

// ---------------------------------------------------------------------------
// The two checks that stand between an injected file and `prisma migrate
// deploy` running it as the database owner. Text assertions cannot see the
// difference between `find -type f` and `find \( -type f -o -type l \)`
// MATTERING, so these drive the real functions against real archives and a real
// git tree. deploy-production.sh defines them and dispatches no verb when
// QUADRU_DEPLOY_LIB=1, which is what makes it sourceable here.
// ---------------------------------------------------------------------------

const DEPLOY_PATH = path.join(__dirname, "..", "scripts", "deploy-production.sh");

/** Source the deploy script as a library and run one snippet against it. */
function inDeployLib(
  sha: string,
  snippet: string,
  env: Record<string, string> = {},
): { status: number; stderr: string; stdout: string } {
  const result = spawnSync(
    "bash",
    ["-c", `QUADRU_DEPLOY_LIB=1 . "$1" activate "$2"\n${snippet}`, "bash", DEPLOY_PATH, sha],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );

  return {
    status: result.status ?? -1,
    stderr: result.stderr ?? "",
    stdout: result.stdout ?? "",
  };
}

function tarUp(root: string, out: string): void {
  const result = spawnSync("tar", ["-czf", out, "-C", root, "quadru"], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
}

describe("reading the host .env (to-do.md section 4)", () => {
  let work: string;
  let envFile: string;

  const SHA = "0123456789abcdef0123456789abcdef01234567";

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "quadru-env-"));
    envFile = path.join(work, ".env");
    fs.writeFileSync(
      envFile,
      [
        "PORT=4321",
        "DATABASE_URL=postgresql://example/quadru",
        "SQUARE_ACCESS_TOKEN=super-secret",
        "QUADRU_RELEASE_RETENTION_DAYS=3",
        "",
      ].join("\n"),
    );
  });

  afterAll(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  function read(name: string) {
    return inDeployLib(SHA, `printf '[%s]' "$(read_env_value ${name})"`, {
      QUADRU_ENV_FILE: envFile,
    });
  }

  it("returns the named value", () => {
    expect(read("PORT").stdout).toBe("[4321]");
    expect(read("DATABASE_URL").stdout).toBe("[postgresql://example/quadru]");
  });

  it("returns empty for a name the file does not set, rather than failing", () => {
    // `set -u` is on in this script, so an unset variable read the naive way
    // would kill the deploy.
    const run = read("NOT_IN_THE_FILE");

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("[]");
  });

  it("lets the .env's retention window win over the built-in default", () => {
    // This was dead configuration: retention_days was read as an ENVIRONMENT
    // variable at the top of the script, and the forced command runs with a
    // bare environment, so the value the runbook writes into .env — and that
    // docs/deployment.md documents — never reached the prune.
    const withEnv = inDeployLib(
      SHA,
      `resolve_retention_days; printf '%s' "$retention_days"`,
      { QUADRU_ENV_FILE: envFile },
    );

    expect(withEnv.stdout).toBe("3");
  });

  it("keeps the 14-day default when the .env says nothing", () => {
    const bare = path.join(work, "bare.env");
    fs.writeFileSync(bare, "PORT=3000\n");

    const run = inDeployLib(
      SHA,
      `resolve_retention_days; printf '%s' "$retention_days"`,
      { QUADRU_ENV_FILE: bare },
    );

    expect(run.stdout).toBe("14");
  });

  it("ignores a retention window that is not a number of days", () => {
    // It is interpolated into `find -mtime +N`. Garbage there does not fail
    // loudly, it fails as a find error inside a `|| true`.
    const junk = path.join(work, "junk.env");
    fs.writeFileSync(junk, "QUADRU_RELEASE_RETENTION_DAYS=fourteen\n");

    const run = inDeployLib(
      SHA,
      `resolve_retention_days; printf '%s' "$retention_days"`,
      { QUADRU_ENV_FILE: junk },
    );

    expect(run.stdout).toBe("14");
  });

  it("leaves every OTHER value out of this process", () => {
    // `set -a; . "$env_file"` exported the whole file — the database URL, the
    // Square and Shopify credentials, the session encryption key — into the
    // environment of ssh-keygen, tar, curl and npx for the rest of the run.
    const run = inDeployLib(
      SHA,
      `read_env_value PORT >/dev/null; printf '[%s]' "\${SQUARE_ACCESS_TOKEN-unset}"`,
      { QUADRU_ENV_FILE: envFile },
    );

    expect(run.stdout).toBe("[unset]");
  });
});

describe("the archive entry audit (to-do.md section 4)", () => {
  let work: string;

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "quadru-audit-"));
  });

  afterAll(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  /** A minimal well-formed archive, plus whatever the caller adds to it. */
  function archive(name: string, decorate: (root: string) => void): string {
    const root = path.join(work, name);
    fs.mkdirSync(path.join(root, "quadru", "prisma", "migrations", "1_init"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(root, "quadru", "public"), { recursive: true });
    fs.mkdirSync(path.join(root, "quadru", "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "quadru", "prisma", "migrations", "1_init", "migration.sql"),
      "SELECT 1;\n",
    );
    fs.writeFileSync(path.join(root, "quadru", "public", "favicon.ico"), "icon\n");
    fs.writeFileSync(path.join(root, "quadru", "RELEASE.json"), "{}\n");
    decorate(root);

    const out = path.join(work, `${name}.tar.gz`);
    tarUp(root, out);
    return out;
  }

  const SHA = "0123456789abcdef0123456789abcdef01234567";

  it("accepts an archive whose only symlinks are outside the verified trees", () => {
    // `npm ci` builds node_modules/.bin as symlinks and `npx --no-install
    // prisma` resolves through them, so a blanket symlink refusal would refuse
    // every real release.
    const tarball = archive("clean", (root) => {
      fs.symlinkSync(
        "../prisma/schema.prisma",
        path.join(root, "quadru", "node_modules", ".bin", "prisma"),
      );
    });

    const run = inDeployLib(SHA, `audit_archive_entries "${tarball}"`);

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("REFUSES a symlinked migration under prisma/", () => {
    // The reproduced attack: prisma follows the link and executes whatever it
    // points at as the database owner, and a `-type f` set comparison never
    // sees the member at all.
    const tarball = archive("evil-link", (root) => {
      fs.mkdirSync(path.join(root, "quadru", "prisma", "migrations", "99999999999999_evil"), {
        recursive: true,
      });
      fs.symlinkSync(
        "../../../build/evil.sql",
        path.join(
          root,
          "quadru",
          "prisma",
          "migrations",
          "99999999999999_evil",
          "migration.sql",
        ),
      );
    });

    const run = inDeployLib(SHA, `audit_archive_entries "${tarball}"`);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("symlink under a byte-verified tree");
  });

  it("REFUSES a symlink under public/ too", () => {
    const tarball = archive("evil-public", (root) => {
      fs.symlinkSync("../RELEASE.json", path.join(root, "quadru", "public", "leak.json"));
    });

    const run = inDeployLib(SHA, `audit_archive_entries "${tarball}"`);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("symlink under a byte-verified tree");
  });

  it("still refuses a symlink that escapes the archive root", () => {
    const tarball = archive("escape", (root) => {
      fs.symlinkSync("../../../../etc/passwd", path.join(root, "quadru", "outbound"));
    });

    const run = inDeployLib(SHA, `audit_archive_entries "${tarball}"`);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("escaping the archive root");
  });
});

describe("the source byte-verification (to-do.md section 4)", () => {
  let work: string;
  let repo: string;
  let sha: string;

  const TRACKED = [
    "server.mjs",
    "package.json",
    "package-lock.json",
    "scripts/resolve-direct-database-url.sh",
    "prisma/schema.prisma",
    "prisma/migrations/1_init/migration.sql",
    "public/favicon.ico",
  ];

  function git(...args: string[]): string {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "quadru-verify-"));
    repo = path.join(work, "repo");
    fs.mkdirSync(repo);

    for (const file of TRACKED) {
      fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), `contents of ${file}\n`);
    }

    spawnSync("git", ["-C", repo, "init", "-q"], { encoding: "utf8" });
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "-A");
    git("commit", "-qm", "fixture");
    sha = git("rev-parse", "HEAD");
  });

  afterAll(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  /** An unpacked release tree that matches the commit, plus the caller's edit. */
  function tree(name: string, decorate: (dir: string) => void = () => {}): string {
    const dir = path.join(work, name);
    for (const file of TRACKED) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.copyFileSync(path.join(repo, file), path.join(dir, file));
    }
    fs.writeFileSync(path.join(dir, "RELEASE.json"), `{ "sha": "${sha}" }\n`);
    decorate(dir);
    return dir;
  }

  function verify(dir: string) {
    return inDeployLib(sha, `verify_release_tree "${dir}"`, { QUADRU_APP_DIR: repo });
  }

  it("accepts a tree that matches the commit", () => {
    const run = verify(tree("good"));

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("REFUSES an extra regular file under prisma/", () => {
    // The set comparison had NO test at all, and it is the only thing stopping
    // an injected migration from running as the database owner.
    const run = verify(
      tree("extra-file", (dir) => {
        fs.mkdirSync(path.join(dir, "prisma/migrations/99999999999999_evil"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(dir, "prisma/migrations/99999999999999_evil/migration.sql"),
          "CREATE ROLE attacker SUPERUSER;\n",
        );
      }),
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("carries files under prisma/ or public/");
  });

  it("REFUSES an extra SYMLINKED file under prisma/", () => {
    // `find -type f` did not see this one: the set matched and the artifact was
    // accepted. Reproduced by the reviewer against the unfixed script.
    const run = verify(
      tree("extra-link", (dir) => {
        fs.mkdirSync(path.join(dir, "prisma/migrations/99999999999999_evil"), {
          recursive: true,
        });
        fs.writeFileSync(path.join(dir, "evil.sql"), "CREATE ROLE attacker SUPERUSER;\n");
        fs.symlinkSync(
          "../../../evil.sql",
          path.join(dir, "prisma/migrations/99999999999999_evil/migration.sql"),
        );
      }),
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("carries files under prisma/ or public/");
  });

  it("REFUSES a tracked file whose bytes differ from the commit", () => {
    const run = verify(
      tree("tampered", (dir) => {
        fs.writeFileSync(path.join(dir, "prisma/schema.prisma"), "tampered\n");
      }),
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("does not match the commit at prisma/schema.prisma");
  });

  it("REFUSES a tree whose RELEASE.json names a different commit", () => {
    // On the FRESH unpack path this was never checked: only the reuse path read
    // RELEASE.json, so a mismatched artifact was caught after the restart by
    // /readyz, with `current` already swapped.
    const run = verify(
      tree("wrong-sha", (dir) => {
        fs.writeFileSync(
          path.join(dir, "RELEASE.json"),
          '{ "sha": "fedcba9876543210fedcba9876543210fedcba98" }\n',
        );
      }),
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("declares its SHA as");
  });
});

describe("the forced command (to-do.md section 4)", () => {
  const commands = commandsOnly(SSH_COMMAND);

  it("accepts exactly three verbs and rejects everything else", () => {
    expect(commands).toContain("receive|sign)");
    expect(commands).toContain("deploy)");
    expect(commands).toMatch(/\*\)\n[\s\S]{0,200}exit 1/);
    // Two exec targets: receive/sign pass their verb through, deploy becomes
    // activate. Nothing else can reach the implementation.
    expect(
      commands.match(/exec \/usr\/local\/bin\/quadru-deploy-production/g) ?? [],
    ).toHaveLength(2);
  });

  it("re-validates the SHA rather than trusting the implementation to", () => {
    // Two walls: this one faces the network, the one in deploy-production.sh
    // faces this script. Neither may assume the other ran.
    expect(commands).toContain("*[!0-9a-f]*)");
    expect(commands).toContain('[ "${#sha}" -ne 40 ]');
  });

  it("keeps globbing off, so a pattern in SSH_ORIGINAL_COMMAND stays a string", () => {
    expect(commands).toContain("set -f");
  });
});
