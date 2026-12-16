#!/usr/bin/env bash
# Copy the extension as last COMMITTED (git HEAD) into dist/unpacked/ for "Load unpacked" in Chrome.
# Load dist/unpacked (not extension/) so work in progress in the working tree never reaches your browser.
# The manifest "key" keeps the extension ID the same (bdcdhfdbjdjpflbdmnlielhnmoegidcb) whichever folder you load.
# Re-run after pulling or committing, then click the reload icon on chrome://extensions.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=dist/unpacked
rm -rf "$OUT" && mkdir -p "$OUT"
git archive HEAD extension | tar -x -C "$OUT" --strip-components=1
# Local convenience: keys from the repo-root .env go ONLY into dist/ (gitignored), never into git.
node scripts/local-keys.js .env "$OUT/local-keys.json"
echo "Built $OUT from $(git rev-parse --short HEAD). Load this folder in chrome://extensions."
