#!/bin/sh
# Print the connection string the Prisma CLI should migrate through, i.e. the
# value schema.prisma resolves as `directUrl = env("DIRECT_DATABASE_URL")`.
#
# The split exists so production can bound the APP's statements on DATABASE_URL
# (a statement_timeout in the connection options, a pool size) without ever
# bounding a migration: the deploy sources one .env and runs both the app and
# `prisma migrate deploy` as the same role, and a statement timeout that reached
# a migration could abort a long index build half way through and leave the
# chain failed. Migrations therefore travel on DIRECT_DATABASE_URL, which stays
# clean.
#
# But `directUrl` is a HARD requirement of the schema: prisma fails with
# "Environment variable not found: DIRECT_DATABASE_URL" before it even connects.
# Introducing a variable that every environment must already have set would
# break every checkout whose .env predates the split — `npm run dev` (the dev
# command migrates first), a fresh clone, an unattended production host. So the
# default here is DATABASE_URL: same database, merely without the guarantee that
# the URL carries no timeout. That is exactly the behaviour before the split, so
# defaulting can only preserve a working environment, never degrade a configured
# one. Only when BOTH are absent is there nothing to connect to, and that is the
# one case worth failing on.
#
# Reads an optional env file as a second source, because the values usually live
# ONLY there: prisma loads .env itself, so a wrapper that inspected just its own
# environment would see neither variable on a dev machine. The file is never
# sourced. A connection string is a value, not a shell script, and sourcing one
# would execute whatever metacharacters it happens to contain.

set -eu

env_file="${1:-}"

# Minimal dotenv read for ONE key: `KEY=value`, an optional `export ` prefix,
# optional surrounding quotes, last assignment wins (dotenv's own rule is first
# wins, but prisma's loader is last-wins for a repeated key; either way a repo
# .env carries each of these once).
read_env_file() {
  key="$1"
  if [ -z "$env_file" ] || [ ! -r "$env_file" ]; then
    return 0
  fi
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}${key}[[:space:]]*=[[:space:]]*//p" "$env_file" |
    tail -n 1 |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

direct="${DIRECT_DATABASE_URL:-}"
if [ -z "$direct" ]; then
  direct="$(read_env_file DIRECT_DATABASE_URL)"
fi

if [ -z "$direct" ]; then
  database="${DATABASE_URL:-}"
  if [ -z "$database" ]; then
    database="$(read_env_file DATABASE_URL)"
  fi
  direct="$database"
fi

if [ -z "$direct" ]; then
  echo "Neither DIRECT_DATABASE_URL nor DATABASE_URL is set${env_file:+ (checked $env_file)}. Set DATABASE_URL at minimum; add DIRECT_DATABASE_URL (same database, no timeout or pool options) when DATABASE_URL carries limits that must not reach a migration." >&2
  exit 1
fi

printf '%s\n' "$direct"
