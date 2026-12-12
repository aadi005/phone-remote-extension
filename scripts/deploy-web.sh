#!/usr/bin/env bash
# Deploy the phone page (phone/) as Cloudflare Workers static assets.
# Live URL: https://phone-remote.phone-remote-extension.workers.dev
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/sync-shared.sh
npx wrangler deploy --config wrangler.jsonc
