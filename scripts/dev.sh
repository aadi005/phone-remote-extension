#!/usr/bin/env bash
# Local dev: signaling Worker on :8787 (wrangler dev) and the phone page on :8788 (static), both on 0.0.0.0
# so a phone on the same Wi-Fi can reach them. Ctrl-C stops both.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/sync-shared.sh
(npx wrangler dev --config signaling/wrangler.toml --env dev --ip 0.0.0.0 --port 8787) &
sig=$!
trap 'kill "$sig" 2>/dev/null || true' EXIT INT TERM
npx --yes http-server phone -a 0.0.0.0 -p 8788 -c-1
