// The phone page's live view (src/live.mjs), with a stand-in for Chrome that does what the real one did when it was
// measured on 2026-12-21: while it takes a sharp picture it holds the page at twice its size, taps land at half their
// place, and afterwards it puts back the size it found when it began.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { drawnSize, startLive } from "../src/live.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, ok) => {
  for (const end = Date.now() + 8000; !ok(); await wait(5)) assert.ok(Date.now() < end, "waited too long for " + what);
};

// slow: a sharp picture is done only when the test says so, with chrome.done().
async function phoneAndMac(t, { patience, slow = false } = {}) {
  const chrome = Object.assign(new EventEmitter(), { size: null, times: 1, taps: [], shots: 0, slow, taking: [] });
  chrome.done = () => chrome.taking.shift()();
  chrome.send = async (method, p = {}) => {
    if (method === "Emulation.setDeviceMetricsOverride") Object.assign(chrome, { size: [p.width, p.height], times: 1 });
    if (method === "Input.dispatchTouchEvent") for (const at of p.touchPoints) chrome.taps.push([at.x / chrome.times, at.y / chrome.times]);
    if (method === "Page.captureScreenshot") {
      const found = { size: chrome.size, times: chrome.times };
      const name = "sharp " + ++chrome.shots;
      chrome.times = 2;
      if (chrome.slow) await new Promise((r) => chrome.taking.push(r));
      Object.assign(chrome, found);
      return { data: Buffer.from(name).toString("base64") };
    }
    return {};
  };
  // A live picture, the way Chrome sends one after the page changes.
  chrome.change = () => {
    const [w, h] = chrome.size;
    chrome.emit("Page.screencastFrame", { sessionId: 1, data: Buffer.from("live").toString("base64"), metadata: { deviceWidth: w * chrome.times, deviceHeight: h * chrome.times, timestamp: Date.now() / 1000 } });
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => "https://flow.google.com/", isClosed: () => false, mainFrame: () => null, close: async () => {}, goto: async () => {},
    exposeBinding: async () => {}, addInitScript: async () => {}, keyboard: {}, context: () => ({ newCDPSession: async () => chrome }),
  });
  const home = mkdtempSync(join(tmpdir(), "flow-plus-live-"));
  const live = startLive({
    log: () => {}, test: true, flowUrl: "https://flow.google.com/", home, cache: home, sendFile() {}, openApp() {}, busy: () => false, patience,
    context: () => ({ newPage: async () => page }), browser: () => null, ready: () => true,
  });
  const server = http.createServer().on("upgrade", (...a) => live.upgrade(...a));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/live`);
  const phone = { seen: [], say: (m) => ws.send(JSON.stringify(m)) };
  phone.touch = (type, ...at) => phone.say({ t: "touch", type, points: at.map(([x, y], id) => ({ id, x, y })) });
  phone.tap = (x, y) => (phone.touch("touchStart", [x, y]), phone.touch("touchEnd"));
  phone.sharp = () => phone.seen.filter((x) => x.sharp).length;
  ws.on("message", (data, binary) => {
    if (!binary) return;
    const n = data.readUInt32LE(0);
    phone.seen.push({ ...JSON.parse(data.subarray(4, 4 + n)), sharp: String(data.subarray(4 + n)).startsWith("sharp") });
    phone.say({ t: "ack" });
  });
  t.after(async () => {
    ws.terminate();
    server.close();
    await until("the phone to leave", () => !live.connected());
    live.closePage();
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise((r) => ws.once("open", r));
  phone.say({ t: "hello", w: 430, h: 775, sh: 775 });
  await until("the page", () => chrome.size?.[0] === 430);
  await wait(20);
  return { chrome, phone };
}

test("a tap while a sharp picture is taken lands where it was made, and a fresh one is taken after it", async (t) => {
  const { chrome, phone } = await phoneAndMac(t, { slow: true });
  chrome.change();
  await until("a sharp picture", () => chrome.taking.length);
  phone.tap(100, 200);
  await until("the tap", () => chrome.taps.length);
  assert.deepEqual(chrome.taps, [[100, 200]]);
  chrome.done();
  phone.tap(400, 700);
  await until("the next tap", () => chrome.taps.length === 2);
  assert.deepEqual(chrome.taps[1], [400, 700]);
  assert.equal(phone.sharp(), 0, "a picture made while the size changed is never shown");
  await until("a fresh one", () => chrome.taking.length);
  chrome.done();
  await until("it on the phone", () => phone.sharp() === 1);
});

test("no sharp picture starts while a finger is down", async (t) => {
  const { chrome, phone } = await phoneAndMac(t);
  phone.touch("touchStart", [100, 200]);
  await until("the finger", () => chrome.taps.length);
  chrome.change();
  await wait(1500);
  assert.equal(chrome.shots, 0);
  phone.touch("touchEnd");
  await until("a sharp picture after it", () => phone.sharp());
});

test("on a busy Mac, a sharp picture that takes too long leaves the page at its size, and no other one starts on top", async (t) => {
  const { chrome, phone } = await phoneAndMac(t, { slow: true, patience: 100 });
  chrome.change();
  await until("a sharp picture", () => chrome.taking.length);
  await until("the page to have its size again", () => chrome.times === 1);
  phone.tap(100, 200);
  await until("the tap", () => chrome.taps.length);
  assert.deepEqual(chrome.taps, [[100, 200]]);
  const seen = phone.seen.length;
  chrome.change();
  await until("the live picture, which is not held back any more", () => phone.seen.length > seen);
  await wait(1200);
  assert.equal(chrome.shots, 1);
  chrome.slow = false;
  chrome.done();
  await until("a fresh one", () => phone.sharp());
  assert.equal(chrome.times, 1);
});

test("a keyboard that opens while a sharp picture is taken still counts", async (t) => {
  const { chrome, phone } = await phoneAndMac(t, { slow: true });
  chrome.change();
  await until("a sharp picture", () => chrome.taking.length);
  phone.say({ t: "size", w: 430, h: 440, sh: 775 });
  await until("the new size", () => chrome.size[1] === 440);
  chrome.slow = false;
  chrome.done();
  await until("a sharp picture at the new size", () => phone.sharp());
  assert.deepEqual(chrome.size, [430, 440]);
  assert.equal(phone.seen.at(-1).h, 440);
});

test("every picture fills the phone, also one from while the page is at twice its size", async (t) => {
  const { chrome, phone } = await phoneAndMac(t);
  chrome.change();
  await until("a sharp picture", () => phone.sharp());
  chrome.times = 2;
  await wait(250);
  const seen = phone.seen.length;
  chrome.change();
  await until("one more", () => phone.seen.length > seen);
  for (const { w, h } of phone.seen) assert.deepEqual([w, h], [430, 775]);
});

test("a picture from before the phone was turned keeps its own size", () => {
  const drawn = drawnSize();
  const picture = (deviceWidth, deviceHeight) => ({ deviceWidth, deviceHeight });
  assert.deepEqual(drawn(picture(430, 775), 430), { w: 430, h: 775 });
  assert.deepEqual(drawn(picture(430, 775), 932), { w: 430, h: 775 });
  assert.deepEqual(drawn(picture(1864, 700), 932), { w: 932, h: 350 });
  assert.deepEqual(drawn(picture(1864, 700), 430), { w: 932, h: 350 });
});
