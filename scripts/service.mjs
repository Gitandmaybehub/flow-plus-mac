#!/usr/bin/env node
// Installs, checks, or removes the macOS LaunchAgent that keeps the Flow Plus helper running in the background
// (so Flow Plus opens immediately and the phone remote page stays available even when the Mac window is closed).
//   node scripts/service.mjs install
//   node scripts/service.mjs uninstall
//   node scripts/service.mjs status
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LABEL = process.env.FLOWPLUS_SERVICE_LABEL ?? "com.flowplus.app";

const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plistPath(home = homedir(), label = LABEL) {
  return join(home, "Library", "LaunchAgents", `${label}.plist`);
}

export function buildPlist({ repo = REPO, node = process.execPath, dataDir = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus"), label = LABEL } = {}) {
  const pathParts = [...new Set([dirname(node), "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])];
  const outLog = join(dataDir, "bridge.out");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(node)}</string>
    <string>${xmlEscape(join(repo, "src", "bridge.mjs"))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FLOWPLUS_SERVICE</key>
    <string>1</string>
    <key>FLOWPLUS_NO_LAUNCH</key>
    <string>1</string>
    <key>PATH</key>
    <string>${xmlEscape(pathParts.join(":"))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(outLog)}</string>
</dict>
</plist>
`;
}

function uid() {
  return typeof process.getuid === "function" ? process.getuid() : 501;
}

function bootout(file) {
  try {
    execFileSync("launchctl", ["bootout", `gui/${uid()}`, file], { stdio: "ignore" });
  } catch {
    try {
      execFileSync("launchctl", ["unload", "-w", file], { stdio: "ignore" });
    } catch {}
  }
}

export function installService() {
  if (process.platform !== "darwin") throw new Error("Background LaunchAgent install is only supported on macOS.");
  const dataDir = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
  mkdirSync(dataDir, { recursive: true });
  const file = plistPath();
  mkdirSync(dirname(file), { recursive: true });
  bootout(file);
  writeFileSync(file, buildPlist({ dataDir }), { mode: 0o644 });
  try {
    execFileSync("launchctl", ["bootstrap", `gui/${uid()}`, file], { stdio: "pipe" });
  } catch {
    execFileSync("launchctl", ["load", "-w", file], { stdio: "pipe" });
  }
  return file;
}

export function uninstallService() {
  const file = plistPath();
  if (process.platform === "darwin" && existsSync(file)) bootout(file);
  rmSync(file, { force: true });
  return file;
}

export async function serviceStatus() {
  const file = plistPath();
  const port = Number(process.env.FLOWPLUS_PORT ?? 8905);
  let health = null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) health = await r.json();
  } catch {}
  return { label: LABEL, installed: existsSync(file), plist: file, running: Boolean(health?.ok), serviceMode: Boolean(health?.service), port };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? "status";
  try {
    if (cmd === "install") {
      const file = installService();
      console.log(`Installed and started background helper: ${file}`);
    } else if (cmd === "uninstall") {
      const file = uninstallService();
      console.log(`Stopped and removed background helper: ${file}`);
    } else if (cmd === "status") {
      const st = await serviceStatus();
      console.log(`LaunchAgent (${st.label}): ${st.installed ? "installed" : "not installed"}`);
      console.log(`Helper API (127.0.0.1:${st.port}): ${st.running ? `running${st.serviceMode ? " (background service)" : " (app session)"}` : "not running"}`);
    } else {
      console.error("Usage: node scripts/service.mjs [install|uninstall|status]");
      process.exit(1);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
