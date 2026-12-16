#!/usr/bin/env bash
# Local checks. Run via `npm run check`. Never replaced by CI (no GitHub Actions).
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
bad() { echo "FAIL: $*"; fail=1; }

echo "== no GitHub Actions"
[ -e .github/workflows ] && bad ".github/workflows exists (forbidden)"

echo "== JS syntax (node --check)"
while IFS= read -r f; do
  node --check "$f" 2>&1 || bad "syntax error in $f"
done < <(find shared extension phone signaling/src signaling/test test scripts -name '*.js' -not -path '*/node_modules/*' 2>/dev/null)

echo "== JSON / manifest parse"
while IFS= read -r f; do
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>&1 || bad "invalid JSON: $f"
done < <(find extension phone -name '*.json' -o -name '*.webmanifest' 2>/dev/null | grep -v node_modules)
node -e 'JSON.parse(require("fs").readFileSync("package.json","utf8"))' || bad "invalid package.json"

echo "== shared copies in sync"
for dest in extension/shared phone/shared; do
  [ -d "${dest%/shared}" ] || { echo "skip: ${dest%/shared}/ does not exist yet"; continue; }
  for f in shared/*.js; do
    cmp -s "$f" "$dest/$(basename "$f")" || bad "$dest/$(basename "$f") differs from $f (run scripts/sync-shared.sh)"
  done
  for f in "$dest"/*.js; do
    [ -e "$f" ] || continue
    [ -e "shared/$(basename "$f")" ] || bad "$f has no canonical copy in shared/"
  done
done

echo "== no local-keys.json tracked"
[ -n "$(git ls-files | grep -E '(^|/)local-keys\.json$')" ] && bad "local-keys.json is tracked (holds API keys)"

echo "== forbidden APIs in extension/"
pat='(^|[^A-Za-z0-9_$.])eval\(|new Function\b|importScripts\(\s*["'"'"'`]https?:|<script[^>]*src=["'"'"']?(https?:)?//'
if [ ! -d extension ]; then echo "skip: extension/ does not exist yet"
elif grep -rEn --include='*.js' --include='*.html' --include='*.json' "$pat" extension; then
  bad "forbidden API (eval / new Function / remote script) found in extension/"
fi

echo "== extension config defaults to prod"
node scripts/check-config.js || bad "extension/config.js must default to prod"

echo "== node --test"
npm test --silent || bad "tests failed"

echo "== secret scan (gitleaks)"
if command -v gitleaks >/dev/null; then
  gitleaks git . --no-banner --redact || bad "gitleaks found secrets"
else
  bad "gitleaks not installed (brew install gitleaks)"
fi

echo "== PR size"
bash scripts/pr-size.sh || bad "PR too large (hard cap 500; PR_SIZE_EXEMPT=1 only reports)"

if [ "$fail" -ne 0 ]; then echo "CHECK FAILED"; exit 1; fi
echo "CHECK OK"
