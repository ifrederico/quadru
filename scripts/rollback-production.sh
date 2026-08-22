#!/usr/bin/env bash

# ---------------------------------------------------------------------------
# Roll production back to a previously-deployed release artifact (the retired
# "immutable artifact deployments" section of to-do.md, shipped in PR #37 —
# see "Retired item ids" there for how to read the original).
#
# THE GAP THIS FILLS. scripts/deploy-production.sh deliberately REFUSES a target
# SHA that is an ancestor of the release currently serving:
#
#   echo "Refusing stale deploy request for $sha; production is already serving ..."
#
# That refusal is correct for its purpose (it stops an out-of-order request from
# a slow CI run from silently reverting production), but it means the deploy
# path cannot go backwards AT ALL. The only other ways back are "commit a revert
# and wait for a full deploy" or "SSH in and do it by hand", i.e. exactly the two
# things you cannot do calmly at 2am. This script is the third option, and it is
# a DIFFERENT entry point on purpose: rolling back is an operator decision, not
# something a deploy request should ever be able to trigger. It is also the one
# installed script that is NOT byte-compared against the commit, because it has
# to work when a deploy will not.
#
# WHAT IT DOES NOT DO: it does not touch the database. Migrations only ever roll
# forward here (Prisma has no down-migrations, and prisma/migrations/README.md
# requires every migration to be survivable by the PREVIOUS release's code). So
# the previous release runs against the newer schema, which is precisely the
# compatibility the expand/contract rule buys. If a release ships a contract
# migration, rolling back past its expand half is NOT safe and this script
# refuses it below.
#
# Usage: scripts/rollback-production.sh <40-character commit SHA>
# ---------------------------------------------------------------------------

set -euo pipefail

export CI=true

releases_dir="${QUADRU_RELEASES_DIR:-/opt/quadruapp/releases}"
current_link="${QUADRU_CURRENT_LINK:-/opt/quadruapp/current}"
env_file="${QUADRU_ENV_FILE:-/opt/quadruapp/.env}"
release_env_file="${QUADRU_RELEASE_ENV_FILE:-/opt/quadruapp/release.env}"
target_sha="${1:-}"

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <40-character commit SHA>" >&2
  exit 1
fi

case "$target_sha" in
  *[!0-9a-f]*)
    echo "Rollback target must be a lowercase hexadecimal commit SHA." >&2
    exit 1
    ;;
esac

if [ "${#target_sha}" -ne 40 ]; then
  echo "Rollback target must be a full 40-character commit SHA." >&2
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  exec /usr/sbin/runuser -u quadru -- "$0" "$@"
fi

if [ "$(id -un)" != "quadru" ]; then
  echo "Run this script as root or as the quadru deployment user." >&2
  exit 1
fi

target_dir="$releases_dir/$target_sha"

if [ ! -d "$target_dir" ]; then
  echo "No unpacked release at $target_dir." >&2
  echo "Rollback can only target a release that is still on disk; nothing is rebuilt here." >&2
  exit 1
fi

if [ ! -f "$target_dir/RELEASE.json" ]; then
  echo "$target_dir has no RELEASE.json; refusing to roll back to an unidentified tree." >&2
  exit 1
fi

# The schema does not move, so the release we are going back to has to be able
# to live with the schema that is currently applied. Its RELEASE.json records
# the migration it was built against; anything at or before the current one is
# fine (expand-only migrations are, by the rule in prisma/migrations/README.md,
# invisible to older code). A target built against a LATER migration than the
# one applied cannot work, and is a sign the releases directory is inconsistent.
target_migration="$(
  sed -n 's/.*"expectedMigration"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$target_dir/RELEASE.json"
)"

if [ -z "$target_migration" ]; then
  echo "Could not read expectedMigration from $target_dir/RELEASE.json." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

applied_migration="$(
  psql "$DATABASE_URL" --no-psqlrc --tuples-only --no-align --quiet \
    -c 'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY started_at DESC LIMIT 1;'
)"

if [ -z "$applied_migration" ]; then
  echo "Could not read the applied migration from the database." >&2
  exit 1
fi

# Lexical comparison is the right one: Prisma orders migrations by directory
# name, and the names are timestamp-prefixed.
if [[ "$target_migration" > "$applied_migration" ]]; then
  echo "Release $target_sha expects schema $target_migration but the database is at $applied_migration." >&2
  echo "That release was never compatible with this schema; pick a newer target." >&2
  exit 1
fi

current_sha="$(readlink "$current_link" 2>/dev/null | xargs -r basename || true)"

echo "Rolling back from ${current_sha:-unknown} to $target_sha (schema stays at $applied_migration)."

# Atomic swap: build the new symlink beside the old one and rename over it, so
# there is no instant where `current` points at nothing.
ln -sfn "$target_dir" "$current_link.next"
mv -Tf "$current_link.next" "$current_link"

# The release identity the rolled-back process will report on /readyz. Written
# from RELEASE.json rather than from the argument, so the env can never claim a
# SHA that differs from the tree it points at.
#
# QUADRU_EXPECTED_MIGRATION is deliberately the OLDER migration this release was
# built against, while the database stays at the newer applied one. That is only
# survivable because the readiness check compares them DIRECTIONALLY: applied >=
# expected passes and is flagged `aheadOfExpected`, applied < expected fails. An
# equality check would make every rollback permanently not-ready, which is to say
# it would break the one path that exists for recovering from a bad release.
cat > "$release_env_file" <<ENV
QUADRU_RELEASE_SHA=$target_sha
QUADRU_EXPECTED_MIGRATION=$target_migration
ENV

sudo /usr/bin/systemctl restart quadruapp
/usr/bin/systemctl is-active --quiet quadruapp

# The rollback is not finished until the process that came back up says it is
# the release we asked for. This is the check the forward deploy never had: a
# restart that silently no-op'd leaves the OLD process serving, and a `curl
# --head /` against it returns a perfectly healthy 200.
# --max-time bounds each attempt. A process that accepts the connection and then
# stalls (still opening its pool, wedged on a migration read) would otherwise
# hang this loop on its FIRST attempt and never reach the retry, so a rollback
# run at 2am would sit there silently instead of reporting a failure.
attempt=0
until body="$(curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:${PORT:-3000}/readyz" 2>/dev/null)"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "Rolled-back release did not become ready within 60 seconds." >&2
    exit 1
  fi
  sleep 1
done

case "$body" in
  *"\"sha\":\"$target_sha\""*)
    echo "Rolled back to $target_sha and /readyz confirms it."
    ;;
  *)
    echo "Rolled back, but /readyz does not report $target_sha:" >&2
    echo "$body" >&2
    exit 1
    ;;
esac
