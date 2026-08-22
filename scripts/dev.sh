#!/bin/sh

set -eu

token_file="${QUADRUAPP_TUNNEL_TOKEN_FILE:-$HOME/.config/cloudflared/quadruapp-dev.token}"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared is required. Install it with: brew install cloudflared" >&2
  exit 1
fi

if ! command -v shopify >/dev/null 2>&1; then
  echo "Shopify CLI is required. Install it with: npm install -g @shopify/cli@latest" >&2
  exit 1
fi

if [ ! -r "$token_file" ]; then
  echo "Cloudflare tunnel token not found at: $token_file" >&2
  exit 1
fi

cloudflared tunnel --no-autoupdate --loglevel info run \
  --token-file "$token_file" &
tunnel_pid=$!

cleanup() {
  trap - EXIT INT TERM HUP
  kill "$tunnel_pid" 2>/dev/null || true
  wait "$tunnel_pid" 2>/dev/null || true
}

trap cleanup EXIT
trap 'exit 130' INT TERM HUP

sleep 1
if ! kill -0 "$tunnel_pid" 2>/dev/null; then
  wait "$tunnel_pid" 2>/dev/null || true
  echo "The QuadruApp Cloudflare connector failed to start." >&2
  exit 1
fi

status=0
shopify app dev \
  --config dev \
  --skip-dependencies-installation \
  --graphiql-port=3457 \
  --localhost-port=3001 \
  --tunnel-url=https://dev.your-app.example.com:3001 || status=$?

exit "$status"
