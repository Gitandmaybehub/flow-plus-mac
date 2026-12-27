// The self-updating model list (src/catalog.mjs), checked on small made-up OpenRouter lists, no internet needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLOWPLUS_HOME = mkdtempSync(join(tmpdir(), "flowplus-catalog-")); // no config.json, so the built-in settings
const { buildCatalog, readRanking, videoPerSecond, NEW_DAYS, KEEP } = await import("../src/catalog.mjs");

const NOW = Date.UTC(2026, 11, 16);
const day = (n) => Math.floor((NOW - n * 86400_000) / 1000); // OpenRouter's "created" is in seconds
const OLD = 200; // days: well past the new-model window
const video = (id, name, created = day(OLD), skus = { duration_seconds_720p: "0.1" }) => ({
  id, name, created, supported_resolutions: ["720p"], supported_aspect_ratios: ["16:9"], supported_durations: [5, 10], supported_frame_images: [], pricing_skus: skus,
});
const picture = (id, name, created = day(OLD), out = ["image"]) => ({ id, name, created, architecture: { input_modalities: ["text"], output_modalities: out } });
const voice = (id, name, created = day(OLD)) => ({ id, name, created, architecture: { input_modalities: ["text"], output_modalities: ["speech"] } });
const build = ({ videos = [], pictures = [], sounds = [], top = {} } = {}) =>
  buildCatalog(videos, [...pictures, ...sounds], NOW, pictures.map((m) => ({ id: m.id, supported_parameters: { resolution: { values: ["1K", "2K"] } } })), top);
const names = (list) => list.map((f) => f.name);
const tiers = (f) => f.tiers.map((t) => t.or);
const page = (ids, id = "https://openrouter.ai/rankings/video#leaderboard") =>
  '<html><script type="application/ld+json">{"@type":"Organization","name":"OpenRouter"}</script>' +
  '<script type="application/ld+json">' + JSON.stringify({ "@context": "https://schema.org", "@type": "ItemList", "@id": id, name: "Video Leaderboard", numberOfItems: ids.length,
    itemListElement: ids.map((x, i) => ({ "@type": "ListItem", position: i + 1, name: x, item: "https://openrouter.ai/" + x })).reverse() }) + "</script></html>"; // out of order on purpose

test("OpenRouter's top 10 is read from its rankings page, most used first", () => {
  assert.deepEqual(readRanking(page(["alibaba/wan-3.0", "google/veo-3.1-lite", "x-ai/grok-imagine-video-1.5-lite"])), ["alibaba/wan-3.0", "google/veo-3.1-lite", "x-ai/grok-imagine-video-1.5-lite"]);
  assert.deepEqual(readRanking("<html>no list here</html>"), []);
  assert.deepEqual(readRanking(page(["alibaba/wan-3.0"], "https://openrouter.ai/rankings/video#authors")), [], "only the leaderboard list counts");
});

test("video follows the top 10 in its order, and Google's are left to Flow's own menu", () => {
  const videos = [video("alibaba/wan-3.0", "Alibaba: Wan 3.0"), video("alibaba/wan-3.0-prime", "Alibaba: Wan 3.0 Prime"), video("google/veo-3.1-lite", "Google: Veo 3.1 Lite"),
    video("bytedance/seedance-2.0-mini", "ByteDance: Seedance 2.0 Mini"), video("bytedance/seedance-2.0", "ByteDance: Seedance 2.0"), video("bytedance/seedance-2.5", "ByteDance: Seedance 2.5"),
    video("runway/gen-4.5", "Runway: Gen-4.5")];
  const c = build({ videos, top: { video: ["bytedance/seedance-2.0-mini", "google/veo-3.1-lite", "alibaba/wan-3.0-prime", "bytedance/seedance-2.5"] } });
  assert.deepEqual(names(c.video), ["Seedance 2.0", "Wan 3.0", "Seedance 2.5"]); // Gen-4.5 is not in the top 10, Veo is Flow's own
  assert.deepEqual(c.video.map((f) => f.rank), [1, 3, 4]);
  assert.ok(c.video.every((f) => f.listed === "top 10"));
  assert.deepEqual(tiers(c.video[0]), ["bytedance/seedance-2.0", "bytedance/seedance-2.0-mini"], "the ranked Mini is a version of Seedance 2.0");
  assert.deepEqual(tiers(c.video[1]), ["alibaba/wan-3.0", "alibaba/wan-3.0-prime"]);
});

test("two versions of one picture release in the top 10 are one model with a Version choice", () => {
  const pictures = [picture("openai/gpt-image-2.5-flare", "OpenAI: GPT Image 2.5 Flare"), picture("openai/gpt-image-2.5-sunburst", "OpenAI: GPT Image 2.5 Sunburst"),
    picture("openai/gpt-image-2", "OpenAI: GPT Image 2"), picture("google/gemini-nano-banana-3", "Google: Nano Banana 3", day(OLD), ["image", "text"])];
  const c = build({ pictures, top: { image: ["openai/gpt-image-2.5-flare", "google/gemini-nano-banana-3", "openai/gpt-image-2", "openai/gpt-image-2.5-sunburst"] } });
  assert.deepEqual(names(c.image), ["GPT Image 2.5", "GPT Image 2"]);
  assert.deepEqual(c.image[0].tiers.map((t) => t.label), ["Sunburst", "Flare"]);
  assert.equal(c.image[0].rank, 1);
});

test("a brand-new model shows the day it comes out and leaves after the new-model window unless it climbs the top 10", () => {
  const videos = [video("meta/muse-video-2", "Meta: Muse Video 2", day(0), { video_output_seconds_720p: "0.08" }), video("alibaba/wan-3.0", "Alibaba: Wan 3.0")];
  const c = build({ videos, top: { video: ["alibaba/wan-3.0"] } });
  assert.deepEqual(names(c.video), ["Wan 3.0", "Muse Video 2"]);
  assert.equal(c.video[1].listed, "new");
  const later = build({ videos: [video("meta/muse-video-2", "Meta: Muse Video 2", day(NEW_DAYS + 1)), video("alibaba/wan-3.0", "Alibaba: Wan 3.0")], top: { video: ["alibaba/wan-3.0"] } });
  assert.deepEqual(names(later.video), ["Wan 3.0"]);
});

test("Midjourney shows up by itself the day it comes to OpenRouter", () => {
  const c = build({ pictures: [picture("midjourney/midjourney-v9", "Midjourney: Midjourney V9", day(1))] });
  assert.deepEqual(c.image.map((f) => [f.id, f.name, f.listed]), [["midjourney_v9", "Midjourney V9", "new"]]);
});

test("models other jobs call by name stay after they leave the top 10", () => {
  assert.deepEqual([...KEEP].sort(), ["flux_3_1_image", "seedance_2_5", "wan_3_0"]);
  const c = build({ pictures: [picture("black-forest-labs/flux-3-1-image", "Black Forest Labs: FLUX 3.1 Image"), picture("openai/gpt-image-2", "OpenAI: GPT Image 2"), picture("qwen/qwen-image-3", "Qwen: Qwen Image 3")], top: { image: ["openai/gpt-image-2"] } });
  assert.deepEqual(c.image.map((f) => [f.name, f.listed]), [["GPT Image 2", "top 10"], ["FLUX 3.1 Image", "kept"]]);
});

test("a release with no version number keeps its faster version, and HappyWan says it is Wan 4.0", () => {
  const c = build({ videos: [video("alibaba/happywan", "Alibaba: HappyWan", day(9)), video("alibaba/happywan-prime", "Alibaba: HappyWan Prime", day(9) + 60)], top: { video: ["alibaba/happywan"] } });
  assert.equal(c.video.length, 1);
  assert.equal(c.video[0].id, "happywan");
  assert.equal(c.video[0].name, "HappyWan (Wan 4.0)");
  assert.equal(c.video[0].short, "HappyWan");
  assert.deepEqual(tiers(c.video[0]), ["alibaba/happywan", "alibaba/happywan-prime"]); // the plain one is the default
});

test("with no version number, a dated copy and an old release under the same name are left out", () => {
  const pictures = [picture("minimax/minimax-h3-image", "MiniMax: MiniMax H3 Image", day(36)), picture("minimax/minimax-h3-image-highspeed", "MiniMax: MiniMax H3 Image Highspeed", day(35)),
    picture("minimax/minimax-h3-image-2509", "MiniMax: MiniMax H3 Image (2509)", day(90)), picture("minimax/minimax-h3-image-lite", "MiniMax: MiniMax H3 Image Lite", day(300))];
  const c = build({ pictures, top: { image: ["minimax/minimax-h3-image"] } });
  assert.equal(c.image.length, 1);
  assert.equal(c.image[0].name, "MiniMax H3 Image");
  assert.deepEqual(tiers(c.image[0]), ["minimax/minimax-h3-image", "minimax/minimax-h3-image-highspeed"]);
  assert.deepEqual(c.image[0].tiers.map((t) => t.label), ["Standard", "Highspeed (faster)"]);
});

test("OpenRouter's :batch and :free copies do not show up as a second version", () => {
  const pictures = [picture("openai/gpt-image-2.6-flare", "OpenAI: GPT Image 2.6 Flare"), picture("openai/gpt-image-2.6-flare:batch", "OpenAI: GPT Image 2.6 Flare (batch)"),
    picture("x-ai/grok-imagine-image-2.0", "xAI: Grok Imagine Image 2.0"), picture("x-ai/grok-imagine-image-2.0:free", "xAI: Grok Imagine Image 2.0 (free)")];
  const c = build({ pictures, top: { image: ["openai/gpt-image-2.6-flare", "x-ai/grok-imagine-image-2.0:free", "x-ai/grok-imagine-image-2.0"] } });
  assert.deepEqual(c.image.map((f) => tiers(f)), [["openai/gpt-image-2.6-flare"], ["x-ai/grok-imagine-image-2.0"]]);
});

test("voice keeps the newest version of each lab's line, with no top 10", () => {
  const c = build({ sounds: [voice("elevenlabs/eleven-v3", "ElevenLabs: Eleven v3", day(400)), voice("elevenlabs/eleven-v4", "ElevenLabs: Eleven v4", day(70)), voice("someone/new-tts-1", "Someone: New TTS 1", day(1))] });
  assert.deepEqual(names(c.speech), ["Eleven v4"]);
});

test("the list names OpenRouter as the source of its rankings", () => {
  const c = build({ top: { video: ["alibaba/wan-3.0"], image: [] } });
  assert.equal(c.rankings.from, "OpenRouter (openrouter.ai/rankings)");
  assert.deepEqual(c.rankings.video, ["alibaba/wan-3.0"]);
});

test("Muse Video 2's price line is read (video_output_seconds_720p)", () => {
  assert.equal(videoPerSecond({ video_input_seconds: "0.08", video_output_seconds_720p: "0.08" }, "720p", true), 0.08);
  assert.equal(videoPerSecond({ video_input_seconds: "0.08", video_output_seconds_720p: "0.08" }, "720p", false), 0.08);
});

test("FLUX 3.1 Video's low / high prices read as the higher one, never as free", () => {
  const skus = { cents_per_second_output_low_720p: "10", cents_per_second_output_high_720p: "12", cents_per_second_reference_high_720p: "13", cents_per_second_output_low_1080p: "20", cents_per_second_output_high_1080p: "22" };
  assert.equal(videoPerSecond(skus, "720p", true), 0.12);
  assert.equal(videoPerSecond(skus, "1080p", false), 0.22);
  assert.equal(videoPerSecond(skus, "4K", true), null);
});

test("a model without the size picked in Flow is priced in the size it is made in", async () => {
  const { writeFileSync } = await import("node:fs");
  const skus = { cents_per_video_output_second_768p: "2" };
  const only768 = { ...video("tbc/mischief-2", "TBC: mischief 2", day(OLD), skus), supported_resolutions: ["768p"] };
  writeFileSync(join(process.env.FLOWPLUS_HOME, "catalog.json"), JSON.stringify(build({ videos: [only768], top: { video: ["tbc/mischief-2"] } })));
  const { familyInfo } = await import("../src/providers.mjs");
  const info = familyInfo("mischief_2");
  assert.deepEqual(info.allResolutions, ["768p"]);
  assert.equal(info.madeIn, "768p");
  assert.equal(info.prices[info.madeIn].sound, 0.02);
});
