#!/usr/bin/env bash

# ---------------------------------------------------------------------------
# Build an immutable, SHA-identified release artifact (to-do.md retired item:
# immutable artifact deployments).
#
# This runs in the `artifact` job of .github/workflows/deploy.yml, on a clean
# checkout, and its output is the ONLY thing that reaches production:
# scripts/deploy-production.sh no longer builds anything on the host. CI signs
# the tarball afterwards with a dedicated release key; the host verifies that
# signature before it unpacks a byte.
#
# WHY AN ARTIFACT AT ALL. Today production builds itself: `git merge --ff-only`,
# `npm ci`, `npm run build` on the box. Every one of those steps can fail
# halfway, and when it does the checkout is left in a state that is neither the
# old release nor the new one. It also means the bytes that run were never the
# bytes that passed CI, only the same inputs re-run on a different machine.
# A tarball built once, named by its commit, and unpacked without further
# building removes both.
#
# WHAT IT PRODUCES, in the output directory:
#   quadru-<sha>.tar.gz   build/, public/, prisma/, server.mjs, package*.json,
#                         scripts/resolve-direct-database-url.sh,
#                         node_modules/ (production only), RELEASE.json
#   quadru-<sha>.tar.gz.sha256
#   RELEASE.json          { sha, builtAt, expectedMigration, nodeVersion }
#   release.env           QUADRU_RELEASE_SHA / QUADRU_EXPECTED_MIGRATION, for
#                         the systemd EnvironmentFile, which is what makes
#                         /readyz able to answer "which release am I".
#
# Usage: scripts/build-release-artifact.sh [output-directory]
# ---------------------------------------------------------------------------

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out_dir="${1:-$repo_root/dist/releases}"

cd "$repo_root"

# The artifact is named by a commit, so there has to BE a commit that describes
# it. A tarball built from a dirty tree is not reproducible and its name lies
# about what is inside it.
if [ -n "$(git status --porcelain)" ]; then
  echo "Refusing to build a release artifact from a dirty working tree." >&2
  exit 1
fi

sha="$(git rev-parse HEAD)"

# The expected migration is the LAST directory in prisma/migrations, which is
# exactly what `prisma migrate deploy` will have applied by the time this build
# is allowed to serve. /readyz compares the database against this value, so the
# artifact and the schema it demands travel together.
expected_migration="$(
  find prisma/migrations -mindepth 1 -maxdepth 1 -type d -exec basename {} \; |
    sort |
    tail -n 1
)"

if [ -z "$expected_migration" ]; then
  echo "No migrations found in prisma/migrations." >&2
  exit 1
fi

node_version="$(node --version)"
built_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "Building release artifact for $sha (schema $expected_migration)."

staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT

npm ci --no-audit --no-fund
npx --no-install prisma generate
npm run build

mkdir -p "$staging/quadru"
cp -R build "$staging/quadru/build"
cp -R prisma "$staging/quadru/prisma"
cp -R public "$staging/quadru/public"
cp server.mjs package.json package-lock.json "$staging/quadru/"

# The activate step migrates from the RELEASE'S OWN prisma/, and prisma resolves
# directUrl, so it needs this helper from the release too — not from the
# /opt/quadruapp checkout, which is exactly the mutable thing the artifact flow
# exists to stop trusting. It is git-tracked, so activate's byte-verification
# covers it.
mkdir -p "$staging/quadru/scripts"
cp scripts/resolve-direct-database-url.sh "$staging/quadru/scripts/"
cp scripts/reconcile-shop-installations.mjs "$staging/quadru/scripts/"

# Production dependencies are installed HERE, into the artifact, rather than on
# the server. That is the point: the server should unpack and run, never resolve
# and build. --ignore-scripts is deliberate — install scripts are code that runs
# at deploy time, and the one that matters (prisma generate) is run explicitly
# below against the artifact's own schema.
npm ci --omit=dev --no-audit --no-fund --ignore-scripts --prefix "$staging/quadru"
npx --no-install prisma generate --schema "$staging/quadru/prisma/schema.prisma"

cat > "$staging/quadru/RELEASE.json" <<JSON
{
  "sha": "$sha",
  "builtAt": "$built_at",
  "expectedMigration": "$expected_migration",
  "nodeVersion": "$node_version"
}
JSON

mkdir -p "$out_dir"
tarball="$out_dir/quadru-$sha.tar.gz"

# Deterministic-ish: sorted entries and a fixed mtime, so two builds of the same
# commit on the same toolchain produce the same bytes and the checksum below is
# worth comparing.
tar --format=ustar \
  --sort=name \
  --mtime="$built_at" \
  --owner=0 --group=0 --numeric-owner \
  -czf "$tarball" \
  -C "$staging" quadru

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$tarball" > "$tarball.sha256"
else
  shasum -a 256 "$tarball" > "$tarball.sha256"
fi

cp "$staging/quadru/RELEASE.json" "$out_dir/RELEASE.json"

# release.env is what the systemd unit reads. Without it /readyz cannot say
# which commit is answering, and the deploy's verify step (P2-11.5) cannot tell
# a restarted process from one that silently kept running the old code.
cat > "$out_dir/release.env" <<ENV
# Generated by scripts/build-release-artifact.sh. Read by the systemd unit as an
# EnvironmentFile so /readyz can report the release identity.
QUADRU_RELEASE_SHA=$sha
QUADRU_EXPECTED_MIGRATION=$expected_migration
ENV

echo "Wrote $tarball"
echo "Wrote $out_dir/RELEASE.json"
echo "Wrote $out_dir/release.env"
