#!/bin/bash
# Clones and builds the optional Google Flow MCP engine (GTAI-1/flow-mcp) with Flow Plus's local patches applied.
# This enables the flow_* MCP tools for AI agents (Veo, Omni, Nano Banana, Flow Agent chat, characters, downloads).
# Outside models (Seedance, Wan, FLUX, GPT Image, ElevenLabs, Lyria, etc.) work through src/mcp.mjs even without this.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="${1:-$HERE/flow-mcp}"
BASE_COMMIT="03da4b2bcdb46f6550720edceea8530517631ee6"

if [[ -d "$TARGET/.git" ]]; then
  echo "Updating existing flow-mcp checkout at $TARGET..."
  git -C "$TARGET" fetch --quiet origin
  git -C "$TARGET" checkout --force "$BASE_COMMIT"
  git -C "$TARGET" clean -fd
else
  echo "Cloning GTAI-1/flow-mcp into $TARGET..."
  git clone https://github.com/GTAI-1/flow-mcp.git "$TARGET"
  git -C "$TARGET" checkout "$BASE_COMMIT"
fi

echo "Applying Flow Plus patches..."
git -C "$TARGET" apply --whitespace=nowarn "$HERE/flow-mcp.patch"

echo "Installing dependencies and building..."
(cd "$TARGET" && npm install && npm run build)

echo ""
echo "Built Google Flow MCP engine at $TARGET/dist/index.js"
echo "Next:"
echo "  - Sign in to the Flow Plus Mac app (open ~/Applications/Flow\\ Plus.app), OR"
echo "  - Run 'npm run robot:login' to sign in to the headless background robot once."
