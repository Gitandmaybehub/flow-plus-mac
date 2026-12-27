#!/usr/bin/env node
// Read or update ~/.flow-plus/config.json without editing JSON by hand.
//   node scripts/config.mjs
//   node scripts/config.mjs set googleAccount you@example.com
//   node scripts/config.mjs unset googleAccount
//   node scripts/config.mjs set agentProject "AI agents"
//   node scripts/config.mjs set robotProjectUrl https://flow.google.com/project/<uuid>
//   node scripts/config.mjs set newModelDays 14
//   node scripts/config.mjs set keepModels flux_3_1_image,wan_3_0,seedance_2_5
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const FLOW_PROJECT = /^https:\/\/flow\.google\.com\/(?:u\/\d+\/)?project\/[0-9a-f-]{36}\/?$/i;

export const configPath = (home = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus")) => join(home, "config.json");

export function readConfig(home) {
  try {
    const data = JSON.parse(readFileSync(configPath(home), "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function writeConfig(next, home) {
  const file = configPath(home);
  mkdirSync(join(file, ".."), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(part, file);
  return file;
}

export function validateSetting(key, raw) {
  const val = String(raw ?? "").trim();
  if (key === "googleAccount") {
    if (!val) return "";
    if (!EMAIL.test(val)) throw new Error("googleAccount must be a valid email address (for example: you@example.com).");
    return val;
  }
  if (key === "agentProject") {
    if (!val) throw new Error("agentProject cannot be empty.");
    return val;
  }
  if (key === "robotProjectUrl") {
    if (!val) return "";
    if (!FLOW_PROJECT.test(val)) throw new Error("robotProjectUrl must look like https://flow.google.com/project/<project-id>.");
    return val.replace(/\/$/, "");
  }
  if (key === "newModelDays") {
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || n > 365) throw new Error("newModelDays must be a whole number between 0 and 365.");
    return n;
  }
  if (key === "keepModels") {
    return val ? val.split(",").map((s) => s.trim()).filter(Boolean) : [];
  }
  throw new Error(`Unknown setting "${key}". Allowed: googleAccount, agentProject, robotProjectUrl, newModelDays, keepModels.`);
}

export function setSetting(key, raw, home) {
  const value = validateSetting(key, raw);
  const cfg = readConfig(home);
  if (value === "") delete cfg[key];
  else cfg[key] = value;
  writeConfig(cfg, home);
  return cfg;
}

export function unsetSetting(key, home) {
  const cfg = readConfig(home);
  delete cfg[key];
  writeConfig(cfg, home);
  return cfg;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, key, ...rest] = process.argv.slice(2);
  try {
    if (!cmd || cmd === "show") {
      const file = configPath();
      const cfg = readConfig();
      console.log(`Config file: ${file}${existsSync(file) ? "" : " (not created yet)"}`);
      console.log(`  googleAccount:   ${cfg.googleAccount || "(Flow's default signed-in account)"}`);
      console.log(`  agentProject:    ${cfg.agentProject || "AI agents"}`);
      console.log(`  robotProjectUrl: ${cfg.robotProjectUrl || "(Flow home page)"}`);
      console.log(`  newModelDays:    ${cfg.newModelDays ?? 14}`);
      console.log(`  keepModels:      ${(cfg.keepModels ?? ["flux_3_1_image", "wan_3_0", "seedance_2_5"]).join(", ")}`);
    } else if (cmd === "set" && key) {
      const cfg = setSetting(key, rest.join(" "));
      console.log(`Saved ${key} in ${configPath()}.`);
      console.log(JSON.stringify(cfg, null, 2));
    } else if (cmd === "unset" && key) {
      const cfg = unsetSetting(key);
      console.log(`Removed ${key} from ${configPath()}.`);
      console.log(JSON.stringify(cfg, null, 2));
    } else {
      console.error("Usage:\n  npm run config\n  npm run config -- set <key> <value>\n  npm run config -- unset <key>");
      process.exit(1);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
