#!/bin/bash
# Saves local changes made on top of GTAI-1/flow-mcp as engine/flow-mcp.patch without modifying that repo.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
default_dir="$here/flow-mcp"
[[ ! -d "$default_dir/.git" && -d "$HOME/flow-mcp/.git" ]] && default_dir="$HOME/flow-mcp"
cd "${1:-$default_dir}"
trap 'git reset -q' EXIT
git add -A
git diff --cached --binary HEAD > "$here/flow-mcp.patch"
echo "saved $(grep -c '^diff' "$here/flow-mcp.patch") changed files, on top of $(git rev-parse --short HEAD)"
