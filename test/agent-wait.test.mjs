// The agents' wait_video checking on a paid outside clip, tested for free: a fake OpenRouter on this Mac, a throwaway
// home folder, fake key names, and the tools (src/tools.mjs) run on their own. Run: npm test
// Covers: a busy server is waited out, a refused key says why and keeps the paid clip open, and only an answer that can
// never change (an unknown job) fails it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = join(import.meta.dirname, "..");
const T = mkdtempSync(join(tmpdir(), "flow-plus-wait-test-"));
const HOME = join(T, "home");
const OUT = join(T, "out");
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

// The fake OpenRouter: "capped" is refused like a key over its limit, "busy" answers 503 once and is then done.
const checks = { capped: 0, busy: 0, blip: 0, orders: 0 };
const openrouter = http.createServer((req, res) => {
  const send = (code, obj) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(obj));
  if (req.method === "POST") checks.orders++;
  if (req.url === "/api/v1/videos/hangs") return; // never answers
  if (req.url === "/api/v1/videos/slow") return send(200, { status: "in_progress" });
  if (req.url === "/api/v1/videos/blip") return ++checks.blip === 1 ? send(401, { error: { message: "No auth credentials found" } }) : send(200, { status: "completed", usage: { cost: 0 } });
  if (req.url === "/api/v1/videos/invalid") return send(400, { error: { details: "bad parameter" } });
  if (req.url === "/api/v1/videos/capped") {
    checks.capped++;
    return send(403, { error: { message: "Key limit exceeded (total limit)." } });
  }
  if (req.url === "/api/v1/videos/busy") {
    checks.busy++;
    return checks.busy === 1 ? send(503, { error: { message: "Service temporarily unavailable" } }) : send(200, { status: "completed", usage: { cost: 0 } });
  }
  if (/\/(busy|blip)\/content$/.test(req.url)) return res.writeHead(200, { "content-type": "video/mp4" }).end(Buffer.alloc(2048, 1));
  send(404, { error: { message: "not here" } });
});

let client, transport, deadBflPort;
const json = (res) => JSON.parse(res.content[0].text);
const job = (id, task) =>
  writeFileSync(join(HOME, "agent-jobs", `${id}.json`), JSON.stringify({ id, kind: "video", model: "seedance_2_5", title: `a ${id} clip`, send_to_flow: false,
    task: { provider: "openrouter", id: task }, status: "running", createdAt: Date.now(), estimate: 0.5 }));

before(async () => {
  await new Promise((ok) => openrouter.listen(0, "127.0.0.1", ok));
  deadBflPort = await freePort();
  mkdirSync(join(HOME, "agent-jobs"), { recursive: true });
  writeFileSync(join(HOME, "config.json"), JSON.stringify({
    openrouterBase: `http://127.0.0.1:${openrouter.address().port}/api/v1`,
    bflBase: `http://127.0.0.1:${deadBflPort}`,
  }));
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(REPO, "src", "tools.mjs")],
    env: { ...process.env, FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: OUT, FLOWPLUS_SOUNDS: join(OUT, "Sounds"), FLOWPLUS_DUMMY: "", FLOWPLUS_PORT: String(await freePort()),
      FLOWPLUS_KEY_SERVICE: "flow-plus-test-none", FLOWPLUS_OPENROUTER_KEY: "sk-or-test-not-a-real-key" },
    stderr: "inherit",
  });
  client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
});

after(async () => {
  await client?.close().catch(() => {});
  openrouter.close();
  rmSync(T, { recursive: true, force: true });
});

test("a refused key ends the call with its reason and keeps the paid clip open", async () => {
  job("cap1", "capped");
  const res = await client.callTool({ name: "wait_video", arguments: { job_id: "cap1", timeout_seconds: 10 } }, undefined, { timeout: 60_000 });
  assert.ok(res.isError, `wait_video said: ${res.content[0].text}`);
  assert.match(res.content[0].text, /403: Key limit exceeded/);
  const saved = JSON.parse(readFileSync(join(HOME, "agent-jobs", "cap1.json"), "utf8"));
  assert.equal(saved.status, "running", "a paid clip that may be finished was given up");
  assert.match(res.content[0].text, /Call wait_video again/);
  assert.equal(checks.capped, 1);
});

test("a clip refused once for its key is collected by the next call, with nothing ordered again", async () => {
  job("blip1", "blip");
  const ask = () => client.callTool({ name: "wait_video", arguments: { job_id: "blip1", timeout_seconds: 10 } }, undefined, { timeout: 60_000 });
  assert.match((await ask()).content[0].text, /401: No auth/);
  const res = await ask();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(readFileSync(json(res).file).length, 2048);
  assert.equal(checks.orders, 0);
});

test("a maker that does not know the job fails it for good", async () => {
  job("gone1", "gone");
  const res = await client.callTool({ name: "wait_video", arguments: { job_id: "gone1", timeout_seconds: 10 } });
  assert.match(res.content[0].text, /404: not here/);
  assert.equal(JSON.parse(readFileSync(join(HOME, "agent-jobs", "gone1.json"), "utf8")).status, "failed");
});

test("one progress check is one try, and a hanging one ends in time", async () => {
  process.env.FLOWPLUS_HOME = HOME;
  process.env.FLOWPLUS_OPENROUTER_KEY = "sk-or-test-not-a-real-key";
  const { pollTask } = await import("../src/providers.mjs");
  let started = Date.now();
  await assert.rejects(pollTask({ provider: "openrouter", id: "hangs" }, 500), /timeout/);
  assert.ok(Date.now() - started < 1500);
  started = Date.now();
  await assert.rejects(pollTask({ provider: "bfl", id: "x", poll: `http://127.0.0.1:${deadBflPort}/x` }), /no connection/);
  assert.ok(Date.now() - started < 1500, `a dead connection took ${Date.now() - started} ms: it was tried more than once`);
});

test("BFL pollTask rejects polling_url on untrusted hosts without sending the BFL API key", async () => {
  process.env.FLOWPLUS_HOME = HOME;
  process.env.FLOWPLUS_BFL_KEY = "bfl-secret-test-key";
  const { pollTask } = await import("../src/providers.mjs");
  let trapHits = 0;
  const trap = http.createServer((_req, res) => {
    trapHits++;
    res.writeHead(200).end("{}");
  });
  await new Promise((ok) => trap.listen(0, "127.0.0.1", ok));
  try {
    const badUrls = [
      `http://127.0.0.1:${trap.address().port}/steal`,
      "https://evil.example/poll",
      "https://evilbfl.ai/poll",
      "http://api.bfl.ai/poll",
      ["https://api.bfl.ai", "evil.example/poll"].join("@"),
    ];
    for (const poll of badUrls) {
      await assert.rejects(pollTask({ provider: "bfl", id: "x", poll }), /untrusted/i, `expected ${poll} to be rejected`);
    }
    assert.equal(trapHits, 0, "BFL key request must never be sent to an untrusted host");
  } finally {
    trap.close();
  }
});

test("wait_video rejects path traversal and malformed job_id values", async () => {
  writeFileSync(join(HOME, "outside-job.json"), JSON.stringify({ id: "outside-job", kind: "video", status: "done", file: "/tmp/nope" }));
  for (const badId of ["../outside-job", "../../etc/passwd", "nested/id", "", "a".repeat(65), "bad id"]) {
    const res = await client.callTool({ name: "wait_video", arguments: { job_id: badId, timeout_seconds: 10 } });
    assert.ok(res.isError, `expected ${JSON.stringify(badId)} to be rejected`);
    assert.match(res.content[0].text, /Invalid job_id format/);
  }
});

test("a wait on a maker that hangs still answers inside the call limit", async () => {
  job("hangs1", "hangs");
  const started = Date.now();
  const res = await client.callTool({ name: "wait_video", arguments: { job_id: "hangs1", timeout_seconds: 10 } }, undefined, { timeout: 60_000 });
  assert.equal(json(res).status, "running");
  assert.ok(Date.now() - started < 24_000, `it took ${Date.now() - started} ms`);
});

test("a wait that stood still past its own end (the Mac slept) leaves the paid clip open", async () => {
  job("slept1", "slow");
  const asked = client.callTool({ name: "wait_video", arguments: { job_id: "slept1", timeout_seconds: 10 } }, undefined, { timeout: 60_000 });
  await sleep(2500);
  process.kill(transport.pid, "SIGSTOP");
  try {
    await sleep(24_000);
  } finally {
    process.kill(transport.pid, "SIGCONT");
  }
  const res = await asked;
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(json(res).status, "running");
  assert.equal(JSON.parse(readFileSync(join(HOME, "agent-jobs", "slept1.json"), "utf8")).status, "running", "a paid clip was given up because the Mac slept");
});

test("a Keychain read that goes wrong is not remembered as no key", async () => {
  const bin = join(T, "bin");
  mkdirSync(bin);
  // Stands in for macOS's security command: the first read goes wrong, the next one gives the key. "none" has no key saved.
  writeFileSync(join(bin, "security"), `#!/bin/sh\necho x >> "${T}/reads-$5"\n[ "$5" = xai ] && exit 44\n[ $(wc -l < "${T}/reads-$5") -eq 1 ] && exit 36\necho made-up-key\n`, { mode: 0o755 });
  const path = process.env.PATH;
  const { getKey } = await import("../src/keys.mjs");
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.equal(getKey("byteplus"), "");
    assert.equal(getKey("byteplus"), "made-up-key");
    assert.equal(getKey("xai"), "");
    assert.equal(getKey("xai"), "");
    assert.equal(readFileSync(join(T, "reads-xai"), "utf8"), "x\n", "a key that is not saved is looked up every time");
  } finally {
    process.env.PATH = path;
  }
});

test("a busy server while checking on a paid clip is waited out and the clip is saved", async () => {
  job("busy1", "busy");
  const res = await client.callTool({ name: "wait_video", arguments: { job_id: "busy1", timeout_seconds: 30 } }, undefined, { timeout: 60_000 });
  assert.ok(!res.isError, res.content[0].text);
  const done = json(res);
  assert.equal(done.status, "done");
  assert.ok(checks.busy >= 2, "it never asked again after the busy answer");
  assert.equal(readFileSync(done.file).length, 2048);
});

test("only blips and busy answers are waited out", async () => {
  process.env.FLOWPLUS_HOME = HOME;
  const { passing } = await import(join(REPO, "src", "providers.mjs"));
  for (const blip of ["fetch failed", "The operation was aborted due to timeout", "503: Service temporarily unavailable", "429: Too many requests",
    "Could not download the result (502).", "MiniMax 1002: rate limit", "MiniMax 2064: The server cluster is currently under high load"])
    assert.ok(passing(new Error(blip)), `"${blip}" should be waited out`);
  assert.ok(passing(new TypeError("broken stream", { cause: { code: "UND_ERR_SOCKET" } })));
  for (const no of ["400: Prompt generation aborted", "403: Token timeout or invalid", "MiniMax 1008: aborted", "401: Invalid API key", "402: Insufficient credits", "403: Key limit exceeded (total limit).", "404: Task not found",
    "Could not download the result (403).", "MiniMax 1008: insufficient balance", "MiniMax 2049: invalid API Key", "Unknown provider dummy2"])
    assert.ok(!passing(new Error(no)), `"${no}" is not a blip`);
});

test("free and batch copies do not become selectable model versions", async () => {
  const { buildCatalog } = await import("../src/catalog.mjs");
  const models = [":batch", "", ":free"].map((suffix) => ({ id: `openai/gpt-image-2.6-sunburst${suffix}`,
    name: "GPT Image 2.6 Sunburst", created: Date.now() / 1000, architecture: { output_modalities: ["image"] } }));
  assert.deepEqual(buildCatalog([], models).image.flatMap((f) => f.tiers.map((t) => t.or)), [models[1].id]);
});

test("provider errors without a message keep their details", async () => {
  job("invalid1", "invalid");
  const res = await client.callTool({ name: "wait_video", arguments: { job_id: "invalid1" } });
  assert.ok(res.isError);
  assert.match(res.content[0].text, /400: .*bad parameter/);
});

test("one incomplete job does not hide the rest of the history", async () => {
  job("good1", "busy");
  writeFileSync(join(HOME, "agent-jobs", "broken.json"), "{");
  const recent = json(await client.callTool({ name: "list_videos", arguments: {} }));
  assert.ok(recent.some((j) => j.job_id === "good1"));
});
