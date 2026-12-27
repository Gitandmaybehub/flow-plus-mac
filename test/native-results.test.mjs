import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "flow-plus-native-"));
after(() => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { FLOWPLUS_HOME: home, FLOWPLUS_DUMMY: "", FLOWPLUS_KEY_SERVICE: "flow-plus-test-none",
  FLOWPLUS_ELEVENLABS_KEY: "test-only", FLOWPLUS_OPENAI_KEY: "test-only", FLOWPLUS_OPENROUTER_KEY: "test-only", FLOWPLUS_BFL_KEY: "test-only", FLOWPLUS_XAI_KEY: "test-only" });
writeFileSync(join(home, "catalog.json"), JSON.stringify({ video: [{ id: "grok", name: "Grok Imagine", type: "video", tiers: [{ tier: "", or: "x-ai/grok-imagine-video-1.5", resolutions: ["720p"], aspects: ["16:9"], durations: [4], frames: ["first_frame", "last_frame"] }] }], music: [], speech: [{ id: "speech", type: "speech", tiers: [{ tier: "", or: "elevenlabs/eleven-v4", voices: ["amy"] }] }],
  image: [{ id: "picture", type: "image", tiers: [{ tier: "", or: "openai/gpt-image-2" }] }, { id: "flux", type: "image", tiers: [{ tier: "", or: "black-forest-labs/flux-3" }] }] }));
const { createTask, makeImages, makeAudio } = await import("../src/providers.mjs");

test("a maker returning no pictures is not a success", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
  await assert.rejects(makeImages({ family: "picture", route: "maker", prompt: "A blue car at sunset" }), /no picture back/);
});

test("a failed or empty voice lookup never buys a substitute voice and can recover", async (t) => {
  let lookups = 0;
  const orders = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/voices")) {
      if (++lookups === 1) throw new TypeError("fetch failed");
      return Response.json({ voices: lookups === 2 ? [] : [{ name: "Amy - warm", voice_id: "amy-id" }] });
    }
    orders.push(url);
    return new Response("audio");
  });
  const speak = (voice) => makeAudio({ family: "speech", text: "The car is ready for pickup.", voice });
  await assert.rejects(speak("amy"), /fetch failed/);
  await assert.rejects(speak("amy"), /selected voice/);
  await speak("amy");
  await assert.rejects(speak("unknown"), /selected voice/);
  assert.equal(orders.length, 1);
  assert.match(orders[0], /text-to-speech\/amy-id\?/);
});

test("a busy server while a paid FLUX picture is made or downloaded does not lose the picture", async (t) => {
  const asked = [];
  const answers = [() => new Response("busy", { status: 503 }), () => { throw new TypeError("terminated"); }, () => Response.json({ status: "Pending" }), "old", "new"];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    asked.push(url);
    if (init?.method === "POST") return Response.json({ polling_url: "https://api.bfl.ai/poll" });
    if (url.endsWith("/old")) return new Response("gone", { status: 403 });
    if (url.endsWith("/new")) return new Response("picture", { headers: { "content-type": "image/png" } });
    const next = answers.shift();
    return typeof next === "string" ? Response.json({ status: "Ready", result: { sample: `https://delivery.bfl.ai/${next}` } }) : next();
  });
  const { images } = await makeImages({ family: "flux", route: "maker", prompt: "A blue car at sunset", aspect: "1:1" });
  assert.equal(images[0].data.toString(), "picture");
  assert.equal(asked.filter((u) => u.includes("/v1/flux-3")).length, 1, "the picture was ordered more than once");
});

test("FLUX's own no ends the picture at once", async (t) => {
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => (init?.method === "POST" ? Response.json({ polling_url: "https://api.bfl.ai/poll" }) : (checks++, Response.json({ status: "Request Moderated" }))));
  await assert.rejects(makeImages({ family: "flux", route: "maker", prompt: "A blue car at sunset", aspect: "1:1" }), /FLUX: Request Moderated/);
  assert.equal(checks, 1);
});

test("FLUX refuses an untrusted polling_url before sending the BFL key", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    urls.push(url);
    if (init?.method === "POST") return Response.json({ polling_url: "https://evil.example/steal" });
    return Response.json({ status: "Ready", result: { sample: "https://evil.example/img.png" } });
  });
  await assert.rejects(makeImages({ family: "flux", route: "maker", prompt: "A blue car at sunset", aspect: "1:1" }), /untrusted/i);
  assert.equal(urls.length, 1, "polling request must not be sent to an untrusted host");
});

test("pictures a maker's own key cannot take go through OpenRouter, or stop the order before it is paid", async (t) => {
  const orders = [];
  t.mock.method(globalThis, "fetch", async (url, init) => (orders.push({ url, body: JSON.parse(init.body) }), Response.json({ id: "job", request_id: "job" })));
  const pic = "data:image/png;base64,AAAA";
  const clip = { family: "grok", prompt: "A blue car at sunset", seconds: 4, resolution: "720p", aspect: "16:9" };
  const both = await createTask({ ...clip, firstFrame: pic, lastFrame: pic });
  assert.match(orders[0].url, /openrouter\.ai/);
  assert.deepEqual(orders[0].body.frame_images.map((f) => f.frame_type), ["first_frame", "last_frame"]);
  assert.match(both.note, /end picture/);
  await createTask({ ...clip, references: [pic] });
  assert.match(orders[1].url, /openrouter\.ai/);
  assert.equal(orders[1].body.input_references.length, 1);
  await assert.rejects(createTask({ ...clip, route: "maker", firstFrame: pic, lastFrame: pic }), /end picture/);
  assert.equal(orders.length, 2, "a clip was ordered without its end picture");
  await createTask({ ...clip, firstFrame: pic, references: [] }); // a start picture alone still runs on the maker's key
  assert.match(orders[2].url, /api\.x\.ai/);
});
