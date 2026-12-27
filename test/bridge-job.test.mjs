// The Flow Plus helper (src/bridge.mjs) finishing a clip it already paid for, tested for free and far from the real
// one: a fake OpenRouter on this Mac, a throwaway home folder, fake key names, other ports, and no Chrome. Run: npm test
// Covers: a short internet drop or a busy server while the helper checks on a clip does not throw the paid clip away,
// and only programs on this Mac and the phone page itself reach the helper.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const REPO = join(import.meta.dirname, "..");
const T = mkdtempSync(join(tmpdir(), "flow-plus-bridge-test-"));
const HOME = join(T, "home");
const OUT = join(T, "out");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

// The fake OpenRouter: takes one clip, answers the first progress check with a 503 like a busy server, the second with a 401
// like a key the Keychain did not give for a moment, then says done.
// Two clips ordered 40 minutes ago: "late" is done but the first check and four downloads find a busy server, "stuck" is never done.
// Two finished clips whose download is refused: "expired link" gives a busy server, a 401, a link that ran out (403, a new link
// comes with every progress check) and then the clip, "gone" is refused every time.
const fake = { started: 0, checks: 0, downloads: 0, late: 0, lateDownloads: 0, links: 0, linkDownloads: [], gone: 0 };
const openrouter = http.createServer((req, res) => {
  const send = (code, obj) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(obj));
  if (req.method === "POST" && req.url === "/api/v1/videos") {
    fake.started++;
    return send(200, { id: "clip-1" });
  }
  if (req.method === "GET" && req.url === "/api/v1/videos/clip-1") {
    fake.checks++;
    if (fake.checks === 2) return send(401, { error: { message: "No auth credentials found" } });
    return fake.checks === 1 ? send(503, { error: { message: "Service temporarily unavailable" } }) : send(200, { status: "completed", usage: { cost: 0 } });
  }
  if (req.url === "/api/v1/videos/late") return ++fake.late === 1 ? send(503, { error: { message: "Service temporarily unavailable" } }) : send(200, { status: "completed", usage: { cost: 0 } });
  if (req.url === "/api/v1/videos/late/content" && ++fake.lateDownloads <= 4) return send(502, { error: { message: "bad gateway" } });
  if (req.url === "/api/v1/videos/late/content") return res.writeHead(200, { "content-type": "video/mp4" }).end(Buffer.alloc(2048, 1));
  if (req.url === "/api/v1/videos/link") return send(200, { status: "Ready", result: { sample: `http://127.0.0.1:${openrouter.address().port}/api/v1/files/${++fake.links}` } });
  if (req.url.startsWith("/api/v1/files/")) {
    fake.linkDownloads.push(Number(req.url.split("/").pop()));
    const code = [502, 401, 403][fake.linkDownloads.length - 1];
    return code ? send(code, { error: { message: "no" } }) : res.writeHead(200, { "content-type": "video/mp4" }).end(Buffer.alloc(2048, 1));
  }
  if (req.url === "/api/v1/videos/gone") return send(200, { status: "completed", usage: { cost: 0 } });
  if (req.url === "/api/v1/videos/gone/content") return fake.gone++, send(403, { error: { message: "no" } });
  if (req.url === "/api/v1/videos/stuck") return send(200, { status: "in_progress" });
  if (req.method === "GET" && req.url === "/api/v1/videos/clip-1/content") {
    if (++fake.downloads === 1) {
      res.writeHead(200, { "content-length": 2048 });
      res.write(Buffer.alloc(100));
      return setTimeout(() => res.destroy(), 50);
    }
    return res.writeHead(200, { "content-type": "video/mp4" }).end(Buffer.alloc(2048, 1));
  }
  send(404, { error: { message: "not here" } });
});

let helper, phone, api;
before(async () => {
  await new Promise((ok) => openrouter.listen(0, "127.0.0.1", ok));
  mkdirSync(HOME, { recursive: true });
  const seedance = { type: "video", id: "seedance_2_5", name: "Seedance 2.5", short: "Seedance", maker: "bytedance", created: 0, tiers: [{ tier: "", label: "Standard", or: "bytedance/seedance-2.5",
    resolutions: ["480p", "720p"], aspects: ["16:9", "9:16"], durations: [4, 5], frames: [], audio: true, seed: true, skus: { duration_seconds_720p: "0.01" } }] };
  // A fresh model list, so the helper never reads OpenRouter's real lists.
  writeFileSync(join(HOME, "catalog.json"), JSON.stringify({ updated: Date.now(), source: "test", video: [seedance], image: [], speech: [], music: [] }));
  writeFileSync(join(HOME, "config.json"), JSON.stringify({
    openrouterBase: `http://127.0.0.1:${openrouter.address().port}/api/v1`,
    bflBase: `http://127.0.0.1:${openrouter.address().port}`,
  }));
  const file = join(HOME, "original.mp4");
  writeFileSync(file, Buffer.alloc(2048));
  writeFileSync(join(HOME, "jobs.json"), JSON.stringify([{ mediaId: "saved", file, status: "uploading", cost: 0.25,
    task: { provider: "openrouter", id: "expired" }, createdAt: Date.now() - 3600_000 },
    ...["late", "stuck", "gone", "link"].map((id) => ({ mediaId: id, title: id, prompt: id, family: "seedance_2_5", status: "running", // "link" is with a maker whose links run out (FLUX), the others are with OpenRouter, whose link stays the same.
      task: id === "link" ? { provider: "bfl", id, poll: `http://127.0.0.1:${openrouter.address().port}/api/v1/videos/link` } : { provider: "openrouter", id }, createdAt: Date.now() - 40 * 60_000 })),
    { mediaId: "in-flow", file, status: "uploading", task: { provider: "openrouter", id: "expired" }, projectId: "p", inFlow: { mediaId: "flow-clip", workflowId: "w" }, createdAt: Date.now() }]));
  phone = await freePort();
  api = await freePort();
  helper = spawn(process.execPath, [join(REPO, "src", "bridge.mjs")], {
    env: { ...process.env, FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: OUT, FLOWPLUS_SOUNDS: join(OUT, "Sounds"), FLOWPLUS_ATTACH_TEST: "1", FLOWPLUS_SERVICE: "1", FLOWPLUS_NO_LAUNCH: "1", FLOWPLUS_CONFIRM_MS: "10", FLOWPLUS_AGAIN_MS: "100",
      FLOWPLUS_PORT: String(api), FLOWPLUS_PHONE_PORT: String(phone), FLOWPLUS_CDP_PORT: String(await freePort()),
      FLOWPLUS_KEY_SERVICE: "flow-plus-test-none", FLOWPLUS_OPENROUTER_KEY: "sk-or-test-not-a-real-key", FLOWPLUS_DUMMY: "" },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${phone}/api/clips`).then((r) => r.ok, () => false)) return;
    await sleep(100);
  }
  assert.fail("the helper's phone page did not start");
});

after(async () => {
  helper?.kill();
  openrouter.close();
  await sleep(200);
  rmSync(T, { recursive: true, force: true });
});

test("a busy server while the helper checks on a paid clip does not throw the clip away", async () => {
  const origin = `http://127.0.0.1:${phone}`;
  const made = await fetch(`${origin}/api/make`, { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ model: "seedance_2_5", prompt: "a clean black car", length: 4, size: "720p", shape: "16:9" }) }).then((r) => r.json());
  assert.ok(made.ok, made.message);
  let clip;
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(500)) {
    clip = (await fetch(`${origin}/api/clips`).then((r) => r.json())).clips.find((c) => c.id === made.clip.id);
    if (clip?.status !== "making") break;
  }
  assert.equal(fake.started, 1, "the paid clip was started more than once");
  assert.ok(fake.checks >= 3, "the helper did not ask again after the busy answer and the refused key");
  assert.equal(fake.downloads, 2);
  assert.equal(clip?.bytes, 2048);
  assert.equal(clip?.status, "done", `the clip ended as ${clip?.status}: ${clip?.error}`);
});

// A raw request, so the Host header can be set the way a renamed web page would send it (fetch does not allow that).
const raw = (path, headers, body = "", port = api) =>
  new Promise((ok, fail) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => ok({ status: res.statusCode, text }));
    });
    req.on("error", fail);
    req.end(body);
  });

test("the helper's own API answers programs on this Mac and refuses web pages", async () => {
  // The agents' tools (Node) and the app launcher (curl) send no Origin.
  assert.equal((await fetch(`http://127.0.0.1:${api}/health`)).status, 200);
  assert.equal((await raw("/health", { host: `localhost:${api}` })).status, 200);
  const upload = JSON.stringify({ file: join(HOME, "config.json"), title: "x" });
  // A web page in any browser: it always says who it is in Origin.
  const page = await raw("/upload", { host: `127.0.0.1:${api}`, origin: "https://example.com", "content-type": "text/plain" }, upload);
  assert.equal(page.status, 403, `a web page reached /upload: ${page.text}`);
  // A web page that renamed itself to reach this port keeps its own name in Host.
  const renamed = await raw("/jobs", { host: `example.com:${api}` });
  assert.equal(renamed.status, 403, `a renamed web page read /jobs: ${renamed.text}`);
  assert.equal((await raw("/open", { host: `127.0.0.1:${api}`, origin: "null" }, "{}")).status, 403);
});

test("startHttp enforces a 1 MB request body limit and enforces 0700 on HOME", async () => {
  assert.equal(statSync(HOME).mode & 0o777, 0o700, "HOME directory must have 0700 permissions");
  const over = "a".repeat(1024 * 1024 + 64);
  const resWithLen = await raw("/open", { host: `127.0.0.1:${api}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(over)) }, over);
  assert.equal(resWithLen.status, 413, `expected 413 with Content-Length, got ${resWithLen.status}: ${resWithLen.text}`);
  const resChunked = await new Promise((ok, fail) => {
    const req = http.request({ host: "127.0.0.1", port: api, path: "/open", method: "POST", headers: { host: `127.0.0.1:${api}`, "transfer-encoding": "chunked" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => ok({ status: res.statusCode, text }));
    });
    req.on("error", fail);
    req.write("b".repeat(600 * 1024));
    req.end("b".repeat(600 * 1024));
  });
  assert.equal(resChunked.status, 413, `expected 413 for chunked body, got ${resChunked.status}: ${resChunked.text}`);
  assert.equal((await fetch(`http://127.0.0.1:${api}/health`)).status, 200);
});

test("the phone page answers this Mac and the Tailscale phone link, and refuses a renamed web page", async () => {
  // This Mac, and the iPhone through Tailscale serve (it keeps the tailnet name as Host).
  assert.equal((await raw("/api/clips", { host: `127.0.0.1:${phone}` }, "", phone)).status, 200);
  const tailnet = "my-mac.tail0000.ts.net:8465";
  const fromPhone = await raw("/api/make", { host: tailnet, origin: `https://${tailnet}`, "content-type": "application/json" }, "{}", phone);
  assert.equal(fromPhone.status, 200, fromPhone.text); // let in: it is refused only for having no model picked
  assert.match(fromPhone.text, /Pick a video model/);
  // Tailscale Serve forwarding with a valid ts.net x-forwarded-host still works.
  const forwardedGood = await raw("/api/make", { host: `127.0.0.1:${phone}`, "x-forwarded-host": tailnet, origin: `https://${tailnet}`, "content-type": "application/json" }, "{}", phone);
  assert.equal(forwardedGood.status, 200, forwardedGood.text);
  // A spoofed x-forwarded-host outside PHONE_HOST is refused.
  const forwardedEvil = await raw("/api/make", { host: `127.0.0.1:${phone}`, "x-forwarded-host": "evil.example", origin: "https://evil.example", "content-type": "application/json" }, "{}", phone);
  assert.equal(forwardedEvil.status, 403, `a spoofed x-forwarded-host reached /api/make: ${forwardedEvil.text}`);
  // A web page that renamed itself to reach this port sends its own name as Origin and Host.
  const evil = `evil.example:${phone}`;
  const make = await raw("/api/make", { host: evil, origin: `http://${evil}`, "content-type": "application/json" },
    JSON.stringify({ model: "seedance_2_5", prompt: "x", length: 4, size: "720p", shape: "16:9" }), phone);
  assert.equal(make.status, 403, `a renamed web page reached /api/make: ${make.text}`);
  assert.equal((await raw("/api/state", { host: evil }, "", phone)).status, 403, "a renamed web page read the project list");
  assert.equal((await raw("/api/clips", { host: evil }, "", phone)).status, 403, "a renamed web page read the clip list");
  assert.equal(fake.started, 1, "a refused request started a paid clip");
});

test("a restart keeps a saved clip ready to upload even after its task expires", async () => {
  const jobs = await fetch(`http://127.0.0.1:${api}/jobs`).then((r) => r.json());
  const saved = jobs.find((j) => j.mediaId === "saved");
  assert.equal(saved.status, "uploading");
  assert.equal(saved.cost, 0.25);
});

test("only the maker's own answer says a clip takes too long, not a check that found no answer", async () => {
  let late, stuck;
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(200)) {
    const jobs = await fetch(`http://127.0.0.1:${api}/jobs`).then((r) => r.json());
    [late, stuck] = ["late", "stuck"].map((id) => jobs.find((j) => j.mediaId === id));
    if (late.status !== "running" && stuck.status !== "running") break;
  }
  assert.equal(late.status, "uploading", `the paid clip ended as ${late.status}: ${late.error}`);
  assert.equal(fake.late, 2);
  assert.equal(fake.lateDownloads, 5);
  assert.equal(stuck.status, "failed");
  assert.match(stuck.error, /longer than 25 minutes/);
});

test("a refused download of a finished clip asks the maker for a fresh link, and only gives up when it stays refused", async () => {
  let link, gone;
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
    const jobs = await fetch(`http://127.0.0.1:${api}/jobs`).then((r) => r.json());
    [link, gone] = ["link", "gone"].map((id) => jobs.find((j) => j.mediaId === id));
    if (link.status !== "running" && gone.status !== "running") break;
  }
  assert.equal(link.status, "uploading", `the paid clip ended as ${link.status}: ${link.error}`);
  assert.deepEqual(fake.linkDownloads, [1, 1, 2, 3], "a refused link must be replaced, a busy server keeps its link");
  assert.equal(gone.status, "failed");
  assert.match(gone.error, /Could not download the result \(403\)/);
  assert.equal(fake.gone, 25);
});

test("a clip that Flow already has is finished, not failed, when no Flow Plus window is open to confirm it", async () => {
  let clip;
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200)) {
    clip = (await fetch(`http://127.0.0.1:${api}/jobs`).then((r) => r.json())).find((j) => j.mediaId === "in-flow");
    if (clip.status !== "uploading") break;
  }
  assert.equal(clip.status, "done", clip.error);
  assert.equal(clip.realMediaId, "flow-clip");
});

test("only Flow's own no fails an uploaded clip: no answer and no yes in time do not", async () => {
  const { uploadReady } = await import("../src/flowproto.mjs");
  const answers = (...list) => async () => (list.length > 1 ? list.shift() : list[0]);
  assert.equal(await uploadReady(answers(undefined, 2, 3), 0), true);
  assert.equal(await uploadReady(answers(2), 0), false, "a window that answers but never says ready");
  assert.equal(await uploadReady(async () => { throw new Error("no window"); }, 0), false);
  await assert.rejects(uploadReady(answers(2, 4), 0), /could not process/);
});

test("an invalid upgrade address closes only that connection", async () => {
  await assert.rejects(raw("//[", { connection: "Upgrade", upgrade: "websocket" }, "", phone), { code: "ECONNRESET" });
  assert.equal((await raw("/api/clips", {}, "", phone)).status, 200);
});

test("the phone still lists saved agent clips beside a damaged job", async () => {
  const dir = join(HOME, "agent-jobs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.json"), "{");
  writeFileSync(join(dir, "good.json"), JSON.stringify({ id: "good", file: join(HOME, "original.mp4"), createdAt: Date.now() }));
  const { clips } = await fetch(`http://127.0.0.1:${phone}/api/clips`).then((r) => r.json());
  assert.ok(clips.some((c) => c.id === "agent-good"));
});

test("a video the phone stops loading halfway is closed again on the Mac", async () => {
  writeFileSync(join(HOME, "long.mp4"), Buffer.alloc(30 * 1024 * 1024));
  const dir = join(HOME, "agent-jobs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "long.json"), JSON.stringify({ id: "long", file: join(HOME, "long.mp4"), createdAt: Date.now() }));
  const open = () => {
    if (process.platform === "darwin") return spawnSync("lsof", ["-p", String(helper.pid)], { encoding: "utf8" }).stdout.split("long.mp4").length - 1;
    const fds = `/proc/${helper.pid}/fd`;
    return readdirSync(fds).filter((f) => { try { return readlinkSync(join(fds, f)).endsWith("long.mp4"); } catch { return false; } }).length;
  };
  let most = 0;
  for (let i = 0; i < 3; i++) {
    await new Promise((ok, fail) => {
      const req = http.get(`http://127.0.0.1:${phone}/clip/agent-long.mp4`, (res) => res.once("data", () => (res.pause(), (most = Math.max(most, open())), req.destroy(), ok())));
      req.on("error", fail);
    });
  }
  assert.ok(most > 0, "the test never saw the file open");
  for (const end = Date.now() + 5000; open() && Date.now() < end; ) await sleep(200);
  assert.equal(open(), 0, "files stay open after the phone left");
});
