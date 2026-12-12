#!/usr/bin/env bash
# Deploys the signaling Worker from this machine. Usage: deploy-signaling.sh [dev]
# Requires a prior `npx wrangler login` (done by the owner; never automated, never GitHub Actions).
set -euo pipefail
cd "$(dirname "$0")/.."
args=(--config signaling/wrangler.toml)
if [ "${1:-}" = "dev" ]; then
  args+=(--env dev)
elif [ -n "${1:-}" ]; then
  echo "usage: $0 [dev]" >&2; exit 2
fi
npm test --silent
exec npx wrangler deploy "${args[@]}"
