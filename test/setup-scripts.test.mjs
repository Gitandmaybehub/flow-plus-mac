// Tests for the open-source setup, config, service, MCP config, and doctor scripts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readConfig, setSetting, unsetSetting, validateSetting } from "../scripts/config.mjs";
import { buildPlist, plistPath } from "../scripts/service.mjs";

const REPO = join(import.meta.dirname, "..");
const TMP = mkdtempSync(join(tmpdir(), "flow-plus-scripts-test-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

test("config script validates, saves, and removes user settings", () => {
  const home = join(TMP, "cfg");
  assert.deepEqual(readConfig(home), {});
  setSetting("googleAccount", "user@example.com", home);
  setSetting("agentProject", "My Agents", home);
  setSetting("robotProjectUrl", "https://flow.google.com/project/11111111-1111-4111-8111-111111111111/", home);
  setSetting("newModelDays", "21", home);
  setSetting("keepModels", "wan_3_0, seedance_2_5", home);

  assert.deepEqual(readConfig(home), {
    googleAccount: "user@example.com",
    agentProject: "My Agents",
    robotProjectUrl: "https://flow.google.com/project/11111111-1111-4111-8111-111111111111",
    newModelDays: 21,
    keepModels: ["wan_3_0", "seedance_2_5"],
  });

  unsetSetting("googleAccount", home);
  assert.equal(readConfig(home).googleAccount, undefined);

  assert.throws(() => validateSetting("googleAccount", "not-an-email"));
  assert.throws(() => validateSetting("robotProjectUrl", "https://example.com/project/123"));
  assert.throws(() => validateSetting("newModelDays", "999"));
  assert.throws(() => validateSetting("unknownKey", "x"));
});

test("service plist builder uses the current user's paths with no hardcoded home directory", () => {
  const xml = buildPlist({
    repo: "/Users/example/flow-plus",
    node: "/opt/homebrew/bin/node",
    dataDir: "/Users/example/.flow-plus",
    label: "com.flowplus.app",
  });
  assert.match(xml, /<string>com\.flowplus\.app<\/string>/);
  assert.match(xml, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(xml, /<string>\/Users\/example\/flow-plus\/src\/bridge\.mjs<\/string>/);
  assert.match(xml, /<string>\/Users\/example\/\.flow-plus\/bridge\.out<\/string>/);
  assert.equal(plistPath("/Users/example", "com.flowplus.app"), "/Users/example/Library/LaunchAgents/com.flowplus.app.plist");
});

test("mcp-config prints valid JSON with the real checkout path", () => {
  const out = execFileSync(process.execPath, [join(REPO, "scripts", "mcp-config.mjs")], { encoding: "utf8" });
  assert.ok(out.includes(join(REPO, "src", "mcp.mjs")));
  assert.ok(out.includes("claude mcp add flow-plus"));
  assert.ok(out.includes("codex mcp add flow-plus"));
});

test("doctor runs cleanly in an isolated environment", () => {
  const out = execFileSync(process.execPath, [join(REPO, "scripts", "doctor.mjs")], {
    encoding: "utf8",
    env: { ...process.env, FLOWPLUS_HOME: join(TMP, "doc-home"), FLOWPLUS_KEY_SERVICE: "flow-plus-test-missing", FLOWPLUS_PORT: "1" },
  });
  assert.match(out, /Flow Plus Doctor/);
  assert.match(out, /API Keys:/);
  assert.match(out, /Default Google Account:/);
  assert.match(out, /Phone Remote Page:/);
});

test("config.example.json is valid JSON", () => {
  const file = join(REPO, "config.example.json");
  assert.ok(existsSync(file));
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.googleAccount, "");
  assert.equal(parsed.agentProject, "AI agents");
});
