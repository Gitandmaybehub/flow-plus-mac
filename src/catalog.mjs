// The model list Flow Plus offers, kept up to date by itself.
// Twice a day it reads OpenRouter's public model lists and its rankings pages (no key needed). The last good list is
// cached in ~/.flow-plus/catalog.json, so Flow Plus still works offline, and anything that looks wrong keeps that list.
//
// Video and pictures follow OpenRouter's own top 10 (openrouter.ai/rankings/video and /rankings/image: the models
// with the most requests this week). The list holds, in this order:
//   1. every model in that top 10, most used first. Google's (Veo, Omni, Nano Banana) are left out of Flow Plus's part,
//      because Flow already has them in the same menus,
//   2. brand-new models for their first NEW_DAYS days, so a new release shows the day it comes out (it cannot be in
//      a weekly top 10 yet),
//   3. the models other jobs call by name (KEEP), even after they leave the top 10.
// Voice and music keep the newest version of each lab's line (MAKERS below).
// Edit / upscale / avatar / vector / style add-ons and OpenRouter's ":free" / ":batch" copies are never offered.
// Faster or bigger versions of the same release (Wan 3.0 Prime, GPT Image 2.5 Flare / Sunburst...) become a "Version"
// choice in the Flow Plus panel instead of separate models. That holds for a release with no version number too
// (HappyWan and HappyWan Prime).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
const CACHE = join(HOME, "catalog.json");
const OPENROUTER = "https://openrouter.ai/api/v1";
const RANKINGS = { video: "https://openrouter.ai/rankings/video", image: "https://openrouter.ai/rankings/image" };
const REFRESH_MS = 12 * 3600_000;
const MAX_AGE_DAYS = 450; // voice and music: a line with no new version in 15 months is left out

const config = (() => {
  try {
    return JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  } catch {
    return {};
  }
})();

// Brand-new video and picture models stay in the list this many days, in the top 10 or not (config.json
// "newModelDays"). A Midjourney model, for one, shows the day it reaches OpenRouter (Midjourney had no API for outside
// apps as of 2026-12-16).
export const NEW_DAYS = config.newModelDays ?? 14;
// Models kept pinned even when they leave the top 10 (override via "keepModels" in ~/.flow-plus/config.json).
export const KEEP = config.keepModels ?? ["flux_3_1_image", "wan_3_0", "seedance_2_5"];
// Voice and music only: the labs whose newest model line is offered.
export const MAKERS = config.catalogMakers ?? {
  speech: ["elevenlabs", "openai", "minimax", "microsoft", "x-ai", "qwen", "google", "mistralai", "bytedance-seed"],
  music: ["google"],
};
// Release names that hide the version number people know a model by. Shown after the name in Flow's menus, so
// "HappyWan (Wan 4.0)" is found by anyone looking for Wan 4.0. Keyed by the family id, so a later release (a new id)
// does not keep an old version number.
export const ALSO_KNOWN_AS = { happywan: "Wan 4.0" };
const SKIP_WORDS = new Set(["edit", "upscale", "avatar", "vector", "styles", "utility", "conversational", "realtime", "transcribe", "free"]);
// Words that mark a faster / bigger version of the same release. Best first: with no plain version, the first of these
// that exists is the default.
const TIER_RANK = ["pro", "hd", "plus", "max", "prime", "quality", "large", "sunburst", "flare", "flex", "std", "standard", "medium", "flash", "turbo", "highspeed", "lite", "mini", "fast", "small", "klein", "clip", "multilingual"];
const TIERS = new Set([...TIER_RANK, "preview"]);
const LABEL = { "": "Standard", std: "Standard", hd: "HD", prime: "Prime (faster)", highspeed: "Highspeed (faster)" };

const tokenize = (slug) =>
  slug
    .split(":")[0]
    .replace(/^([a-z]+)\.(\d)/, "$1-$2") // flux.2-pro -> flux-2-pro
    .split("-")
    .filter(Boolean);

// "seedance-1-5-pro" -> { version: [1,5], series: "seedance", tier: "pro" }
function parse(slug) {
  const toks = tokenize(slug);
  if (toks.some((t) => SKIP_WORDS.has(t))) return null;
  let version = null;
  const series = [];
  const tier = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^\d{4,}$/.test(t)) continue; // a date like 2603, not a version
    if (!version && /^v?\d+(\.\d+)*$/.test(t)) {
      version = t.replace(/^v/, "").split(".").map(Number);
      while (/^\d+$/.test(toks[i + 1] ?? "") && toks[i + 1].length <= 2 && version.length < 3) version.push(Number(toks[++i])); // 1-5 -> 1.5
    } else if (TIERS.has(t) || /^\d+(\.\d+)?[bm]$/.test(t)) tier.push(t);
    else series.push(t);
  }
  return { version: version ?? [], series: series.filter((t) => !["image", "video", "imagine", "tts", "audio", "speech"].includes(t)).join(" "), tier: tier.filter((t) => t !== "preview").join(" "), preview: toks.includes("preview") };
}

const cmpVersion = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};
const titleCase = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
const tierLabel = (t) => LABEL[t] ?? titleCase(t);
const tierRank = (t) => (t === "" ? -1 : TIER_RANK.indexOf(t.split(" ")[0]) >= 0 ? TIER_RANK.indexOf(t.split(" ")[0]) : 99);

// "SpaceXAI: Grok Imagine Video 1.5 Lite" -> "Grok Imagine Video 1.5"
// Adds the line's own name when OpenRouter's name leaves it out ("Kling: Video v3.0" -> "Kling Video v3.0").
function familyName(orName, tier, slug) {
  let n = orName.replace(/^[^:]+:\s*/, "").replace(/\s*\((preview|beta)\)\s*/gi, " ");
  for (const w of [...tier.split(" "), "preview"].filter(Boolean)) n = n.replace(new RegExp(`\\s+${w}\\b`, "ig"), "");
  n = n.replace(/\s+/g, " ").trim();
  const first = tokenize(slug.split("/")[1])[0] ?? "";
  if (first && !n.toLowerCase().replace(/[^a-z0-9]/g, "").includes(first.replace(/[^a-z0-9]/g, ""))) n = `${titleCase(first)} ${n}`;
  return n;
}
const idOf = (slug, tier) => {
  const drop = new Set(tier.split(" ").concat("preview"));
  return tokenize(slug.split("/")[1])
    .filter((t) => !drop.has(t))
    .join("_")
    .replace(/[^a-z0-9]+/gi, "_")
    .toLowerCase();
};

// ---- prices -----------------------------------------------------------------------------------------------------
const PIXELS = { "360p": 640 * 360, "480p": 854 * 480, "720p": 1280 * 720, "768p": 1366 * 768, "1080p": 1920 * 1080, "2K": 2560 * 1440, "4K": 3840 * 2160 };
// OpenRouter's video price list, in dollars per second of video, for one size, with or without sound.
export function videoPerSecond(skus, res, audio = true) {
  if (!skus) return null;
  const n = (k) => (skus[k] != null && skus[k] !== "" ? Number(skus[k]) * (k.startsWith("cents") ? 0.01 : 1) : null);
  const r = String(res).toLowerCase();
  if (skus.video_tokens != null && PIXELS[res]) {
    const per = audio
      ? n(`video_tokens_${r}`) ?? n("video_tokens")
      : n(`video_tokens_${r}_without_audio`) ?? n("video_tokens_without_audio") ?? n(`video_tokens_${r}`) ?? n("video_tokens");
    return (PIXELS[res] * 24 * per) / 1024;
  }
  const keys = audio ? [`duration_seconds_with_audio_${r}`, "duration_seconds_with_audio"] : [];
  // video_output_seconds_720p: Meta's Muse Video 2 (2026-12-16).
  keys.push(`cents_per_video_output_second_${r}`, `video_output_seconds_${r}`, `duration_seconds_${r}`, `cents_per_second_output_${r}`, `text_to_video_duration_seconds_${r}`, "video_output_seconds", "duration_seconds", "cents_per_second_output");
  for (const k of keys) if (n(k) != null) return n(k);
  // Prices split by a quality Flow Plus does not pick ("cents_per_second_output_low_720p" and "..._high_720p", FLUX 3.1
  // Video, 2026-12-09): the higher one, so the price shown is never below the bill. Before this it read as $0, "Free".
  const split = Object.keys(skus).filter((k) => k.endsWith(`_${r}`) && /(^|_)(output|duration)(_|$)/.test(k) && /_(low|medium|high)_/.test(k) && !/reference|continuation|input/.test(k));
  if (split.length) return Math.max(...split.map(n));
  return null;
}

// What one picture costs on OpenRouter, from the price lines on a picture model's endpoint list (the model lists carry
// no picture prices: the general list's "image" price is for a picture sent in, $0.003 on Seedream 5.0 Pro whose
// pictures cost $0.045). -> { "1K": [low, high], ... } in dollars per picture for each size the model offers, { "": [low,
// high] } for a model with no size choice, or null (billed by tokens, like GPT Image, or no price listed).
// low < high when the price also turns on something Flow Plus does not pick: Grok's quality ("low_1k", "medium_1k"), or
// Seedream's high resolution price, which starts at 2.36 megapixels (OpenRouter's Seedream 5.0 Pro page, 2026-11-12):
// never at 1K, and at 2K it can turn on the shape (2048 x 1152 is just under the line, 2048 x 2048 is over it).
export function pictureCosts(lines, sizes = []) {
  const out = (lines ?? []).filter((l) => l?.billable === "output_image" && l.unit === "image" && Number.isFinite(Number(l.cost_usd)));
  if (!out.length) return null;
  const variant = (l) => String(l.variant ?? "").toLowerCase();
  const sizeOf = (l) => variant(l).match(/(?:^|_)(\d+(?:\.\d+)?k?)$/)?.[1] ?? null; // "1k", "low_1k" -> "1k"; "768"
  const span = (list) => (list.length ? [Math.min(...list.map((l) => Number(l.cost_usd))), Math.max(...list.map((l) => Number(l.cost_usd)))] : null);
  const bySize = out.some(sizeOf);
  const normal = out.filter((l) => !/high/.test(variant(l)));
  const costs = {};
  for (const s of sizes.length ? sizes : [""]) {
    const r = bySize ? span(s ? out.filter((l) => sizeOf(l) === s.toLowerCase()) : out) : span(s === "1K" && normal.length ? normal : out);
    if (r) costs[s] = r;
  }
  return Object.keys(costs).length ? costs : null;
}

// ---- building the list ------------------------------------------------------------------------------------------
const SAME_RELEASE_DAYS = 90;
const ageDays = (f, now) => (now - f.created * 1000) / 86400_000;

// Groups models into releases: one maker's model line at one version number, with its faster or bigger versions
// (Wan 3.0 and Wan 3.0 Prime). A line with no version number is one release when its versions came out within
// SAME_RELEASE_DAYS of the newest (HappyWan and HappyWan Prime); older ones are an earlier release under that name.
function releases(models, type, wanted) {
  const lines = new Map();
  for (const m of models) {
    // "openai/gpt-image-2.6-flare:batch", "...:free": OpenRouter's other ways to buy the same model. They showed up as
    // a second "Flare" or "Standard" in the Version choice until 2026-12-16.
    if (m.id.includes(":")) continue;
    const maker = m.id.split("/")[0];
    if (!wanted(maker, m)) continue;
    const p = parse(m.id.split("/")[1]);
    if (!p) continue;
    const line = `${maker}/${p.series}`;
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line).push({ m, p });
  }
  const out = [];
  for (const [line, members] of lines) {
    const versions = new Map();
    for (const x of members) {
      const v = x.p.version.join(".").replace(/(\.0)+$/, ""); // 2.0 and 2 are the same version
      if (!versions.has(v)) versions.set(v, []);
      versions.get(v).push(x);
    }
    for (const [v, all] of versions) {
      const newest = Math.max(...all.map((x) => x.m.created));
      // The newest of each version (a dated copy like "...-2603" is the same version as the plain one).
      let same = [...all
        .filter((x) => v || (newest - x.m.created) / 86400 <= SAME_RELEASE_DAYS)
        .sort((a, b) => a.m.created - b.m.created)
        .reduce((by, x) => by.set(`${x.p.tier}|${x.p.preview}`, x), new Map())
        .values()];
      // A finished release beats a preview of the same version.
      if (same.some((x) => !x.p.preview)) same = same.filter((x) => !x.p.preview);
      same.sort((a, b) => tierRank(a.p.tier) - tierRank(b.p.tier) || a.p.tier.length - b.p.tier.length || (a.m.id < b.m.id ? -1 : 1));
      const base = same[0];
      const id = idOf(base.m.id, base.p.tier);
      const name = familyName(base.m.name, base.p.tier, base.m.id);
      out.push({ type, id, line, version: base.p.version, maker: base.m.id.split("/")[0], name: ALSO_KNOWN_AS[id] ? `${name} (${ALSO_KNOWN_AS[id]})` : name, created: Math.max(...same.map((x) => x.m.created)), members: same });
    }
  }
  return out;
}

// Voice and music: the newest release of each lab's line.
function newestPerLine(list, now) {
  const best = new Map();
  for (const f of list) {
    const b = best.get(f.line);
    if (!b || cmpVersion(f.version, b.version) > 0 || (!cmpVersion(f.version, b.version) && f.created > b.created)) best.set(f.line, f);
  }
  return [...best.values()].filter((f) => ageDays(f, now) <= MAX_AGE_DAYS).sort((a, b) => b.created - a.created);
}

// Video and pictures: OpenRouter's top 10 most used first, then brand-new models newest first, then the ones other
// jobs need. ranking: OpenRouter ids from its rankings page, most used first (readRanking).
function choose(list, ranking, now) {
  const at = new Map(ranking.map((id, i) => [id, i + 1]));
  const rankOf = (f) => Math.min(...f.members.map((x) => at.get(x.m.id) ?? Infinity));
  const ranked = list.filter((f) => rankOf(f) < Infinity).sort((a, b) => rankOf(a) - rankOf(b)).map((f) => ({ ...f, rank: rankOf(f), listed: "top 10" }));
  const taken = new Set(ranked.map((f) => f.id));
  const fresh = list.filter((f) => !taken.has(f.id) && ageDays(f, now) <= NEW_DAYS).sort((a, b) => b.created - a.created).map((f) => ({ ...f, listed: "new" }));
  for (const f of fresh) taken.add(f.id);
  const kept = list.filter((f) => !taken.has(f.id) && KEEP.includes(f.id)).map((f) => ({ ...f, listed: "kept" }));
  return [...ranked, ...fresh, ...kept];
}

// OpenRouter's top 10 from one of its rankings pages. The page carries it as a schema.org list ("...#leaderboard", for
// search engines), which stays put when the page's look changes. -> OpenRouter ids ("alibaba/wan-3.0"), most used first,
// or [] when the page has no such list. OpenRouter's Data API has no video or picture rankings (checked 2026-12-16).
export function readRanking(html) {
  for (const [, body] of String(html).matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      continue;
    }
    for (const list of [data].flat()) {
      if (list?.["@type"] !== "ItemList" || !String(list["@id"] ?? "").endsWith("#leaderboard")) continue;
      return [...(list.itemListElement ?? [])]
        .sort((a, b) => a.position - b.position)
        .map((x) => {
          try {
            return new URL(x.item).pathname.replace(/^\/+/, "").toLowerCase();
          } catch {
            return null;
          }
        })
        .filter((id) => /^[a-z0-9-]+\/[a-z0-9._-]+$/.test(id ?? ""));
    }
  }
  return [];
}

function videoFamily(f) {
  const tiers = f.members.map(({ m, p }) => ({
    tier: p.tier,
    label: tierLabel(p.tier),
    or: m.id,
    resolutions: m.supported_resolutions ?? [],
    aspects: m.supported_aspect_ratios ?? [],
    durations: m.supported_durations ?? [],
    frames: m.supported_frame_images ?? [],
    audio: m.generate_audio === true,
    seed: m.seed === true,
    skus: m.pricing_skus ?? {},
    // Takes a video to edit: OpenRouter prices those with a "..._with_video_input" line (Seedance 2.5 has one).
    videoInput: Object.keys(m.pricing_skus ?? {}).some((k) => /video_input/.test(k)),
  }));
  return { ...base(f), tiers };
}

// Picture sizes Flow Plus offers, from OpenRouter's picture list (1K is about 1080p).
const PICTURE_SIZES = ["1K", "2K", "4K"];
// pictureApi: what OpenRouter's picture route (/images, the one Flow Plus calls) takes for each model, from its picture
// list. The general model list describes the chat route and can say otherwise: on 2026-11-12 it said FLUX 3 Image,
// GPT Image 2.6 and Grok Imagine Image 2.0 take a seed, and the picture route refused FLUX 3 pictures sent with one.
function imageFamily(f, pictureApi) {
  const tiers = f.members.map(({ m, p }) => {
    const api = pictureApi.get(m.id) ?? {};
    return {
      tier: p.tier,
      label: tierLabel(p.tier),
      or: m.id,
      inputImages: (m.architecture?.input_modalities ?? []).includes("image"),
      seed: Boolean(api.seed),
      resolutions: PICTURE_SIZES.filter((r) => api.resolution?.values?.includes(r)),
    };
  });
  return { ...base(f), tiers };
}

function soundFamily(f) {
  const tiers = f.members.map(({ m, p }) => ({
    tier: p.tier,
    label: tierLabel(p.tier),
    or: m.id,
    voices: Array.isArray(m.supported_voices) ? m.supported_voices : [],
    perChar: Number(m.pricing?.prompt) || null,
  }));
  return { ...base(f), tiers };
}

// rank: its place in OpenRouter's top 10 (Google's count too). listed: "top 10", "new" or "kept" (choose).
const base = (f) => ({ type: f.type, id: f.id, name: f.name, short: f.name.split(" ")[0], maker: f.maker, created: f.created, ...(f.rank ? { rank: f.rank } : {}), ...(f.listed ? { listed: f.listed } : {}) });

// rankings: { video: [...], image: [...] }, OpenRouter ids most used first, from its rankings pages (readRanking).
export function buildCatalog(videoModels, allModels, now = Date.now(), imageModels = [], rankings = {}) {
  const pictureApi = new Map(imageModels.map((m) => [m.id, m.supported_parameters ?? {}]));
  const usable = (m) => m.supported_durations?.length && m.supported_resolutions?.length;
  const notGoogle = (maker) => maker !== "google"; // Flow already has Veo, Omni and Nano Banana in the same menus
  const video = choose(releases(videoModels.filter(usable), "video", notGoogle), rankings.video ?? [], now).map(videoFamily);
  const onlyOut = (m, kind) => {
    const out = m.architecture?.output_modalities ?? [];
    return kind === "image" ? out.length === 1 && out[0] === "image" : out.includes(kind);
  };
  const image = choose(releases(allModels.filter((m) => onlyOut(m, "image")), "image", notGoogle), rankings.image ?? [], now).map((f) => imageFamily(f, pictureApi));
  const lab = (type) => (maker, m) => Boolean(MAKERS[type]?.includes(maker)) && (type !== "music" || /lyria/.test(m.id));
  const speech = newestPerLine(releases(allModels.filter((m) => onlyOut(m, "speech")), "speech", lab("speech")), now).map(soundFamily);
  const music = newestPerLine(releases(allModels.filter((m) => onlyOut(m, "audio")), "music", lab("music")), now).map(soundFamily);
  // OpenRouter's rankings are CC BY 4.0: this names where they came from.
  const ranked = { from: "OpenRouter (openrouter.ai/rankings)", video: rankings.video ?? [], image: rankings.image ?? [] };
  return { updated: now, source: "openrouter", rankings: ranked, video, image, speech, music };
}

// The list Flow Plus shipped with, used only before the first successful check.
const BUILT_IN = {
  updated: 0,
  source: "built-in",
  video: [
    { type: "video", id: "seedance_2_5", name: "Seedance 2.5", short: "Seedance", maker: "bytedance", created: 0, tiers: [{ tier: "", label: "Standard", or: "bytedance/seedance-2.5", resolutions: ["480p", "720p"], aspects: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], durations: Array.from({ length: 27 }, (_, i) => i + 4), frames: ["first_frame", "last_frame"], audio: true, seed: true, videoInput: true, skus: { video_tokens: "0.0000107", video_tokens_without_audio: "0.0000107", video_tokens_with_video_input: "0.0000064" } }] },
    { type: "video", id: "wan_3_0", name: "Wan 3.0", short: "Wan", maker: "alibaba", created: 0, tiers: [
      { tier: "", label: "Standard", or: "alibaba/wan-3.0", resolutions: ["480p", "720p", "1080p"], aspects: ["16:9", "9:16", "1:1", "4:3", "3:4"], durations: Array.from({ length: 29 }, (_, i) => i + 2), frames: ["first_frame", "last_frame"], audio: true, seed: true, skus: { duration_seconds_480p: "0.05", duration_seconds_720p: "0.1", duration_seconds_1080p: "0.2" } },
      { tier: "prime", label: "Prime (faster)", or: "alibaba/wan-3.0-prime", resolutions: ["480p", "720p", "1080p"], aspects: ["16:9", "9:16", "1:1", "4:3", "3:4"], durations: Array.from({ length: 29 }, (_, i) => i + 2), frames: ["first_frame", "last_frame"], audio: true, seed: true, skus: { duration_seconds_480p: "0.068", duration_seconds_720p: "0.14", duration_seconds_1080p: "0.28" } },
    ] },
  ],
  image: [],
  speech: [],
  music: [],
};

// Re-read when the saved list changes, so other Flow Plus programs (the agents' MCP) see a new list without a restart.
let current = null;
let seenAt = -1;
export function catalog() {
  let at = 0;
  try {
    at = statSync(CACHE).mtimeMs;
  } catch {}
  if (current && at === seenAt) return current;
  try {
    current = JSON.parse(readFileSync(CACHE, "utf8"));
  } catch {
    current ??= BUILT_IN;
  }
  seenAt = at;
  return current;
}

export const needsRefresh = () => Date.now() - (catalog().updated ?? 0) > REFRESH_MS;

// Reads OpenRouter's lists and saves the new catalog. Keeps the old one when anything looks wrong.
export async function refreshCatalog() {
  const get = async (path, ms = 30_000) => {
    const r = await fetch(`${OPENROUTER}${path}`, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`OpenRouter list ${path} answered ${r.status}`);
    const j = await r.json();
    return j.data ?? j;
  };
  const top = async (url) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error("OpenRouter's rankings page " + url + " answered " + r.status);
    return readRanking(await r.text());
  };
  const [videos, all, images, videoTop, imageTop] = await Promise.all([get("/videos/models"), get("/models?output_modalities=all"), get("/images/models").catch(() => []), top(RANKINGS.video), top(RANKINGS.image)]);
  if (videoTop.length < 5 || imageTop.length < 5) throw new Error("OpenRouter's rankings pages had no top 10 list; kept the old list.");
  const next = buildCatalog(videos, all, Date.now(), images, { video: videoTop, image: imageTop });
  if (!next.video.some((f) => f.rank) || !next.image.some((f) => f.rank)) throw new Error("No model in OpenRouter's top 10 matched its model lists; kept the old list.");
  const before = catalog();
  // Picture prices sit on each model's endpoint list (pictureCosts). One that cannot be read keeps the price it had.
  const had = new Map((before.image ?? []).flatMap((f) => f.tiers.map((t) => [t.or, t.costs ?? null])));
  await Promise.all(next.image.flatMap((f) => f.tiers.map(async (t) => {
    try {
      const lines = ((await get(`/images/models/${t.or}/endpoints`, 15_000)).endpoints ?? []).flatMap((e) => e.pricing ?? []);
      t.costs = pictureCosts(lines, t.resolutions);
    } catch {
      t.costs = had.get(t.or) ?? null;
    }
  })));
  mkdirSync(HOME, { recursive: true });
  const part = `${CACHE}.${process.pid}.part`;
  try {
    writeFileSync(part, JSON.stringify(next, null, 1));
    renameSync(part, CACHE);
  } finally {
    rmSync(part, { force: true });
  }
  current = next;
  seenAt = statSync(CACHE).mtimeMs;
  const ids = (c) => new Set(["video", "image", "speech", "music"].flatMap((t) => (c[t] ?? []).map((f) => f.id)));
  const was = ids(before);
  return { catalog: next, added: [...ids(next)].filter((id) => !was.has(id)) };
}

export const findFamily = (id) => {
  const c = catalog();
  for (const t of ["video", "image", "speech", "music"]) {
    const f = (c[t] ?? []).find((x) => x.id === id);
    if (f) return f;
  }
  return null;
};
export const tierOf = (family, tier) => family?.tiers.find((t) => t.tier === (tier ?? "")) ?? family?.tiers[0];

export const cacheExists = () => existsSync(CACHE);
