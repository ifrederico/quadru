#!/bin/sh
# Testbench wrapper: app env + dev-app credentials, then run testbench.ts
set -a; . ./.env 2>/dev/null; set +a
export SHOPIFY_APP_URL=https://dev.your-app.example.com
eval "$(npx shopify app env show --config dev 2>/dev/null | grep -E '^\s*SHOPIFY_API_(KEY|SECRET)=' | sed 's/^ *//')"
exec npx tsx scripts/testbench.ts "$@"
