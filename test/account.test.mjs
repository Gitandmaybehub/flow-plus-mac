// The Google account Flow Plus opens Flow on (src/account.mjs). Run: npm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { googleAccount, saveGoogleAccount, videoUploadPath, withAccount } from "../src/account.mjs";

const home = mkdtempSync(join(tmpdir(), "flow-plus-account-test-"));
const config = (value) => writeFileSync(join(home, "config.json"), JSON.stringify(value));
afterEach(() => {
  delete process.env.FLOWPLUS_GOOGLE_ACCOUNT;
  rmSync(join(home, "config.json"), { force: true });
});

test("the account comes from config.json, and the setting overrides it", () => {
  assert.equal(googleAccount(home), "", "no config: Flow's own default");
  config({ googleAccount: " someone@example.com " });
  assert.equal(googleAccount(home), "someone@example.com");
  process.env.FLOWPLUS_GOOGLE_ACCOUNT = "other@example.com";
  assert.equal(googleAccount(home), "other@example.com");
  process.env.FLOWPLUS_GOOGLE_ACCOUNT = "";
  assert.equal(googleAccount(home), "", "an empty setting turns it off");
});

test("saveGoogleAccount validates, saves, and clears googleAccount", () => {
  assert.equal(saveGoogleAccount(home, "not-an-email").ok, false);
  assert.equal(googleAccount(home), "");
  const saved = saveGoogleAccount(home, "someone@example.com");
  assert.equal(saved.ok, true);
  assert.equal(googleAccount(home), "someone@example.com");
  const cleared = saveGoogleAccount(home, "");
  assert.equal(cleared.ok, true);
  assert.equal(googleAccount(home), "");
});

test("anything that is not an email address is ignored", () => {
  for (const bad of ["not an email", "a@b", 'x@example.com" --flag', 42, null]) {
    config({ googleAccount: bad });
    assert.equal(googleAccount(home), "", String(bad));
  }
  writeFileSync(join(home, "config.json"), "{ broken");
  assert.equal(googleAccount(home), "");
});

test("Flow addresses get the account, unless they already name one", () => {
  const a = "someone@example.com";
  assert.equal(withAccount("https://flow.google.com/?hl=en", a), "https://flow.google.com/?hl=en&authuser=someone%40example.com");
  assert.equal(withAccount("https://flow.google.com/u/1/project/x?hl=en", a), "https://flow.google.com/u/1/project/x?hl=en");
  assert.equal(withAccount("https://flow.google.com/?authuser=1", a), "https://flow.google.com/?authuser=1");
  assert.equal(withAccount("https://flow.google.com/?hl=en", ""), "https://flow.google.com/?hl=en");
});

test("a clip upload names the account the page is on", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const path = "/upload/v1/flow/upload/video/" + id;
  assert.equal(videoUploadPath(id, "https://flow.google.com/project/" + id + "?hl=en"), path, "first account: no mark");
  assert.equal(videoUploadPath(id, "https://flow.google.com/u/1/project/" + id + "?hl=en"), path + "?authuser=1");
  assert.equal(videoUploadPath(id, "https://flow.google.com/u/2"), path + "?authuser=2");
  assert.equal(videoUploadPath(id, "https://flow.google.com/u/12x/"), path, "not an account path");
});

test("the hidden robot opens Flow on the set account and optional robotProjectUrl", { skip: process.platform !== "darwin" && "the launcher needs a Mac" }, () => {
  const mac = join(home, ".flow-plus/chrome/Google Chrome for Testing.app/Contents/MacOS");
  mkdirSync(mac, { recursive: true });
  const chrome = join(mac, "Google Chrome for Testing");
  writeFileSync(chrome, '#!/bin/bash\nprintf "%s\\n" "$@"\n'); // echoes the flags it was started with
  chmodSync(chrome, 0o755);
  const opened = (extraArgs = []) => {
    const env = { PATH: process.env.PATH, HOME: home, FLOWPLUS_HOME: home, FLOWPLUS_CHROME: chrome };
    const args = execFileSync(join(import.meta.dirname, "..", "app", "flow-robot-chrome"), ["--remote-debugging-port=9999", ...extraArgs], { env, encoding: "utf8" }).trim().split("\n");
    return { args, url: new URL(args.at(-1)) };
  };
  config({ googleAccount: "someone@example.com" });
  const first = opened();
  assert.ok(first.args.includes("--headless=new"), "headless by default");
  assert.ok(first.args.includes("--remote-debugging-port=9999"));
  assert.equal(first.url.origin, "https://flow.google.com");
  assert.equal(first.url.pathname, "/");
  assert.equal(first.url.searchParams.get("hl"), "en");
  assert.equal(first.url.searchParams.get("authuser"), "someone@example.com");

  config({ googleAccount: "someone@example.com", robotProjectUrl: "https://flow.google.com/project/11111111-1111-4111-8111-111111111111" });
  const withProj = opened();
  assert.equal(withProj.url.pathname, "/project/11111111-1111-4111-8111-111111111111");
  assert.equal(withProj.url.searchParams.get("authuser"), "someone@example.com");

  const vis = opened(["--visible"]);
  assert.ok(!vis.args.includes("--headless=new"), "--visible omits headless flag for sign-in");

  config({ googleAccount: 'x@example.com" --flag' });
  assert.equal(opened().url.searchParams.has("authuser"), false, "not an email address: left out");
  rmSync(join(home, "config.json"), { force: true });
  assert.equal(opened().url.searchParams.has("authuser"), false, "no setting: Flow's own default");
});
