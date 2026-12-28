#!/bin/bash
# Saves local changes made on top of GTAI-1/flow-mcp as engine/flow-mcp.patch without modifying that repo.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
default_dir="$here/flow-mcp"
[[ ! -d "$default_dir/.git" && -d "$HOME/flow-mcp/.git" ]] && default_dir="$HOME/flow-mcp"
TMP_INDEX_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_INDEX_DIR"' EXIT
export GIT_INDEX_FILE="$TMP_INDEX_DIR/index"
cd "${1:-$default_dir}"
git read-tree HEAD
git add -A .
git diff --cached --binary HEAD > "$here/flow-mcp.patch"
COUNT="$(grep -c '^diff' "$here/flow-mcp.patch" || true)"
echo "saved ${COUNT} changed files, on top of $(git rev-parse --short HEAD)"
