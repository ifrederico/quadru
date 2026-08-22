#!/usr/bin/env bash

# ---------------------------------------------------------------------------
# Production deploy, artifact edition (to-do.md retired item: immutable
# artifact deployments).
#
# WHAT CHANGED. This script used to fast-forward the /opt/quadruapp checkout,
# install dependencies, migrate the schema, build the app, and restart. Every
# one of those steps could fail halfway and leave the checkout as neither the old
# release nor the new one, and the bytes that ended up serving traffic were
# never the bytes CI tested — only the same inputs re-resolved on a smaller,
# slower machine. Now CI builds one tarball, this script verifies it and unpacks
# it beside the running release, and the swap is a symlink rename. Nothing is
# built here. /opt/quadruapp stays a git checkout, but only as a read-only
# object store: `git show` is how this script knows what the reviewed bytes are.
# Never `git clean` it, and `readlink /opt/quadruapp/current` — not `git rev-parse
# HEAD` — is the authoritative answer to "what is deployed".
#
# VERBS. Called by /usr/local/bin/quadru-ssh-deploy-command, which is the forced
# command on the deploy key:
#   receive <sha>    read a tarball from stdin into releases/.incoming. No
#                    unpack, no execution, nothing privileged, nothing that
#                    touches what is serving. Prints the sha256 it stored.
#   sign <sha>       read the detached signature for that tarball from stdin.
#   activate <sha>   verify, unpack, migrate, swap, restart, prove, prune.
#
# THREAT ACCOUNTING, HONESTLY. The deploy key can now put bytes on the host,
# which it could not before. Three things stand between those bytes and
# execution:
#
#   1. A DETACHED SIGNATURE from a SEPARATE Ed25519 key
#      (QUADRU_RELEASE_SIGNING_KEY), verified before any unpack against the
#      root-owned allowed_signers file at /etc/quadru/release-signers. The
#      unprivileged deploy user cannot edit that file, so a stolen TRANSPORT key
#      alone — a leaked CI log, a hijacked agent, a laptop with the deploy key
#      on it — cannot get code onto this box.
#   2. ANCESTRY: the SHA must be a commit contained in origin/main.
#   3. SOURCE BYTE-VERIFICATION at activate time: every git-tracked file the
#      artifact carries is compared against `git show <sha>:<path>`, and the set
#      of files under prisma/ and public/ must EQUAL what the commit has — where
#      "files" counts SYMLINKS as well, and the entry audit refuses a symlink
#      anywhere under those two trees outright. The set check is not decoration:
#      without it an injected prisma/migrations/99999_evil/migration.sql runs
#      arbitrary DDL as the database owner during step 12, and a `-type f` set
#      check cannot see one that is a link.
#
# What this does NOT defend against: a full compromise of the GitHub Actions
# secrets, because both the transport key and the signing key live there. Such
# an attacker can put arbitrary bytes into build/ and node_modules/ — the two
# large trees git cannot vouch for — and they will run as `quadru` on the next
# activate. That residual risk is ACCEPTED and stated rather than papered over.
# Recovery: rotate authorized_keys and /etc/quadru/release-signers, then
# `quadru-rollback-production <known-good-sha>`.
#
# None of those three would hold if the bytes could change between the checks.
# `receive <sha>` renames over releases/.incoming/<sha>.tar.gz atomically, and
# activate reads the artifact six times, so activate MOVES it into
# releases/.verified/ — a 0700 directory no verb writes — before the first read,
# and every read is against that private path. Without it a stolen TRANSPORT key
# alone defeats the whole chain: upload benign bytes, let them verify, swap.
#
# The workflow's checksum comparison after `receive` proves the TRANSFER, not
# provenance: the same credential that uploaded the bytes reports the hash.
#
# Usage: deploy-production.sh <receive|sign|activate> <40-character commit SHA>
# ---------------------------------------------------------------------------

set -euo pipefail
set -f

export CI=true

app_dir="${QUADRU_APP_DIR:-/opt/quadruapp}"
env_file="${QUADRU_ENV_FILE:-/opt/quadruapp/.env}"
releases_dir="${QUADRU_RELEASES_DIR:-/opt/quadruapp/releases}"
current_link="${QUADRU_CURRENT_LINK:-/opt/quadruapp/current}"
release_env_file="${QUADRU_RELEASE_ENV_FILE:-/opt/quadruapp/release.env}"
signers_file="${QUADRU_RELEASE_SIGNERS:-/etc/quadru/release-signers}"
incoming_dir="$releases_dir/.incoming"
# Private to activate. `receive` and `sign` write ONLY into .incoming, so an
# artifact moved in here can no longer be replaced under the verification that
# is about to read it six times. See step 7a.
verified_dir="$releases_dir/.verified"
locks_dir="$releases_dir/.locks"

# Explicit, not derived. 512 MiB is roughly 5x the current artifact, which
# leaves room for node_modules to grow without leaving room for a disk-fill.
max_artifact_bytes=$((512 * 1024 * 1024))
# A detached ssh signature is a few hundred bytes. 16 KiB is generous.
max_signature_bytes=$((16 * 1024))
signature_namespace="quadru-release"
signature_identity="deploy@quadruapp"
# Only the default and an explicit environment override. The host configures
# this in /opt/quadruapp/.env, which is not an environment variable here — the
# forced command runs with a bare environment — so activate re-reads it from the
# file before it prunes. See step 19a. Read only here, this was documented
# configuration that did nothing.
retention_days="${QUADRU_RELEASE_RETENTION_DAYS:-14}"

verb="${1:-}"
requested_sha="${2:-}"

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <receive|sign|activate> <40-character commit SHA>" >&2
  exit 1
fi

case "$requested_sha" in
  *[!0-9a-f]*)
    echo "Deployment target must be a lowercase hexadecimal commit SHA." >&2
    exit 1
    ;;
esac

if [ "${#requested_sha}" -ne 40 ]; then
  echo "Deployment target must be a full 40-character commit SHA." >&2
  exit 1
fi

# Sourceable for tests, and ONLY for tests. tests/release-scripts.test.ts sets
# this to exercise audit_archive_entries and verify_release_tree against real
# archives and a real git tree, which is the only honest way to test a shell
# audit. It is inert on the host: with it set the script defines its functions
# and runs NO verb, so it cannot make a real deploy skip anything. The forced
# command cannot set it either — it passes exactly receive|sign|deploy plus a
# SHA, and nothing in this path reads a client-supplied environment.
deploy_lib="${QUADRU_DEPLOY_LIB:-}"

if [ "$deploy_lib" != "1" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    exec /usr/sbin/runuser -u quadru -- "$0" "$@"
  fi

  if [ "$(id -un)" != "quadru" ]; then
    echo "Run this script as root or as the quadru deployment user." >&2
    exit 1
  fi
fi

sha="$requested_sha"
tarball="$incoming_dir/$sha.tar.gz"
partial="$tarball.part"
checksum_file="$tarball.sha256"
signature_file="$tarball.sig"

# The paths activate reads. Named after the pid so two activations of the same
# SHA cannot share one, even if the lock below is unavailable.
staged_tarball="$verified_dir/$sha.$$.tar.gz"
staged_signature="$staged_tarball.sig"
lock_file="$locks_dir/$sha.lock"

# One verb per SHA at a time. This is DEFENCE IN DEPTH behind the staging move
# in step 7a, not a replacement for it: the move is what makes the race
# unwinnable, the lock is what stops it being run at all. flock is not on every
# host, and a host without it must still deploy, so its absence degrades to the
# staging move alone rather than to a failure. Fd 9 is used nowhere else; the
# kernel drops the lock when the script exits, however it exits.
take_release_lock() {
  mkdir -p "$locks_dir"
  chmod 0700 "$locks_dir"
  command -v flock >/dev/null 2>&1 || return 0
  exec 9>>"$lock_file"
  flock -x 9
}

# Available bytes on the filesystem holding "$1". df reports KiB with -Pk, and
# -P is what keeps a long device name from wrapping onto its own line.
available_bytes() {
  local kib
  kib="$(df -Pk "$1" | awk 'NR == 2 { print $4 }')"
  echo $((kib * 1024))
}

# One value out of the .env, read in a SUBSHELL so nothing else in that file
# enters this process. /opt/quadruapp/.env holds the database URL, the Square
# and Shopify credentials, the session encryption key and the readiness token;
# `set -a; . "$env_file"` exported all of them into every child this script
# spawns, including ssh-keygen, tar and npx. Prints empty for an unset name.
read_env_value() {
  local name="$1"
  (
    set +u
    # shellcheck disable=SC1090
    . "$env_file"
    eval "printf '%s' \"\${$name-}\""
  )
}

read_release_field() {
  sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$1"
}

# True when a relative archive path, walked component by component, never rises
# above the single top-level directory. Counting is enough: the archive's root
# entry (`quadru`) is depth 1, so anything that would step to depth 0 has left
# the tree, and `..` is the only component that can. Used to judge symlink
# targets, which are the one member type that can make an unpack write outside
# the directory tar was pointed at.
#
# `set -f` at the top of this script is load-bearing here: the loop splits on
# IFS=/ and a component like `*` must stay a literal.
path_stays_inside_root() {
  local component depth=0
  local IFS=/

  for component in $1; do
    case "$component" in
      ""|.) ;;
      ..)
        depth=$((depth - 1))
        if [ "$depth" -lt 1 ]; then
          return 1
        fi
        ;;
      *) depth=$((depth + 1)) ;;
    esac
  done

  if [ "$depth" -lt 1 ]; then
    return 1
  fi
  return 0
}

# Entry audit, run BEFORE anything is written to disk. Two listings read in
# lockstep: names from the quiet one (no column parsing to get wrong) and modes
# and link targets from the verbose one. tar walks the archive in order both
# times, so line N of each describes the same member.
#
# Refusals go to stderr and return 1. On success the only thing on stdout is the
# summed member size, which is what the free-space check before the unpack is
# sized with.
audit_archive_entries() {
  local archive="$1"
  local names_file types_file vline entry mode target status=0

  names_file="$(mktemp)"
  types_file="$(mktemp)"
  # shellcheck disable=SC2064
  trap "rm -f '$names_file' '$types_file'" RETURN

  tar -tzf "$archive" > "$names_file"
  tar -tzvf "$archive" > "$types_file"

  if [ ! -s "$names_file" ]; then
    echo "Release artifact for $sha is empty." >&2
    return 1
  fi

  exec 3< "$names_file"
  while IFS= read -r vline; do
    if ! IFS= read -r entry <&3; then
      echo "Release artifact listings disagree; refusing to unpack $sha." >&2
      status=1
      break
    fi

    case "$entry" in
      /*)
        echo "Release artifact contains an absolute path: $entry" >&2
        status=1
        break
        ;;
      ..|../*|*/../*|*/..)
        echo "Release artifact contains a traversing path: $entry" >&2
        status=1
        break
        ;;
      quadru|quadru/*) ;;
      *)
        echo "Release artifact has an entry outside the single quadru/ root: $entry" >&2
        status=1
        break
        ;;
    esac

    # The link target is read as everything after the last " -> ", so a NAME
    # containing that sequence could hide a target. There is no legitimate one.
    case "$entry" in
      *" -> "*)
        echo "Release artifact contains an entry whose name looks like a link: $entry" >&2
        status=1
        break
        ;;
    esac

    mode="${vline%% *}"

    case "$mode" in
      *s*|*S*|*t*)
        echo "Release artifact contains a setuid/setgid/sticky member: $vline" >&2
        status=1
        break
        ;;
    esac

    case "$mode" in
      -*|d*) ;;
      l*)
        # Symlinks are NOT refusable in general: `npm ci` builds
        # node_modules/.bin as symlinks, and `npx --no-install prisma` in step
        # 12 resolves through them.
        #
        # They ARE refusable under prisma/ and public/. Those two trees are
        # byte-verified against the commit and hold no legitimate symlink, and a
        # link is invisible to a `-type f` enumeration: an injected
        # prisma/migrations/99999_evil/migration.sql pointing at ../../build/
        # satisfied set-equality while prisma followed it and ran it as the
        # database owner. The enumeration counts links now too, so neither half
        # of this stands alone.
        case "$entry" in
          quadru/prisma/*|quadru/public/*)
            echo "Release artifact contains a symlink under a byte-verified tree: $vline" >&2
            status=1
            break
            ;;
        esac

        # Elsewhere, what must be refused is a symlink pointing OUT of the tree,
        # because a later member extracted through it writes wherever it points.
        # Absolute targets are out by definition; relative ones are walked
        # component by component.
        target="${vline##* -> }"
        case "$target" in
          /*)
            echo "Release artifact contains a symlink to an absolute path: $vline" >&2
            status=1
            break
            ;;
        esac
        if ! path_stays_inside_root "${entry%/*}/$target"; then
          echo "Release artifact contains a symlink escaping the archive root: $vline" >&2
          status=1
          break
        fi
        ;;
      *)
        # Hard links, devices, fifos, sockets. None of these belong in a
        # release, and each is a way to touch something outside it.
        echo "Release artifact contains a non-regular member: $vline" >&2
        status=1
        break
        ;;
    esac
  done < "$types_file"
  exec 3<&-

  [ "$status" -eq 0 ] || return 1

  awk '{ total += $3 } END { print total + 0 }' "$types_file"
}

# Everything git can vouch for about an unpacked release tree: every tracked
# file byte-identical to the commit, the file SET under prisma/ and public/
# equal to the commit's, and RELEASE.json naming this SHA.
#
# Run against the freshly unpacked tree AND against an already-unpacked one that
# a re-run reuses — that tree's own RELEASE.json is not evidence about itself.
verify_release_tree() {
  local dir="$1"
  local tracked_paths verify_path artifact_set_file commit_set_file declared_sha
  local status=0

  tracked_paths="$(git -C "$app_dir" ls-tree -r --name-only "$sha" -- prisma public)"

  for verify_path in server.mjs package.json package-lock.json \
      scripts/resolve-direct-database-url.sh $tracked_paths; do
    if ! git -C "$app_dir" show "$sha:$verify_path" | cmp -s - "$dir/$verify_path"; then
      echo "Release artifact for $sha does not match the commit at $verify_path." >&2
      return 1
    fi
  done

  # ...and AS A SET, so an EXTRA member cannot ride along. Without this an
  # injected prisma/migrations/99999_evil/migration.sql passes every check above
  # and then runs as the database owner at the migrate step.
  #
  # `-type f` alone was the bug: a symlink is not a regular file, so a link
  # named migration.sql was invisible here and the sets matched.
  artifact_set_file="$(mktemp)"
  commit_set_file="$(mktemp)"
  ( cd "$dir" && find prisma public \( -type f -o -type l \) ) |
    LC_ALL=C sort > "$artifact_set_file"
  printf '%s\n' "$tracked_paths" | LC_ALL=C sort > "$commit_set_file"

  if ! cmp -s "$artifact_set_file" "$commit_set_file"; then
    echo "Release artifact for $sha carries files under prisma/ or public/ that $sha does not:" >&2
    diff "$commit_set_file" "$artifact_set_file" >&2 || true
    status=1
  fi
  rm -f "$artifact_set_file" "$commit_set_file"

  [ "$status" -eq 0 ] || return 1

  # Checked on BOTH paths and before the swap. Reading it only on the reuse path
  # meant a fresh artifact whose RELEASE.json named a different commit was
  # caught after the restart, by /readyz, with production already swapped.
  declared_sha="$(read_release_field "$dir/RELEASE.json" sha 2>/dev/null || true)"
  if [ "$declared_sha" != "$sha" ]; then
    echo "Release tree at $dir declares its SHA as '$declared_sha', not $sha." >&2
    return 1
  fi
}

# ---------------------------------------------------------------------------
# receive — bytes land, nothing runs
# ---------------------------------------------------------------------------
do_receive() {
  mkdir -p "$incoming_dir"
  chmod 0700 "$releases_dir" "$incoming_dir"
  take_release_lock

  # Sized off what THIS verb writes — one artifact, bounded by the cap below —
  # rather than off three times the cap. The unpack's own space check in step 10
  # is sized off the artifact's ACTUAL contents, which is the number that
  # matters there and is not knowable here.
  local need
  need="$max_artifact_bytes"
  if [ "$(available_bytes "$releases_dir")" -lt "$need" ]; then
    echo "Refusing to accept an upload: less than $need bytes free under $releases_dir." >&2
    exit 1
  fi

  rm -f "$partial"
  ( umask 077; : > "$partial" )

  # head -c CAP+1 rather than CAP: receiving exactly CAP bytes is ambiguous
  # (at the cap, or truncated at the cap?), receiving CAP+1 is not.
  head -c $((max_artifact_bytes + 1)) > "$partial"

  local size
  size="$(wc -c < "$partial")"

  if [ "$size" -gt "$max_artifact_bytes" ]; then
    rm -f "$partial"
    echo "Release artifact exceeds the $max_artifact_bytes byte cap." >&2
    exit 1
  fi

  if [ "$size" -eq 0 ]; then
    rm -f "$partial"
    echo "Release artifact was empty." >&2
    exit 1
  fi

  local digest
  digest="$(sha256sum "$partial" | cut -d' ' -f1)"

  # Renamed only after the size check, so activate can never see a partial
  # upload: a dropped connection leaves a .part file that nothing looks at.
  mv -f "$partial" "$tarball"
  chmod 0600 "$tarball"
  printf '%s\n' "$digest" > "$checksum_file"

  # The workflow compares this against its own sha256sum of the file it sent.
  printf '%s  quadru-%s.tar.gz\n' "$digest" "$sha"
}

# ---------------------------------------------------------------------------
# sign — the detached signature lands beside the tarball
# ---------------------------------------------------------------------------
do_sign() {
  mkdir -p "$incoming_dir"
  chmod 0700 "$releases_dir" "$incoming_dir"
  take_release_lock

  local part="$signature_file.part"
  rm -f "$part"
  ( umask 077; : > "$part" )

  head -c $((max_signature_bytes + 1)) > "$part"

  local size
  size="$(wc -c < "$part")"

  if [ "$size" -gt "$max_signature_bytes" ]; then
    rm -f "$part"
    echo "Release signature exceeds the $max_signature_bytes byte cap." >&2
    exit 1
  fi

  if [ "$size" -eq 0 ]; then
    rm -f "$part"
    echo "Release signature was empty." >&2
    exit 1
  fi

  mv -f "$part" "$signature_file"
  chmod 0600 "$signature_file"
  echo "Stored the detached signature for $sha."
}

# ---------------------------------------------------------------------------
# activate — everything before the symlink swap leaves production untouched
# ---------------------------------------------------------------------------
do_activate() {
  take_release_lock
  cd "$app_dir"

  # 2. The commit has to exist and has to be on main. The branch and dirty-tree
  #    checks the old script made are gone with the build: this checkout is a
  #    read-only object store now, and `git show` reads the object database
  #    regardless of what is checked out.
  git fetch origin main

  if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    echo "Deployment target $sha is not a commit in this checkout." >&2
    exit 1
  fi

  if ! git merge-base --is-ancestor "$sha" "$(git rev-parse origin/main)"; then
    echo "Deployment target $sha is not contained in origin/main." >&2
    exit 1
  fi

  # 3. The SSH entry point, this script, and the unit are root-owned on the
  #    host. Detect reviewed changes before anything moves, so infrastructure
  #    updates cannot be silently skipped or replaced by the deploy user.
  if ! git show "$sha:scripts/deploy-production.sh" | cmp -s - /usr/local/bin/quadru-deploy-production; then
    echo "Install the reviewed scripts/deploy-production.sh before deploying $sha." >&2
    exit 1
  fi

  if ! git show "$sha:scripts/ssh-deploy-command.sh" | cmp -s - /usr/local/bin/quadru-ssh-deploy-command; then
    echo "Install the reviewed scripts/ssh-deploy-command.sh before deploying $sha." >&2
    exit 1
  fi

  if ! git show "$sha:ops/systemd/quadruapp.service" | cmp -s - /etc/systemd/system/quadruapp.service; then
    echo "Installed quadruapp.service does not match $sha; install the reviewed unit before deploying." >&2
    exit 1
  fi

  # 4. Stale-deploy refusal, restated against what is actually SERVING rather
  #    than against `git rev-parse HEAD`, which no longer moves.
  local current_sha=""
  if [ -L "$current_link" ]; then
    current_sha="$(basename "$(readlink "$current_link")")"
  fi

  if [ -n "$current_sha" ] && [ "$current_sha" != "$sha" ]; then
    if git cat-file -e "${current_sha}^{commit}" 2>/dev/null &&
       git merge-base --is-ancestor "$sha" "$current_sha"; then
      echo "Refusing stale deploy request for $sha; production is already serving $current_sha." >&2
      exit 1
    fi
  fi

  # Read here rather than at the migrate step because the port is needed by the
  # idempotence probe immediately below. NAMED variables, not `set -a` over the
  # whole file: /opt/quadruapp/.env holds every production secret this app has,
  # and exporting the lot put all of them in the environment of ssh-keygen, tar,
  # curl and npx for the rest of the run. Four values are needed; four are read.
  local port
  port="$(read_env_value PORT)"

  local readyz_url="http://127.0.0.1:${port:-3000}/readyz"

  # 5. Re-running the same deploy is not an error; it is what the re-run button
  #    does. If this SHA is already current AND the process says so, stop.
  if [ "$current_sha" = "$sha" ]; then
    local body=""
    body="$(curl --fail --silent --show-error --max-time 10 "$readyz_url" 2>/dev/null || true)"
    case "$body" in
      *"\"sha\":\"$sha\""*)
        echo "$sha is already current and /readyz confirms it; nothing to do."
        return 0
        ;;
    esac
  fi

  # 6.
  if ! /usr/bin/systemctl is-enabled --quiet quadruapp; then
    echo "quadruapp.service is not enabled." >&2
    exit 1
  fi

  # 7. The artifact has to already be here, and it has to be the same bytes the
  #    receive step hashed. A mismatch means something rewrote the file between
  #    upload and activation, which is not a situation to unpack out of.
  if [ ! -f "$tarball" ]; then
    echo "No release artifact at $tarball; the receive step has not run for $sha." >&2
    exit 1
  fi

  # 7a. THE ARTIFACT IS MOVED OUT OF REACH BEFORE IT IS READ ONCE. Everything
  #     below reads it six times — checksum, signature verify, two listings,
  #     RELEASE.json, unpack — and `receive <sha>` renames new bytes over
  #     .incoming/<sha>.tar.gz with an `mv -f`, which is atomic and silent. A
  #     stolen TRANSPORT key alone would otherwise be enough: upload a benign
  #     tarball, let the signature verify against it, and swap the malicious one
  #     in before the unpack reads it again. So the file is renamed ONCE into
  #     .verified/, which receive and sign never write, and every read from here
  #     down is against THAT path. Rename, not copy: same filesystem, atomic,
  #     and it takes the bytes away from the racer rather than duplicating them.
  #
  #     Staging here rather than at the top of activate is deliberate — the
  #     re-run no-op above must stay answerable for a SHA whose upload has
  #     already been pruned.
  #
  #     Consumed, not borrowed: a failed activation does not leave a tarball to
  #     re-activate. CI re-uploads on a re-run, which is the only caller.
  mkdir -p "$verified_dir"
  chmod 0700 "$verified_dir"
  # shellcheck disable=SC2064
  trap "rm -f '$staged_tarball' '$staged_signature'" EXIT
  mv -f "$tarball" "$staged_tarball"

  local disk_digest received_digest
  disk_digest="$(sha256sum "$staged_tarball" | cut -d' ' -f1)"
  received_digest="$(cat "$checksum_file" 2>/dev/null || true)"

  if [ -z "$received_digest" ] || [ "$disk_digest" != "$received_digest" ]; then
    rm -f "$checksum_file" "$signature_file"
    echo "Release artifact for $sha does not match the checksum recorded at upload." >&2
    exit 1
  fi

  # 7b. SIGNATURE VERIFICATION, BEFORE ANY UNPACK. tar is a parser, and a parser
  #     is the wrong place to spend the first byte of trust.
  if [ ! -f "$signers_file" ]; then
    echo "No allowed-signers file at $signers_file; install it as root before deploying." >&2
    exit 1
  fi

  # Root-owned or it proves nothing: a file the deploy user can rewrite is a
  # trust anchor the deploy user can forge.
  if [ "$(stat -c %u "$signers_file")" != "0" ]; then
    echo "$signers_file is not root-owned; refusing to trust it." >&2
    exit 1
  fi

  if [ ! -f "$signature_file" ]; then
    rm -f "$checksum_file"
    echo "No detached signature for $sha; the sign step has not run." >&2
    exit 1
  fi

  # The signature moves into the private directory for the same reason the
  # tarball did: `sign <sha>` can rename a different one over it at any moment.
  mv -f "$signature_file" "$staged_signature"

  if ! ssh-keygen -Y verify \
      -f "$signers_file" \
      -I "$signature_identity" \
      -n "$signature_namespace" \
      -s "$staged_signature" < "$staged_tarball" >/dev/null; then
    rm -f "$checksum_file"
    echo "Release artifact for $sha is not signed by a trusted release key." >&2
    exit 1
  fi

  # 8. Entry audit, BEFORE anything is written to disk. Prints the unpacked-size
  #    estimate step 10 sizes its free-space check with.
  local unpacked_estimate
  if ! unpacked_estimate="$(audit_archive_entries "$staged_tarball")"; then
    exit 1
  fi

  # 9. Node. RELEASE.json records the version CI built against, and major.minor
  #    is the granularity that matters: a native module built against 22.12 is
  #    not portable to 24.x, and a patch difference has never been the problem.
  #    A host Node upgrade must move the workflow's pin in the same change.
  local artifact_node host_node
  artifact_node="$(tar -xzOf "$staged_tarball" quadru/RELEASE.json | sed -n 's/.*"nodeVersion"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p')"
  host_node="$(node --version)"
  host_node="${host_node#v}"

  if [ -z "$artifact_node" ]; then
    echo "Release artifact for $sha does not record the Node version it was built with." >&2
    exit 1
  fi

  local artifact_major_minor host_major_minor
  artifact_major_minor="$(echo "$artifact_node" | cut -d. -f1,2)"
  host_major_minor="$(echo "$host_node" | cut -d. -f1,2)"

  if [ "$artifact_major_minor" != "$host_major_minor" ]; then
    echo "Release artifact was built on Node $artifact_node but this host runs $host_node." >&2
    echo "Match the host to the workflow's pinned Node version before deploying." >&2
    exit 1
  fi

  # 10. Unpack beside the running release, never over it. Sized off what this
  #     artifact actually holds, which the audit above already summed.
  local need_bytes
  need_bytes=$((unpacked_estimate * 3))

  if [ "$(available_bytes "$releases_dir")" -lt "$need_bytes" ]; then
    echo "Refusing to unpack $sha: less than $need_bytes bytes free under $releases_dir." >&2
    exit 1
  fi

  local tmp_dir="$releases_dir/$sha.tmp"
  rm -rf "$tmp_dir"
  mkdir -p "$tmp_dir"

  if ! tar -xzf "$staged_tarball" --strip-components=1 --no-same-owner -C "$tmp_dir"; then
    rm -rf "$tmp_dir"
    echo "Could not unpack the release artifact for $sha." >&2
    exit 1
  fi

  # Source byte-verification. The checksum proved the transfer and the signature
  # proved the builder; this proves the TREE, for every file git can vouch for.
  if ! verify_release_tree "$tmp_dir"; then
    rm -rf "$tmp_dir"
    exit 1
  fi

  # 11. A re-run that already has this release unpacked reuses it rather than
  #     replacing what may be the very tree that is serving. Reuse is not trust:
  #     the existing tree gets the SAME verification the fresh one just passed,
  #     because its own RELEASE.json is not evidence about itself and something
  #     could have edited it in place since it was unpacked.
  local release_dir="$releases_dir/$sha"
  if [ -d "$release_dir" ]; then
    if ! verify_release_tree "$release_dir"; then
      rm -rf "$tmp_dir"
      echo "$release_dir is already unpacked but no longer matches $sha; remove it and redeploy." >&2
      exit 1
    fi
    rm -rf "$tmp_dir"
  else
    mv -T "$tmp_dir" "$release_dir"
  fi

  # 12. Migrate from the RELEASE'S OWN prisma/, which the loop above just proved
  #     byte-identical to the commit. The old flow migrated from a checkout that
  #     had been mutated in place by the same script; this closes that hole.
  #
  #     This is the last thing that can fail while production is still healthy,
  #     and that ordering is deliberate: `current` is still N-1 and still
  #     serving, so a failed migration is a red pipeline, not an outage.
  #
  #     DIRECT_DATABASE_URL is resolved through the release's own helper and
  #     defaults to DATABASE_URL, so a host whose .env predates the split keeps
  #     deploying. Only an .env with neither variable is unrecoverable.
  #
  #     Both URLs are passed to prisma EXPLICITLY. The schema references exactly
  #     these two through env(), and passing them per-command is what lets the
  #     rest of the .env stay out of this process entirely.
  local direct_url database_url
  direct_url="$(sh "$release_dir/scripts/resolve-direct-database-url.sh" "$env_file")"
  database_url="$(read_env_value DATABASE_URL)"

  if [ -z "$database_url" ]; then
    echo "No DATABASE_URL in $env_file; cannot migrate." >&2
    exit 1
  fi

  (
    cd "$release_dir" &&
      DATABASE_URL="$database_url" DIRECT_DATABASE_URL="$direct_url" \
        npx --no-install prisma migrate deploy
  )

  # 13. Captured BEFORE the swap: this is what step 18 tells the operator to
  #     roll back to.
  local previous_sha="$current_sha"

  # 14. Written from the artifact's own RELEASE.json, never from the argument,
  #     so release.env cannot claim a SHA that differs from the tree it names.
  local expected_migration
  expected_migration="$(read_release_field "$release_dir/RELEASE.json" expectedMigration)"

  if [ -z "$expected_migration" ]; then
    echo "Could not read expectedMigration from $release_dir/RELEASE.json." >&2
    exit 1
  fi

  # 15. Atomic swap: build the new symlink beside the old one and rename over
  #     it, so there is no instant where `current` points at nothing. systemd
  #     resolves WorkingDirectory at exec time, so swap-then-restart is the
  #     right order.
  ln -sfn "$release_dir" "$current_link.next"
  mv -Tf "$current_link.next" "$current_link"

  # 15b. release.env is written AFTER the swap and BEFORE the restart, and that
  #      window is the whole point. It is what /readyz answers "which release am
  #      I" with, so writing it first meant a failure between the two left the
  #      old process confidently reporting the NEW SHA — a lie the deploy's own
  #      verify step would have believed. Between the swap and the restart the
  #      running process has not been signalled and still holds the old values.
  if ! cat > "$release_env_file" <<ENV
QUADRU_RELEASE_SHA=$(read_release_field "$release_dir/RELEASE.json" sha)
QUADRU_EXPECTED_MIGRATION=$expected_migration
ENV
  then
    echo "Could not write $release_env_file." >&2
    report_recovery "$previous_sha"
    exit 1
  fi

  # 16. Both of these were bare commands under `set -e`, which is the one way to
  #     fail after the swap SILENTLY: the script died with no message, no
  #     rollback command, and `current` pointing at a release that may be dead.
  #     The runbook promised the failure prints the recovery; now it does.
  if ! sudo /usr/bin/systemctl restart quadruapp; then
    echo "systemctl restart quadruapp failed." >&2
    report_recovery "$previous_sha"
    exit 1
  fi

  if ! /usr/bin/systemctl is-active --quiet quadruapp; then
    echo "quadruapp.service is not active after the restart." >&2
    report_recovery "$previous_sha"
    exit 1
  fi

  # 17. The deploy is not finished until the process that came back up says it
  #     is this release. The old `curl --head /` gate hit a loader that touches
  #     no database, no worker and no version: a restart that silently no-op'd
  #     left the OLD process answering 200 all day long.
  #
  #     --max-time bounds each attempt. A process that accepts the connection
  #     and then stalls would otherwise hang the FIRST attempt forever and never
  #     reach the retry.
  local attempt=0 body=""
  until body="$(curl --fail --silent --show-error --max-time 10 "$readyz_url" 2>/dev/null)"; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 60 ]; then
      echo "Release $sha did not become ready within 60 seconds." >&2
      report_recovery "$previous_sha"
      exit 1
    fi
    sleep 1
  done

  case "$body" in
    *"\"sha\":\"$sha\""*) ;;
    *)
      echo "Restarted, but /readyz does not report $sha:" >&2
      echo "$body" >&2
      report_recovery "$previous_sha"
      exit 1
      ;;
  esac

  echo "Quadru is serving $sha."

  # 19a.
  resolve_retention_days

  # 19. Prune LAST, and only after success. Rollback only works against a
  #     release that is still unpacked, so this is the step that decides whether
  #     the next incident has somewhere to go.
  prune_releases "$release_dir"
}

# 18. NO AUTOMATIC ROLLBACK. An automatic one can flap (restart, fail, roll
#     back, get redeployed by a re-run) and it can cross a migration that the
#     older release was never promised. Print the one command and stop.
report_recovery() {
  local previous_sha="$1"
  echo "Production is now pointing at $sha and it is not answering." >&2
  if [ -n "$previous_sha" ]; then
    echo "Roll back with: sudo /usr/local/bin/quadru-rollback-production $previous_sha" >&2
  else
    echo "There is no previous release on disk to roll back to; see docs/runbooks/artifact-cutover.md." >&2
  fi
}

# QUADRU_RELEASE_RETENTION_DAYS is documented in docs/deployment.md and written
# into /opt/quadruapp/.env by the cutover runbook, and it did NOTHING: it was
# read as an environment variable at the top of this script, and the forced
# command runs with a bare environment. An operator lowering it during a disk
# squeeze changed nothing at all. Read from the file, immediately before the
# prune that is the only thing it affects.
resolve_retention_days() {
  local configured
  configured="$(read_env_value QUADRU_RELEASE_RETENTION_DAYS)"

  case "$configured" in
    "") ;;
    *[!0-9]*)
      echo "Ignoring QUADRU_RELEASE_RETENTION_DAYS='$configured': not a whole number of days." >&2
      ;;
    *) retention_days="$configured" ;;
  esac
}

prune_releases() {
  local keep_dir="$1"
  local newest keep_list dir base

  # The newest three are kept regardless of age, so a week of rapid releases
  # cannot age every rollback target out from under an incident.
  #
  # `! -name '.*'` is what makes that sentence true. .incoming is a directory
  # under $releases_dir whose mtime is bumped by EVERY receive, so it was always
  # one of the newest three and the real rollback floor was current plus one.
  # .verified and .locks are the same shape. Only release directories count.
  newest="$(find "$releases_dir" -mindepth 1 -maxdepth 1 -type d ! -name '.*' \
    -printf '%T@ %p\n' 2>/dev/null |
    sort -rn | head -n 3 | cut -d' ' -f2- || true)"
  keep_list="$(printf '%s\n%s\n' "$newest" "$keep_dir")"

  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    base="$(basename "$dir")"

    # rm -rf runs ONLY against $releases_dir/<40 lowercase hex>. Anything else —
    # a .tmp left by a failed unpack, .incoming, a directory someone made by
    # hand — is left alone on purpose.
    if [ "${#base}" -ne 40 ]; then
      continue
    fi
    case "$base" in
      *[!0-9a-f]*) continue ;;
    esac
    if [ "$dir" != "$releases_dir/$base" ]; then
      continue
    fi
    if printf '%s\n' "$keep_list" | grep -qxF "$dir"; then
      continue
    fi

    echo "Pruning release $base (older than $retention_days days)."
    rm -rf -- "$dir"
  done <<EOF
$(find "$releases_dir" -mindepth 1 -maxdepth 1 -type d -mtime "+$retention_days" 2>/dev/null || true)
EOF

  # Uploads that were never activated, and unpack directories left by a failure.
  # .verified is emptied by activate's EXIT trap on every path it can control;
  # this is for the one it cannot, a SIGKILL between the move and the trap.
  find "$incoming_dir" -mindepth 1 -maxdepth 1 -type f -mtime +1 -delete 2>/dev/null || true
  find "$verified_dir" -mindepth 1 -maxdepth 1 -type f -mtime +1 -delete 2>/dev/null || true
  find "$releases_dir" -mindepth 1 -maxdepth 1 -type d -name '*.tmp' -exec rm -rf {} + 2>/dev/null || true
}

if [ "$deploy_lib" = "1" ]; then
  # `return` when sourced, which is the only way this is reached; the exit is
  # the fallback for a shell that refuses it at the top level.
  # shellcheck disable=SC2317
  return 0 2>/dev/null || exit 0
fi

case "$verb" in
  receive) do_receive ;;
  sign) do_sign ;;
  activate) do_activate ;;
  *)
    echo "Usage: $0 <receive|sign|activate> <40-character commit SHA>" >&2
    exit 1
    ;;
esac
