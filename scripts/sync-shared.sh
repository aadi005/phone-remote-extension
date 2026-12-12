#!/usr/bin/env bash
# Copy canonical /shared/*.js into extension/shared and phone/shared.
set -euo pipefail
cd "$(dirname "$0")/.."
for dest in extension/shared phone/shared; do
  mkdir -p "$dest"
  find "$dest" -maxdepth 1 -name '*.js' -delete
  cp shared/*.js "$dest"/
  echo "synced shared/*.js -> $dest"
done
