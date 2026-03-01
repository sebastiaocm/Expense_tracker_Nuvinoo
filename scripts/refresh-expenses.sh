#!/usr/bin/env zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if command -v python3 >/dev/null 2>&1; then
  python3 "$SCRIPT_DIR/refresh-expenses.py"
  exit 0
fi

if command -v node >/dev/null 2>&1; then
  node "$SCRIPT_DIR/refresh-expenses.js"
  exit 0
fi

echo "No supported runtime found. Install python3 or node."
exit 1
