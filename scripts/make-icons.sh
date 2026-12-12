#!/usr/bin/env bash
# Regenerates extension/icons/*.png from the shapes in assets/icon.svg. No network.
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/make-icons.js
