#!/usr/bin/env node
// Interactive first-time setup wizard for Flow Plus on macOS.
// Connects Chrome for Testing, builds Flow Plus.app, sets optional Google account and API keys,
// optionally installs the background LaunchAgent, and optionally sets up the Google Flow MCP engine.
//
// Usage:
//   npm run setup
//   npm run setup -- --non-interactive   (builds the app without prompting)
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { keyInfo, PROVIDERS, setKey } from "../src/keys.mjs";
import { checkKey } from "../src/providers.mjs";
import { readConfig, setSetting } from "./config.mjs";
import { installService } from "./service.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NON_INTERACTIVE = process.argv.includes("--non-interactive") || !stdin.isTTY;

if (process.platform !== "darwin") {
  console.error("Flow Plus is a macOS app (requires macOS).");
  process.exit(1);
}

const rl = NON_INTERACTIVE ? null : createInterface({ input: stdin, output: stdout });
async function ask(question, fallback = "") {
  if (!rl) return fallback;
  const answer = (await rl.question(question)).trim();
  return answer || fallback;
}
async function confirm(question, defaultYes = true) {
  if (!rl) return defaultYes;
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const answer = (await rl.question(`${question} ${hint} `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === "y" || answer === "yes";
}

console.log("\nFlow Plus Setup\n");

try {
  // 1. Build ~/Applications/Flow Plus.app (downloads Chrome for Testing automatically if missing)
  console.log("Step 1/5: Building Flow Plus.app (downloads Chrome for Testing if needed)...");
  execFileSync("bash", [join(REPO, "app", "build-app.sh")], { stdio: "inherit", cwd: REPO });

  if (!NON_INTERACTIVE) {
    // 2. API key (OpenRouter gives access to every outside model with one key)
    console.log("\nStep 2/5: Connect an API key for outside models (Seedance, Wan, FLUX, GPT Image, ElevenLabs, Lyria)");
    const orInfo = keyInfo("openrouter");
    if (orInfo.saved) {
      console.log(`  OpenRouter key already saved in macOS Keychain (...${orInfo.last4}).`);
    } else if (await confirm("  Add an OpenRouter API key now? (You can also add keys later in Flow > Settings > API keys)", false)) {
      console.log(`  Get one at: ${PROVIDERS.openrouter.getUrl}`);
      const val = await ask("  Paste your OpenRouter key (starts with sk-or-, Enter to skip): ");
      if (val) {
        console.log("  Checking key...");
        const res = await checkKey("openrouter", val);
        if (res.ok) {
          setKey("openrouter", val);
          console.log("  Saved OpenRouter key to macOS Keychain.");
        } else {
          console.log(`  Key check failed: ${res.message} (You can retry anytime with 'npm run keys -- set openrouter'.)`);
        }
      }
    }

    // 3. Optional preferred Google account
    console.log("\nStep 3/5: Google Flow account");
    console.log("  When Flow Plus opens, sign in to your Google account normally.");
    const cfg = readConfig();
    if (cfg.googleAccount) {
      console.log(`  Current default Google account: ${cfg.googleAccount}`);
    } else {
      const acct = await ask("  If you use multiple Google accounts, enter your preferred email (or press Enter to skip): ");
      if (acct) {
        try {
          setSetting("googleAccount", acct);
          console.log(`  Saved default Google account: ${acct}`);
        } catch (e) {
          console.log(`  Skipped (${e.message})`);
        }
      }
    }

    // 4. Optional background LaunchAgent
    console.log("\nStep 4/5: Background helper service");
    console.log("  Keeps the local helper running so the phone page stays available even when the Mac window is closed.");
    if (await confirm("  Install the macOS background helper (LaunchAgent)?", true)) {
      const plist = installService();
      console.log(`  Installed: ${plist}`);
    }

    // 5. Optional Google Flow MCP engine
    console.log("\nStep 5/5: AI Agent MCP tools (optional)");
    const engineDone = existsSync(join(REPO, "engine", "flow-mcp", "dist", "index.js")) || existsSync(join(homedir(), "flow-mcp", "dist", "index.js"));
    if (engineDone) {
      console.log("  Google Flow MCP engine is already built.");
    } else if (await confirm("  Download and build the Google Flow MCP engine (for Claude/Codex/Cursor control of Veo & Nano Banana)?", false)) {
      execFileSync("bash", [join(REPO, "engine", "setup.sh")], { stdio: "inherit", cwd: REPO });
    } else {
      console.log("  Skipped for now. Outside-model MCP tools already work; run 'npm run setup:mcp' anytime to add Google Flow MCP tools.");
    }
  }

  console.log("\nSetup complete.\n");
  console.log("Next steps:");
  console.log("  1. Open the app:    open ~/Applications/\"Flow Plus.app\"");
  console.log("  2. Sign in to your Google account inside Google Flow.");
  console.log("  3. Add or manage API keys inside Flow: Settings > API keys (or run `npm run keys`).");
  console.log("  4. Optional phone access: http://127.0.0.1:8913 (or privately via Tailscale: tailscale serve --bg --https=8465 http://127.0.0.1:8913)");
  console.log("  5. Connect to Claude / Codex / Cursor: run `npm run mcp:config`");
  console.log("  6. Check everything anytime: run `npm run doctor`\n");
} finally {
  rl?.close();
}
