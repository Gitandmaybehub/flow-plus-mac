// Orders that cost money, tested for free: a fake OpenRouter on this Mac, a throwaway home folder and fake key names. Run: npm test
// Covers: an order that never left the Mac is sent again, one that may have arrived never is, one failed picture of
// several does not throw away the paid ones, and a model with no listed price does not look free.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = join(import.meta.dirname, "..");
const T = mkdtempSync(join(tmpdir(), "flow-plus-orders-test-"));
const HOME = join(T, "home");
const orders = [];
let open = 0, mostOpen = 0; // orders the maker is working on right now, and the most at one time
let mode = "good";
const maker = () =>
  http.createServer((req, res) => {
    const send = (code, obj) => res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(obj));
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      orders.push(req.url);
      if (mode === "hangs up") return res.destroy();
      if (mode === "says nothing") return;
      if (mode === "stops halfway") return res.writeHead(200, { "content-type": "application/json" }).write('{"id":');
      if (mode === "second fails") {
        // Answers only when all three orders are there, or after 2 seconds, so a busy Mac cannot change what this proves.
        const nr = orders.length;
        mostOpen = Math.max(mostOpen, ++open);
        const end = Date.now() + 2000;
        const answer = () => {
          if (orders.length < 3 && Date.now() < end) return setTimeout(answer, 20);
          open--;
          if (nr === 2) return send(500, { error: { message: "Internal error" } });
          send(200, { data: [{ b64_json: Buffer.from(`picture ${nr}`).toString("base64"), media_type: "image/png" }], usage: { cost: 0.03 } });
        };
        return answer();
      }
      if (req.url.endsWith("/videos")) return send(200, { id: "clip-1" });
      setTimeout(() => send(200, { data: [{ b64_json: Buffer.from(`picture ${orders.length}`).toString("base64"), media_type: "image/png" }], usage: { cost: 0.03 } }), 400);
    });
  });
const listen = (server, port = 0) => new Promise((ok, no) => server.once("error", no).listen(port, "127.0.0.1", () => ok(server.address().port)));
const close = (server) => new Promise((ok) => (server.closeAllConnections(), server.close(ok)));

let port, server, client, makeImages, createTask, downloadVideo;
before(async () => {
  server = maker();
  port = await listen(server);
  mkdirSync(HOME, { recursive: true });
  const base = { created: 0, maker: "x" };
  const video = (id, durations, skus) => ({ ...base, type: "video", id, name: id, short: id, tiers: [{ tier: "", label: "Standard", or: `x/${id}`, resolutions: ["720p"], aspects: ["16:9"], durations, frames: [], audio: true, skus }] });
  writeFileSync(join(HOME, "catalog.json"), JSON.stringify({ updated: Date.now(), source: "test", speech: [], music: [],
    image: [{ ...base, type: "image", id: "flux_3_1_image", name: "FLUX 3.1 Image", short: "FLUX", tiers: [{ tier: "", label: "Standard", or: "x/flux-3.1", resolutions: [], inputImages: true }] }],
    video: [video("seedance_2_5", [-1, 4, 30], { duration_seconds_720p: "0.1" }), video("brand_new", [4, 8], { per_something_new: "0.2" })] }));
  writeFileSync(join(HOME, "config.json"), JSON.stringify({ openrouterBase: `http://127.0.0.1:${port}/api/v1` }));
  const env = { FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: join(T, "out"), FLOWPLUS_DUMMY: "", FLOWPLUS_PORT: "1", FLOWPLUS_RETRY_MS: "150", FLOWPLUS_ORDER_MS: "3000",
    FLOWPLUS_KEY_SERVICE: "flow-plus-test-none", FLOWPLUS_OPENROUTER_KEY: "sk-or-test-not-a-real-key" };
  Object.assign(process.env, env);
  ({ makeImages, createTask, downloadVideo } = await import("../src/providers.mjs"));
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(REPO, "src", "tools.mjs")], env: { ...process.env, ...env }, stderr: "inherit" }));
});
after(async () => {
  await client?.close().catch(() => {});
  await close(server).catch(() => {});
  rmSync(T, { recursive: true, force: true });
});
const picture = () => makeImages({ family: "flux_3_1_image", route: "openrouter", prompt: "A clean black car", aspect: "1:1" });
const call = (name, args = {}) => client.callTool({ name, arguments: args });
const json = (res) => JSON.parse(res.content[0].text);

test("a short internet drop before the order leaves the Mac does not fail the picture", async () => {
  await close(server);
  orders.length = 0;
  const back = setTimeout(async () => ((server = maker()), await listen(server, port)), 200);
  try {
    const { images } = await picture();
    assert.equal(images.length, 1);
    assert.equal(orders.length, 1, "it was ordered more than once");
  } finally {
    clearTimeout(back);
  }
});

test("with no internet at all it says that nothing was paid", async () => {
  await close(server);
  orders.length = 0;
  await assert.rejects(picture(), /fetch failed: no connection to 127\.0\.0\.1:\d+ \(ECONNREFUSED\)\. Nothing was ordered or paid/);
  server = maker();
  await listen(server, port);
});

test("an order that may have reached the maker is never sent twice", async () => {
  mode = "hangs up";
  orders.length = 0;
  await assert.rejects(picture(), /fetch failed: the connection broke .*may have reached the maker/);
  assert.equal(orders.length, 1);
  mode = "good";
});

test("an order that gets no answer in time says that it may be paid, and is not sent twice", async () => {
  const clip = { family: "brand_new", route: "openrouter", prompt: "A clean black car", seconds: 4, resolution: "720p", aspect: "16:9" };
  for (mode of ["says nothing", "stops halfway"]) {
    orders.length = 0;
    await assert.rejects(createTask(clip), /timeout.*may have reached the maker/, mode);
    assert.equal(orders.length, 1, mode);
  }
  mode = "says nothing";
  const res = await call("generate_video", { model: "brand_new", prompt: "A clean black car", send_to_flow: false });
  mode = "good";
  assert.ok(res.isError);
  assert.match(res.content[0].text, /may have reached the maker/);
  assert.doesNotMatch(res.content[0].text, /refused/);
});

test("one failed picture of three keeps the two that are paid, and all are made at once", async () => {
  mode = "second fails";
  orders.length = 0;
  const res = await call("generate_image", { model: "flux_3_1_image", prompt: "A clean black car", count: 3 });
  mode = "good";
  assert.ok(!res.isError, res.content[0].text);
  const made = json(res);
  assert.equal(made.files.length, 2);
  assert.ok(made.files.every((f) => existsSync(f)));
  assert.equal(made.cost, "$0.060");
  assert.match(made.note, /Made 2 of 3\. The rest failed: 500: Internal error/);
  assert.equal(mostOpen, 3, `only ${mostOpen} of 3 orders were with the maker at the same time`);
});

test("lengths and prices in the model list are real ones", async () => {
  const video = json(await call("list_models", { kind: "video" })).flow_plus.video;
  const of = (id) => video.find((m) => m.id === id);
  assert.equal(of("seedance_2_5").seconds, "4 to 30");
  assert.deepEqual(of("seedance_2_5").dollars_per_second, { "720p": 0.1 });
  assert.match(String(of("brand_new").dollars_per_second["720p"]), /not listed/);
  assert.match(json(await call("generate_video", { model: "brand_new", prompt: "A clean black car", send_to_flow: false })).estimated_cost, /not listed/);
});

test("downloadVideo rejects file:// URLs by default and copies them only with allowLocalFile", async () => {
  const secret = join(T, "secret-local.txt");
  const out = join(T, "copied-video.mp4");
  writeFileSync(secret, "local-secret-bytes");
  await assert.rejects(downloadVideo(`file://${secret}`, out), /file:\/\//);
  assert.equal(existsSync(out), false, "file:// URL should not have been copied by default");
  await downloadVideo(`file://${secret}`, out, { allowLocalFile: true });
  assert.equal(readFileSync(out, "utf8"), "local-secret-bytes");
});

test("downloadVideo rejects non-HTTPS and private or loopback SSRF URLs", async () => {
  const out = join(T, "blocked.mp4");
  const blocked = [
    "http://example.com/clip.mp4",
    "https://127.0.0.1/clip.mp4",
    "https://10.0.0.1/clip.mp4",
    "https://172.16.0.1/clip.mp4",
    `https://${[192, 168, 1, 1].join(".")}/clip.mp4`,
    `https://${[100, 64, 0, 1].join(".")}/clip.mp4`,
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/clip.mp4",
    "https://[fc00::1]/clip.mp4",
    "https://[fe80::1]/clip.mp4",
    "https://[::ffff:127.0.0.1]/clip.mp4",
    "https://localhost/clip.mp4",
    "http://127.0.0.1:1/clip.mp4",
  ];
  for (const url of blocked) {
    await assert.rejects(downloadVideo(url, out), /Refused/, `expected ${url} to be rejected`);
  }
  assert.equal(existsSync(out), false);
});
