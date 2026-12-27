// Clips and pictures that cost money, from the order to the tile in Flow, tested for free and far from the real app: the
// real src/bridge.mjs with a fake OpenRouter, a throwaway home folder, fake key names and other ports. No Chrome.
// Run: npm test
// Covers: a helper that restarts while a clip is being ordered does not order it again, and a clip or picture deleted
// while it is being made stays deleted, in Flow too (test/fake-window.mjs stands in for the window).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

const BRIDGE = join(import.meta.dirname, "../src/bridge.mjs");
const WINDOW = join(import.meta.dirname, "fake-window.mjs");
const PROJECT = "11111111-1111-4111-8111-111111111111";
const [MEDIA, TILE] = ["22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]; // the ids the page has while it is made
const [REAL_MEDIA, REAL_TILE] = ["44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"]; // the ids Flow gives it
const DELETE = "cz8Z4b"; // [null, [tile ids], project id], seen in Flow
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
const until = async (what, check, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const got = await check();
    if (got) return got;
  }
  assert.fail(`never happened: ${what}`);
};

// The fake OpenRouter. orders: what was ordered. hold: an order waits for this before it is answered.
let home, maker, orders, hold, helpers;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "flow-plus-clip-orders-"));
  orders = [];
  hold = null;
  helpers = [];
  maker = http.createServer(async (req, res) => {
    const send = (obj) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(obj));
    let body = "";
    for await (const c of req) body += c;
    if (req.method === "POST") {
      orders.push(JSON.parse(body));
      await hold;
      if (req.url.endsWith("/images")) return send({ data: [{ b64_json: Buffer.from("a picture").toString("base64"), media_type: "image/png" }], usage: { cost: 0.03 } });
      return send({ id: "clip-1" });
    }
    if (req.url.endsWith("/content")) return res.writeHead(200, { "content-type": "video/mp4" }).end(Buffer.alloc(2048, 1));
    send({ status: "completed", usage: { cost: 0 } });
  });
  await new Promise((ok) => maker.listen(0, "127.0.0.1", ok));
  const tier = { tier: "", label: "Standard", or: "bytedance/seedance-2.5", resolutions: ["720p"], aspects: ["16:9"], durations: [4], frames: [], audio: true, skus: { duration_seconds_720p: "0.01" } };
  writeFileSync(join(home, "catalog.json"), JSON.stringify({ updated: Date.now(), source: "test", speech: [], music: [],
    image: [{ type: "image", id: "flux_3_1_image", name: "FLUX 3.1 Image", short: "FLUX", maker: "x", created: 0, tiers: [{ tier: "", label: "Standard", or: "x/flux-3.1", resolutions: [], inputImages: true }] }],
    video: [{ type: "video", id: "seedance_2_5", name: "Seedance 2.5", short: "Seedance", maker: "bytedance", created: 0, tiers: [tier] }] }));
  writeFileSync(join(home, "config.json"), JSON.stringify({ openrouterBase: `http://127.0.0.1:${maker.address().port}/api/v1` }));
});
afterEach(async () => {
  for (const h of helpers) await h.stop();
  maker.closeAllConnections();
  maker.close();
  rmSync(home, { recursive: true, force: true });
});

// window: with the stand-in for the Flow Plus window. tells: what that window saw (fake-window.mjs).
async function start({ window = false, env = {} } = {}) {
  const [api, phone, cdp] = [await freePort(), await freePort(), await freePort()];
  const child = spawn(process.execPath, [...(window ? ["--import", WINDOW] : []), BRIDGE], {
    env: { ...process.env, HOME: home, FLOWPLUS_HOME: home, FLOWPLUS_OUT: join(home, "out"), FLOWPLUS_SOUNDS: join(home, "sounds"), FLOWPLUS_ATTACH_TEST: "1", FLOWPLUS_SERVICE: "1", FLOWPLUS_NO_LAUNCH: "1",
      FLOWPLUS_CONFIRM_MS: "10", FLOWPLUS_AGAIN_MS: "100", FLOWPLUS_PORT: String(api), FLOWPLUS_PHONE_PORT: String(phone), FLOWPLUS_CDP_PORT: String(cdp),
      FLOWPLUS_KEY_SERVICE: "flow-plus-test-none", FLOWPLUS_OPENROUTER_KEY: "sk-or-test-not-a-real-key", FLOWPLUS_DUMMY: "", ...env },
    stdio: ["ignore", "ignore", "inherit", ...(window ? ["ipc"] : [])],
  });
  const tells = [];
  child.on("message", (m) => tells.push(m));
  const done = new Promise((r) => child.once("exit", r));
  const helper = {
    tells,
    send: (m) => child.send(m),
    google: (rpc) => tells.filter((m) => m.google?.rpc === rpc).map((m) => m.google.inner),
    // User deletes tiles in the page.
    remove: async (...tiles) => {
      const before = tells.filter((m) => m.answered).length;
      child.send({ page: { rpc: DELETE, inner: [null, tiles, PROJECT] } });
      await until("the page hears that it is deleted", () => tells.filter((m) => m.answered).length > before);
    },
    jobs: () => fetch(`http://127.0.0.1:${api}/jobs`).then((r) => r.json(), () => null),
    make: () => fetch(`http://127.0.0.1:${phone}/api/make`, { method: "POST", headers: { origin: `http://127.0.0.1:${phone}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "seedance_2_5", prompt: "a clean black car", length: 4, size: "720p", shape: "16:9" }) }).then((r) => r.json()),
    stop: () => (child.kill("SIGKILL"), done),
  };
  helpers.push(helper);
  await until("the helper is up", () => fetch(`http://127.0.0.1:${phone}/api/clips`).then((r) => r.ok, () => false));
  return helper;
}

test("a helper that restarts while a clip is being ordered never orders it a second time", async () => {
  hold = new Promise(() => {}); // the maker has the order, and its answer never gets back
  const first = await start();
  assert.ok((await first.make()).ok);
  await until("the order arrives", () => orders.length === 1);
  await first.stop();
  hold = null;
  const second = await start();
  const job = await until("the clip is settled", async () => (await second.jobs())?.find((j) => ["failed", "uploading"].includes(j.status)));
  assert.equal(orders.length, 1, "the clip was ordered twice");
  assert.equal(job.status, "failed");
  assert.match(job.error, /may already be paid/);
});

test("a clip that was only waiting its turn when the helper stopped is still ordered, once", async () => {
  writeFileSync(join(home, "jobs.json"), JSON.stringify([{ mediaId: "waiting", workflowId: "w", family: "seedance_2_5", tier: "", route: "auto", prompt: "a clean black car", title: "car", seconds: 4,
    resolution: "720p", aspect: "16:9", status: "queued", createdAt: Date.now() }]));
  const helper = await start();
  const job = await until("the clip is on the Mac", async () => (await helper.jobs())?.find((j) => j.status === "uploading"));
  assert.equal(orders.length, 1);
  assert.equal(job.ordering, undefined);
});

// A clip (or picture) the page asked for, not started yet when the helper starts.
const asked = (more = {}) => writeFileSync(join(home, "jobs.json"), JSON.stringify([{ mediaId: MEDIA, workflowId: TILE, projectId: PROJECT, family: "seedance_2_5", tier: "", route: "auto",
  prompt: "a clean black car", title: "car", seconds: 4, resolution: "720p", aspect: "16:9", status: "queued", createdAt: Date.now(), ...more }]));
const picture = { type: "image", family: "flux_3_1_image", aspect: "1:1" };
const status = async (helper) => (await helper.jobs())?.find((j) => j.mediaId === MEDIA)?.status;

test("a clip deleted while it is being ordered is not brought back", async () => {
  let answer;
  hold = new Promise((r) => (answer = r));
  asked();
  const helper = await start({ window: true });
  await until("the window is there", async () => orders.length === 1);
  await until("the helper has the window", () => readFileSync(join(home, "bridge.log"), "utf8").includes("bridge ready"));
  await sleep(300);
  await helper.remove(TILE);
  answer();
  await sleep(1500);
  assert.equal(await status(helper), "cancelled");
  assert.ok(!helper.tells.some((m) => m.upload), "the deleted clip went into Flow");
});

test("a clip deleted during its upload is deleted in Flow as soon as Flow has it", async () => {
  asked();
  const helper = await start({ window: true });
  await until("the upload starts", () => helper.tells.some((m) => m.upload === "clip"));
  await helper.remove(TILE);
  assert.deepEqual(helper.google(DELETE), [], "Google was asked to delete an id it does not know");
  helper.send({ uploaded: [REAL_MEDIA, REAL_TILE] });
  await until("Flow is told", () => helper.google(DELETE).length);
  assert.deepEqual(helper.google(DELETE), [[null, [REAL_TILE], PROJECT]]);
  await sleep(500);
  assert.equal(await status(helper), "cancelled");
});

test("a clip deleted while Flow gets it ready is deleted in Flow right away", async () => {
  asked();
  const helper = await start({ window: true, env: { FAKE_STATE: "2", FLOWPLUS_CONFIRM_MS: "300" } }); // 2: Flow is still working on it
  await until("the upload starts", () => helper.tells.some((m) => m.upload === "clip"));
  helper.send({ uploaded: [REAL_MEDIA, REAL_TILE] });
  await until("the helper asks whether Flow is done", () => helper.google("jwpduf").length > 1);
  await helper.remove(TILE);
  assert.deepEqual(helper.google(DELETE), [[null, [REAL_TILE], PROJECT]]);
  await sleep(1000);
  assert.equal(await status(helper), "cancelled");
});

test("a picture deleted while the model makes it, or during its upload, stays deleted", async () => {
  let answer;
  hold = new Promise((r) => (answer = r));
  asked(picture);
  const first = await start({ window: true });
  await until("the picture is ordered", () => orders.length === 1);
  await first.remove(TILE);
  answer();
  await sleep(1500);
  assert.equal(await status(first), "cancelled");
  assert.ok(!first.tells.some((m) => m.upload), "the deleted picture went into Flow");
  assert.ok((await first.jobs())[0].file, "the paid picture is not on the Mac");
  await first.stop();
  asked(picture);
  const second = await start({ window: true });
  await until("the upload starts", () => second.tells.some((m) => m.upload === "picture"));
  await second.remove(TILE);
  second.send({ uploaded: [MEDIA, REAL_TILE] }); // Google names a picture after the id it was sent with
  await until("Flow is told", () => second.google(DELETE).length);
  assert.deepEqual(second.google(DELETE), [[null, [REAL_TILE], PROJECT]]);
  await sleep(500);
  assert.equal(await status(second), "cancelled");
});

test("a clip that is not deleted still ends as done", async () => {
  asked();
  const helper = await start({ window: true });
  await until("the upload starts", () => helper.tells.some((m) => m.upload === "clip"));
  helper.send({ uploaded: [REAL_MEDIA, REAL_TILE] });
  await until("the clip is done", async () => (await status(helper)) === "done");
  await helper.remove(TILE); // a finished clip's delete goes to Google with the real id, as before
  assert.deepEqual(helper.google(DELETE), [[null, [REAL_TILE], PROJECT]]);
});

test("deleting a failed clip together with a finished one still deletes the finished one in Flow", async () => {
  asked({ status: "failed", error: "The model said no." });
  const finished = "66666666-6666-4666-8666-666666666666";
  const helper = await start({ window: true });
  await until("the helper has the window", () => readFileSync(join(home, "bridge.log"), "utf8").includes("bridge ready"));
  await sleep(300);
  await helper.remove(TILE, finished);
  assert.deepEqual(helper.google(DELETE), [[null, [finished], PROJECT]]);
  assert.equal(await status(helper), "cancelled");
  await helper.remove(TILE); // only ours: nothing for Google
  assert.equal(helper.google(DELETE).length, 1);
});
