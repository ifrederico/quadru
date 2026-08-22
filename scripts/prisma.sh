#!/bin/sh
# Run the repo's pinned Prisma CLI with DIRECT_DATABASE_URL guaranteed to have a
# value. Every prisma command resolves the schema's `directUrl`, so `migrate
# deploy` / `db push` abort with "Environment variable not found" the moment the
# variable is missing, and that would turn a dev environment whose .env predates
# the split into a hard failure at `npm run dev` (the Shopify web dev command
# migrates before it starts the server). resolve-direct-database-url.sh defaults
# it to DATABASE_URL, which is where migrations connected before the split.
#
# Usage: sh ./scripts/prisma.sh migrate deploy

set -eu

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

DIRECT_DATABASE_URL="$(sh "$repo_root/scripts/resolve-direct-database-url.sh" "$repo_root/.env")"
export DIRECT_DATABASE_URL

exec npx prisma "$@"
