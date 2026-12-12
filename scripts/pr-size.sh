#!/usr/bin/env bash
# Changed lines (added + deleted) vs the merge base with ${PR_BASE:-origin/development}.
# Warn above 300, fail above 500. Excluded: package-lock.json, extension/vendor/, *.png and every path listed in
# .github/pr-size-exclude.txt. PR_SIZE_EXEMPT=1 only reports (initial imports, owner-approved).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base="${PR_BASE:-origin/development}"
mb="$(git merge-base "$base" HEAD)" || { echo "pr-size: no merge base with $base" >&2; exit 2; }
git diff --numstat --no-renames "$mb" HEAD | node scripts/pr-size.js .github/pr-size-exclude.txt
