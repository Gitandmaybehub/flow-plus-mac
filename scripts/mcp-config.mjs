#!/usr/bin/env node
// Prints copy-paste MCP server configuration for Claude Desktop, Claude Code, Codex, Cursor, and generic MCP clients,
// filled in with your real Node path and local Flow Plus checkout path.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(REPO, "src", "mcp.mjs");
const NODE = process.execPath;

const snippet = {
  mcpServers: {
    "flow-plus": {
      command: NODE,
      args: [ENTRY],
    },
  },
};

console.log("Flow Plus MCP server configuration\n");
console.log("1. Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json)");
console.log("   or Cursor (.cursor/mcp.json):\n");
console.log(JSON.stringify(snippet, null, 2));
console.log("\n2. Claude Code:\n");
console.log(`   claude mcp add flow-plus -- "${NODE}" "${ENTRY}"`);
console.log("\n3. Codex CLI:\n");
console.log(`   codex mcp add flow-plus -- "${NODE}" "${ENTRY}"`);
console.log("\nNotes:");
console.log("  - Outside models (Seedance, Wan, FLUX, GPT Image, ElevenLabs, Lyria, upscale_video) work right away");
console.log("    once you add an API key (Settings > API keys in Flow Plus, or `npm run keys`).");
console.log("  - For Google Flow tools (Veo, Omni, Nano Banana, flow_chat), run `npm run setup:mcp` once.");
