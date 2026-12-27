#!/usr/bin/env node
// Read-only health check showing what is connected in Flow Plus and what still needs setup.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keyInfo, PROVIDERS } from "../src/keys.mjs";
import { readConfig } from "./config.mjs";
import { serviceStatus } from "./service.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
const APP = process.env.FLOWPLUS_APP_PATH ?? join(homedir(), "Applications", "Flow Plus.app");
const UPSCALER = join(REPO, "app", "flowplus-upscale");
const FLOW_MCP = [
  process.env.FLOWPLUS_FLOW_MCP,
  join(REPO, "engine", "flow-mcp", "dist", "index.js"),
  join(homedir(), "flow-mcp", "dist", "index.js"),
].find((p) => p && existsSync(p));

const mark = (ok, label, detail) => console.log(`  [${ok ? "OK" : "--"}] ${label}: ${detail}`);

function findChrome() {
  try {
    return execFileSync(join(REPO, "app", "find-chrome.sh"), ["--bin", "--allow-app"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function hasCmd(name) {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

console.log("Flow Plus Doctor\n");
mark(process.platform === "darwin", "Platform", `${process.platform} (${process.arch}), Node ${process.version}`);

const chrome = findChrome();
mark(Boolean(chrome), "Chrome for Testing", chrome || "missing (run: npm run app)");
mark(existsSync(APP), "Mac App", existsSync(APP) ? APP : "not built yet (run: npm run app)");
mark(existsSync(UPSCALER), "Free Mac Upscaler", existsSync(UPSCALER) ? UPSCALER : "optional, not built yet (needs Xcode Command Line Tools)");

const svc = await serviceStatus();
mark(svc.installed, "Background Service", svc.installed ? svc.plist : "not installed (optional: npm run service:install)");
mark(svc.running, "Helper API", svc.running ? `http://127.0.0.1:${svc.port} (${svc.serviceMode ? "background service" : "app session"})` : `stopped on port ${svc.port}`);

const cfg = readConfig(HOME);
mark(true, "Default Google Account", cfg.googleAccount || "Flow's default signed-in account (optional: npm run config -- set googleAccount you@example.com)");

const savedKeys = Object.entries(PROVIDERS)
  .map(([id, p]) => ({ id, name: p.label.split(" (")[0], ...keyInfo(id) }))
  .filter((k) => k.saved);
mark(
  savedKeys.length > 0,
  "API Keys",
  savedKeys.length
    ? savedKeys.map((k) => `${k.name} (...${k.last4})`).join(", ")
    : "none saved yet (add in Flow Settings > API keys, or run: npm run keys -- set openrouter)",
);

mark(Boolean(FLOW_MCP), "Google Flow MCP Engine", FLOW_MCP || "optional, not installed yet (run: npm run setup:mcp)");
const robotProfile = process.env.FLOW_ROBOT_PROFILE ?? join(homedir(), ".flow-mcp", "robot-profile");
mark(existsSync(robotProfile), "Headless Robot Profile", existsSync(robotProfile) ? robotProfile : "not signed in yet (optional: npm run robot:login)");

const phonePort = Number(process.env.FLOWPLUS_PHONE_PORT ?? 8913);
mark(true, "Phone Remote Page", `http://127.0.0.1:${phonePort}${hasCmd("tailscale") ? " (Tailscale installed: tailscale serve --bg --https=8465 http://127.0.0.1:" + phonePort + ")" : " (install Tailscale for private phone access)"}`);
