// The model makers' APIs. Every model runs on its maker's own key when one is saved and Flow Plus knows that maker's
// API, otherwise on the OpenRouter key (one key for every model; same list prices, OpenRouter adds its fee when you buy
// credits). The panel can force OpenRouter per model ("Pay with").
//   video:         createTask -> pollTask -> downloadVideo
//   pictures:      makeImages
//   voice, music:  makeAudio
// Makers' APIs were built from their docs (checked 2026-10-21). Only OpenRouter has been run with a real key.
// FLOWPLUS_DUMMY=1 swaps every model for a free local fake, so everything can be tested without keys.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { findFamily, tierOf, videoPerSecond } from "./catalog.mjs";
import { getKey, PROVIDERS } from "./keys.mjs";

const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
const DUMMY = process.env.FLOWPLUS_DUMMY === "1";
const config = (() => {
  try {
    return JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  } catch {
    return {};
  }
})();

const trim = (u) => u.replace(/\/+$/, "");
const OPENROUTER = trim(config.openrouterBase ?? "https://openrouter.ai/api/v1");
// Alibaba also gives each workspace its own host (https://<workspace>.ap-southeast-1.maas.aliyuncs.com); either works
// with a Singapore key. Put "alibabaHost" in ~/.flow-plus/config.json to use the workspace one.
const BASE = {
  byteplus: trim(config.byteplusBase ?? "https://ark.ap-southeast.bytepluses.com/api/v3"),
  alibaba: trim(config.alibabaHost ?? "https://dashscope-intl.aliyuncs.com"),
  xai: trim(config.xaiBase ?? "https://api.x.ai/v1"),
  bfl: trim(config.bflBase ?? "https://api.bfl.ai"),
  openai: trim(config.openaiBase ?? "https://api.openai.com/v1"),
  elevenlabs: trim(config.elevenlabsBase ?? "https://api.elevenlabs.io"),
  minimax: trim(config.minimaxBase ?? "https://api.minimax.io"),
  google: trim(config.googleBase ?? "https://generativelanguage.googleapis.com/v1beta"),
};
const CONFIGURED_BASES = [
  config.openrouterBase,
  config.byteplusBase,
  config.alibabaHost,
  config.xaiBase,
  config.bflBase,
  config.openaiBase,
  config.elevenlabsBase,
  config.minimaxBase,
  config.googleBase,
].filter((v) => typeof v === "string" && v.trim());
const originOfUrl = (u) => {
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
};
const CONFIGURED_ORIGINS = new Set(CONFIGURED_BASES.map(originOfUrl).filter(Boolean));
const BFL_CONFIGURED_ORIGIN = typeof config.bflBase === "string" && config.bflBase.trim() ? originOfUrl(config.bflBase) : null;

function isPrivateIpv4(a, b) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function parseIpv6Words(addr) {
  let ip = addr.split("%")[0].toLowerCase();
  // Convert trailing embedded IPv4 dotted quad if present.
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = ip.slice(lastColon + 1).split(".").map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    ip = `${ip.slice(0, lastColon)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array(missing).fill("0"), ...right];
  if (parts.length !== 8) return null;
  const words = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : -1));
  return words.some((w) => w < 0) ? null : words;
}

function isPrivateOrLocalHost(rawHostname) {
  const host = String(rawHostname ?? "").replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return isPrivateIpv4(a, b);
  }
  if (family === 6) {
    const w = parseIpv6Words(host);
    if (!w) return true;
    const allZeroPrefix = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    if (allZeroPrefix && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true; // :: and ::1
    if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((w[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if (allZeroPrefix && (w[5] === 0xffff || w[5] === 0)) {
      return isPrivateIpv4(w[6] >> 8, w[6] & 0xff); // IPv4-mapped / IPv4-compatible IPv6
    }
  }
  return false;
}

export function assertSafeBflPollingUrl(url) {
  if (typeof url !== "string" || !url) throw new Error("Missing Black Forest Labs polling URL.");
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("Invalid Black Forest Labs polling URL.");
  }
  if (BFL_CONFIGURED_ORIGIN && u.origin === BFL_CONFIGURED_ORIGIN) return u;
  const host = u.hostname.replace(/\.+$/, "").toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password || (host !== "bfl.ai" && !host.endsWith(".bfl.ai"))) {
    throw new Error(`Refused untrusted Black Forest Labs polling URL host: ${u.hostname}`);
  }
  return u;
}

export function assertSafeMediaUrl(url) {
  if (typeof url !== "string" || !url) throw new Error("Missing media URL.");
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("Invalid media URL.");
  }
  if (DUMMY && (u.protocol === "http:" || u.protocol === "https:")) return u;
  if (CONFIGURED_ORIGINS.has(u.origin)) return u;
  if (u.protocol !== "https:") throw new Error(`Refused non-HTTPS media URL (${u.protocol}).`);
  if (isPrivateOrLocalHost(u.hostname)) throw new Error(`Refused private or local media URL host: ${u.hostname}`);
  return u;
}
const AUTH = {
  bfl: (k) => ({ "x-key": k }),
  elevenlabs: (k) => ({ "xi-api-key": k }),
  google: (k) => ({ "x-goog-api-key": k }),
};
const authFor = (provider, key) => (AUTH[provider] ?? ((k) => ({ Authorization: `Bearer ${k}` })))(key);
const label = (provider) => PROVIDERS[provider]?.label.split(" (")[0] ?? provider;

// ---- which maker API a model has ----------------------------------------------------------------------------------
// Model names on the makers' own APIs, for names that cannot be worked out from OpenRouter's (they carry a date).
// "nativeModels" in ~/.flow-plus/config.json adds or fixes one: { "bytedance/seedance-3.0": "dreamina-seedance-3-0-..." }
const NATIVE_FIXED = {
  "bytedance/seedance-2.5": "dreamina-seedance-2-5-260628",
  "bytedance-seed/seedream-5-0-pro": "dola-seedream-5-0-pro-260628",
  "bytedance-seed/seedream-5-0-flash": "dola-seedream-5-0-flash-260915",
  "bytedance-seed/seedream-5-0-lite": "seedream-5-0-lite-260128",
};
// Sizes a maker's own API has beyond OpenRouter's list.
const NATIVE_RES = { "bytedance/seedance-2.5": ["480p", "720p", "1080p"], "minimax/hailuo-3": ["768p", "2K"] };
// Sizes OpenRouter makes but leaves out of its model list: it refuses them by name ("1080p") yet takes them as exact
// pixels. Seedance 2.5 asked for 1080x1920 came back a true 1080x1920 clip, $2.10 for 4 s (2026-10-24); its OpenRouter
// page prices 4K too. "pixelSizes" in ~/.flow-plus/config.json adds more: { "maker/model": ["1080p", "4K"] }.
const PIXEL_ONLY = { "bytedance/seedance-2.5": ["1080p", "4K"], ...config.pixelSizes };
const EXACT = {
  "1080p": { "16:9": "1920x1080", "9:16": "1080x1920", "1:1": "1080x1080", "4:3": "1440x1080", "3:4": "1080x1440", "21:9": "2520x1080" },
  "4K": { "16:9": "3840x2160", "9:16": "2160x3840", "1:1": "2160x2160", "4:3": "2880x2160", "3:4": "2160x2880", "21:9": "5040x2160" },
};
const exactSize = (t, res, aspect) => (PIXEL_ONLY[t.or]?.includes(res) && !(t.resolutions ?? []).includes(res) ? EXACT[res]?.[aspect] : null);

// OpenRouter model id -> { provider, model } on the maker's own API, or null (OpenRouter only).
export function nativeOf(orId) {
  if (!orId) return null;
  const [maker, slug] = orId.split("/");
  const fixed = config.nativeModels?.[orId] ?? NATIVE_FIXED[orId];
  let m;
  switch (maker) {
    case "bytedance":
    case "bytedance-seed":
      return fixed ? { provider: "byteplus", model: fixed } : null;
    case "alibaba":
      if ((m = slug.match(/^wan-(\d+(?:\.\d+)*)(-prime)?$/))) return { provider: "alibaba", model: fixed ?? `wan${m[1]}-video${m[2] ? "-prime" : ""}` };
      if (/^happyhorse-\d/.test(slug)) return { provider: "alibaba", model: fixed ?? slug }; // + -t2v / -i2v / -r2v per job
      return null;
    case "qwen":
      if ((m = slug.match(/^qwen-image-(\d+)(\.\d+)?(-.+)?$/))) return { provider: "alibaba", model: fixed ?? `qwen-image-${m[1]}${m[2] ?? ".0"}${m[3] ?? ""}` };
      return null;
    case "x-ai":
      return { provider: "xai", model: fixed ?? slug };
    case "black-forest-labs":
      return { provider: "bfl", model: fixed ?? slug };
    case "openai":
      return /^gpt-image/.test(slug) ? { provider: "openai", model: fixed ?? slug } : null;
    case "elevenlabs":
      return { provider: "elevenlabs", model: fixed ?? slug.replace(/[-.]/g, "_") };
    case "minimax":
      if ((m = slug.match(/^hailuo-(\d+)(-max)?$/))) return { provider: "minimax", model: fixed ?? `MiniMax-H${m[1]}${m[2] ? "-Max" : ""}` };
      if (/^speech-/.test(slug)) return { provider: "minimax", model: fixed ?? slug };
      return null;
    case "google":
      if (/^lyria-/.test(slug) || /-tts$/.test(slug)) return { provider: "google", model: fixed ?? slug };
      return null;
    default:
      return fixed && config.nativeProviders?.[maker] ? { provider: config.nativeProviders[maker], model: fixed } : null;
  }
}

// Which key a model runs on right now. pref: "auto" (maker's key first) or "openrouter".
export function routeOf(familyId, tier, pref = "auto") {
  if (DUMMY) return "test";
  const t = tierOf(findFamily(familyId), tier);
  const n = nativeOf(t?.or);
  const maker = n && getKey(n.provider) ? n.provider : null;
  const or = getKey("openrouter") ? "openrouter" : null;
  return pref === "openrouter" ? or ?? maker : maker ?? or;
}

// The maker key a model could use (for the "Add your ... key" messages), or null.
export const makerOf = (familyId, tier) => nativeOf(tierOf(findFamily(familyId), tier)?.or)?.provider ?? null;

export function missingKey(familyId, tier) {
  if (routeOf(familyId, tier)) return "";
  const f = findFamily(familyId);
  const maker = makerOf(familyId, tier);
  return `No key for ${f?.name ?? familyId} yet. Add your OpenRouter key${maker ? ` or your ${label(maker)} key` : ""} in Flow: Settings, API keys.`;
}

// ---- what the Flow Plus panel offers ------------------------------------------------------------------------------
const RES_ORDER = ["720p", "1080p", "768p", "480p", "2K", "4K", "360p"];
const FLOW_RES = ["720p", "1080p"];
const videoResolutions = (t, route) => {
  const more = route === "openrouter" || route === "test" ? PIXEL_ONLY[t.or] : route ? NATIVE_RES[t.or] : null;
  return [...new Set([...(t.resolutions ?? []), ...(more ?? [])])];
};

// o: the saved panel choices for this model ({ tier, route, resolution, aspect, audio, seed, voice, ... }).
export function familyInfo(familyId, o = {}) {
  const f = findFamily(familyId);
  if (!f) return null;
  const t = tierOf(f, o.tier);
  const route = routeOf(familyId, t.tier, o.route);
  const n = nativeOf(t.or);
  const info = {
    type: f.type,
    name: f.name,
    tiers: f.tiers.map((x) => ({ value: x.tier, label: x.label })),
    tier: t.tier,
    route,
    maker: n?.provider ?? null,
    makerName: n ? label(n.provider) : null,
    canPickRoute: Boolean(!DUMMY && n && getKey(n.provider) && getKey("openrouter")),
    seed: Boolean(t.seed),
  };
  if (f.type === "video") {
    const all = videoResolutions(t, route);
    const flowRes = FLOW_RES.filter((r) => f.tiers.some((x) => videoResolutions(x, route).includes(r)));
    info.resolutions = flowRes.length ? flowRes : ["720p"]; // Flow's own buttons (any version)
    info.allResolutions = all;
    info.extraResolutions = all.filter((r) => !info.resolutions.includes(r));
    info.extraAspects = (t.aspects ?? []).filter((a) => a !== "16:9" && a !== "9:16");
    info.durations = t.durations ?? [];
    info.audio = Boolean(t.audio);
    info.promptExtend = route === "alibaba" && /^alibaba\/wan/.test(t.or);
    info.prices = Object.fromEntries(all.map((r) => [r, { sound: videoPerSecond(t.skus, r, true) ?? 0, silent: videoPerSecond(t.skus, r, false) ?? 0 }]));
    info.madeIn = pickResolution(info, ""); // for a size button Flow shows that this model does not have
  } else if (f.type === "image") {
    info.costs = t.costs ?? null; // dollars per picture by size (catalog.mjs pictureCosts); the panel picks the size
    info.inputImages = Boolean(t.inputImages);
    info.resolutions = route === "openrouter" || route === "test" ? t.resolutions ?? [] : [];
  } else {
    info.voices = t.voices ?? [];
    info.perChar = t.perChar;
  }
  return info;
}

// Old name, kept for older code: the Flow size buttons a video model shows right now.
export const offeredResolutions = (familyId, fallback) => familyInfo(familyId)?.resolutions ?? fallback;

// The size a video job really runs at: the panel's extra size, else Flow's pick, else the model's best fit.
export function pickResolution(info, flowRes, optRes) {
  const all = info?.allResolutions ?? [flowRes];
  if (optRes && all.includes(optRes)) return optRes;
  if (all.includes(flowRes)) return flowRes;
  return RES_ORDER.find((r) => all.includes(r)) ?? flowRes;
}
// -1 in a model's list means "let the model pick" (Seedance 2.5): only an exact -1 asks for it, so a short length
// never rounds to it.
export const pickDuration = (durations, secs) => {
  if (secs === -1 && durations?.includes(-1)) return -1;
  const real = (durations ?? []).filter((n) => n > 0);
  return real.length ? real.reduce((a, b) => (Math.abs(b - secs) < Math.abs(a - secs) ? b : a)) : secs;
};

export function estimateCost({ family, tier, seconds, resolution, audio = true }) {
  const t = tierOf(findFamily(family), tier);
  return seconds * (videoPerSecond(t?.skus, resolution, audio) ?? 0);
}

// ---- keys ---------------------------------------------------------------------------------------------------------
// Checks a key with a free call before saving it. -> { ok, message }. Only a clear "refused" counts as bad, so a
// network hiccup does not stop him from saving a good key.
const CHECK = {
  openrouter: () => [`${OPENROUTER}/key`],
  byteplus: () => [`${BASE.byteplus}/contents/generations/tasks?page_num=1&page_size=1`],
  alibaba: () => [`${BASE.alibaba}/api/v1/tasks?page_size=1`],
  xai: () => [`${BASE.xai}/api-key`],
  bfl: () => [`${BASE.bfl}/v1/credits`],
  openai: () => [`${BASE.openai}/models`],
  elevenlabs: () => [`${BASE.elevenlabs}/v1/models`],
  minimax: () => [`${BASE.minimax}/v1/get_voice`, { method: "POST", body: JSON.stringify({ voice_type: "system" }) }],
  google: () => [`${BASE.google}/models`],
};
export async function checkKey(provider, value) {
  if (DUMMY && value.startsWith("test-key")) return { ok: true, message: "Test key accepted." };
  const [url, extra = {}] = CHECK[provider]?.() ?? [];
  if (!url) return { ok: true, message: "Saved." };
  try {
    const r = await fetch(url, { ...extra, headers: { ...authFor(provider, value), "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => ({}));
    const why = j?.error?.message ?? j?.message ?? j?.detail?.message ?? j?.base_resp?.status_msg ?? `HTTP ${r.status}`;
    const refused = r.status === 401 || r.status === 403 || (r.status === 400 && /api key/i.test(why)) || [1004, 2049].includes(j?.base_resp?.status_code);
    if (refused) return { ok: false, message: `${label(provider)} refused this key: ${String(why).replace(/ Request id: .*/, "")}` };
    if (r.ok) return { ok: true, message: "Key works. Saved." };
    return { ok: true, message: `Saved. (Could not fully check it: HTTP ${r.status}.)` };
  } catch (e) {
    return { ok: true, message: `Saved. (Could not reach the server to check it: ${e.message})` };
  }
}

// ---- small helpers ------------------------------------------------------------------------------------------------
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".heic": "image/heic" };

// Pictures go to the model makers as base64, so their servers never need to reach Google or this Mac.
// Takes a web link (Flow's signed image links) or a file on this Mac.
// maxMP: the most megapixels the maker takes in one picture (INPUT_MP); a bigger picture goes as a smaller copy.
async function asDataUrl(url, maxMP) {
  if (!url) return url;
  let pic;
  if (url.startsWith("data:")) {
    const m = maxMP && url.match(/^data:([^;,]+);base64,(.*)$/s);
    if (!m) return url;
    pic = { type: m[1], data: Buffer.from(m[2], "base64") };
  } else if (!/^https?:/.test(url)) {
    const file = url.replace(/^file:\/\//, "").replace(/^~(?=\/)/, homedir());
    if (!existsSync(file)) throw new Error(`No such picture: ${url}`);
    pic = { type: MIME[extname(file).toLowerCase()] ?? "image/jpeg", data: readFileSync(file) };
  } else {
    const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Could not read an input picture (${r.status}).`);
    pic = { type: (r.headers.get("content-type") ?? "image/jpeg").split(";")[0].toLowerCase(), data: Buffer.from(await r.arrayBuffer()) };
  }
  if (maxMP) pic = fitPicture(pic, maxMP);
  return `data:${pic.type};base64,${pic.data.toString("base64")}`;
}

// The most pixels a maker takes in one input picture, in megapixels, by the maker's name on OpenRouter. FLUX 3 refused
// a 24.5 megapixel iPhone photo twice on 2026-11-27, on the OpenRouter route: first "Images[0] dimensions exceed 20
// megapixels", then, at 3774x5033, "Input image exceeds 16.0MP limit for FLUX 3. Image: 3774x5033 (18.1MP)". So its
// real limit is 16, and it counts a megapixel as 1,048,576 pixels. BFL's docs do not give the number.
// "inputMegapixels" in ~/.flow-plus/config.json adds or changes makers: { "openai": 16 }.
const INPUT_MP = { "black-forest-labs": 16, ...config.inputMegapixels };
const LEARNED = new Map(); // model -> a smaller limit that model named in a refusal, until the helper restarts
export const inputLimit = (orId) => {
  const known = [INPUT_MP[String(orId ?? "").split("/")[0]], LEARNED.get(orId)].filter((n) => n > 0);
  return known.length ? Math.min(...known) : null;
};
// The limit a maker named when it refused a picture for its size: the smallest megapixel number in the message (the
// other one is the picture's own size, which is bigger). null for any other error.
export const toldLimit = (e) => {
  const msg = String(e?.message ?? e ?? "");
  if (!/exceed|too (large|big)|limit|maximum/i.test(msg)) return null;
  const sizes = [...msg.matchAll(/(\d+(?:\.\d+)?)\s*(?:MP\b|megapixels?)/gi)].map((m) => Number(m[1])).filter((n) => n > 0);
  return sizes.length ? Math.min(...sizes) : null;
};

// A picture over the limit becomes a smaller copy of the same picture, a little under the limit, made by macOS's own
// sips (reads any picture type by its bytes and keeps a phone photo's rotation tag; checked 2026-11-27). A JPEG stays a
// JPEG, anything else becomes a PNG so see-through parts stay. If sips cannot read it, it goes as it is. Counting a
// megapixel as 1,000,000 pixels and aiming 5% under keeps it inside the limit whichever way the maker counts.
export function fitPicture(pic, maxMP) {
  const dir = mkdtempSync(join(tmpdir(), "flow-plus-fit-"));
  const src = join(dir, "in");
  try {
    writeFileSync(src, pic.data);
    const info = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", src], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
    const w = Number(/pixelWidth: (\d+)/.exec(info)?.[1]);
    const h = Number(/pixelHeight: (\d+)/.exec(info)?.[1]);
    if (!(w * h > maxMP * 1e6)) return pic;
    const jpeg = pictureType(pic.data) === "jpg";
    const out = join(dir, jpeg ? "out.jpg" : "out.png");
    const longSide = Math.floor(Math.max(w, h) * Math.sqrt((maxMP * 0.95e6) / (w * h)));
    execFileSync("sips", ["-Z", String(longSide), "-s", "format", jpeg ? "jpeg" : "png", ...(jpeg ? ["-s", "formatOptions", "95"] : []), src, "--out", out], { stdio: "ignore", timeout: 120_000 });
    const data = readFileSync(out);
    return data.length ? { type: jpeg ? "image/jpeg" : "image/png", data } : pic;
  } catch {
    return pic;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The Mac never got through to the maker: the name was not found, or the connection never opened. Nothing was ordered, so
// asking again cannot pay twice. (A connection that broke later may have delivered the order: that is never sent again.)
const neverSent = (e) => {
  const causes = [e?.cause, ...(e?.cause?.errors ?? [])].filter(Boolean);
  return causes.some((c) => c.code === "UND_ERR_CONNECT_TIMEOUT" || c.syscall === "connect" || c.syscall === "getaddrinfo" || /before secure TLS connection/.test(c.message));
};
const RETRY_MS = Number(process.env.FLOWPLUS_RETRY_MS ?? 2000);
// How long an order may take when nothing else is said: under the 115 seconds an agent's call may last (mcp.mjs), so the
// agent hears that the order may be paid.
const ORDER_MS = Number(process.env.FLOWPLUS_ORDER_MS ?? 105_000);
const MAYBE_PAID = " The order may have reached the maker, so it was not sent again by itself.";
// An order that ran out of time. Node gives no reason with that error. A question (GET) keeps Node's own words.
const tooLate = (e, url, method) =>
  method === "GET" || !["TimeoutError", "AbortError"].includes(e?.name) ? e : new Error(`fetch failed: no answer in time from ${new URL(url).host} (timeout).${MAYBE_PAID}`, { cause: e });
// fetch, for orders that cost money. Node only says "fetch failed" when the connection breaks, which is all that 4 of the 6
// failed FLUX pictures of December 2026 said, each within 2 seconds. An order that never left the Mac is sent again, up to
// 4 times in about 12 seconds. What still fails says why, and whether it is safe to order again.
async function reach(url, init, timeout, most = 4) {
  for (let tries = 1; ; tries++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      if (!e?.cause) throw tooLate(e, url, init.method);
      const unsent = neverSent(e);
      if (unsent && tries < most) {
        await sleep(RETRY_MS * tries);
        continue;
      }
      const why = e.cause.code ?? e.cause.message ?? "no reason given";
      const next = init.method === "GET" ? "" : unsent ? " Nothing was ordered or paid. Check the internet, then order again." : MAYBE_PAID;
      throw new Error(`fetch failed: ${unsent ? "no connection to" : "the connection broke while waiting for"} ${new URL(url).host} (${why}).${next}`, { cause: e.cause });
    }
  }
}

async function call(url, { method = "GET", provider = "openrouter", key, body, headers = {}, raw = false, timeout = method === "GET" ? 120_000 : ORDER_MS, tries }) {
  let target = url;
  const init = {
    method,
    headers: { ...authFor(provider, key), "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
    ...(provider === "bfl" ? { redirect: "manual" } : {}),
  };
  let r = await reach(target, init, timeout, tries);
  if (provider === "bfl") {
    for (let hops = 0; hops < 5 && [301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location"); hops++) {
      target = assertSafeBflPollingUrl(new URL(r.headers.get("location"), target).href).href;
      r = await reach(target, init, timeout, tries);
    }
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location")) {
      throw new Error("Refused Black Forest Labs redirect loop.");
    }
  }
  const late = (e) => {
    throw tooLate(e, target, method);
  };
  if (raw && r.ok) return { data: Buffer.from(await r.arrayBuffer().catch(late)), headers: r.headers };
  const text = await r.text().catch(late);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  const msg = json?.error?.message ?? (typeof json?.error === "string" ? json.error : undefined) ?? json?.message ?? json?.detail?.message ?? json?.raw;
  if (!r.ok) throw new Error(`${r.status}: ${typeof msg === "string" ? msg : JSON.stringify(json).slice(0, 300)}`);
  if (json?.base_resp?.status_code) throw new Error(`MiniMax ${json.base_resp.status_code}: ${json.base_resp.status_msg}`);
  return json;
}
const fetchBytes = async (url, headers = {}) => {
  let current = assertSafeMediaUrl(url);
  let currentHeaders = headers;
  for (let hops = 0; hops < 6; hops++) {
    const r = await fetch(current.href, { headers: currentHeaders, redirect: "manual", signal: AbortSignal.timeout(300_000) });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location")) {
      const next = assertSafeMediaUrl(new URL(r.headers.get("location"), current).href);
      if (next.origin !== current.origin) {
        currentHeaders = Object.fromEntries(Object.entries(currentHeaders).filter(([k]) => !/^(authorization|x-key|xi-api-key|x-goog-api-key)$/i.test(k)));
      }
      current = next;
      continue;
    }
    if (!r.ok) throw new Error(`Could not download the result (${r.status}).`);
    return { data: Buffer.from(await r.arrayBuffer()), mime: (r.headers.get("content-type") ?? "").split(";")[0] };
  }
  throw new Error("Could not download the result (too many redirects).");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A short internet drop or a busy maker server, not a real "no" (call() errors start "503: ...", fetchBytes errors end
// "(503)."): a clip that is already paid for is asked about again. A 401, 402 or 403 is about our key (refused, below). A 404 is a real answer and fails.
// MiniMax answers 200 with its own code; these are its "retry later" ones (platform.minimax.io/docs/api-reference/errorcode).
const MINIMAX_LATER = new Set([1000, 1001, 1002, 1024, 1033, 1039, 1041, 1045, 2045, 2046, 2047, 2064, 2066]);
export function passing(e) {
  const msg = String(e?.message ?? e);
  const status = Number(msg.match(/^(\d{3}):/)?.[1] ?? msg.match(/\((\d{3})\)\.?$/)?.[1] ?? 0);
  const mini = msg.match(/^MiniMax (\d+):/);
  if (mini) return MINIMAX_LATER.has(Number(mini[1]));
  if (status) return status === 408 || status === 429 || status >= 500;
  return /fetch failed|aborted|timeout|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|other side closed|^terminated$/i.test(msg)
    || /ECONN|UND_ERR_SOCKET|other side closed/i.test(`${e?.cause?.code} ${e?.cause?.message}`);
}
// The maker refuses our key or our account, and says nothing about the clip: the Keychain gave no key for a moment, the
// key is revoked or at its limit, or the credit is gone. A paid clip can still be collected once that is settled.
// (MiniMax: 1004 and 2049 are the key, 1008 is the balance.)
export const refused = (e) => /^(40[123]:|MiniMax (1004|1008|2049):)/.test(String(e?.message ?? e));
// A finished clip whose download is refused (fetchBytes): the maker's link ran out, or our key was missing for a moment.
export const staleLink = (e) => /^Could not download the result \((40[1234]|410)\)/.test(String(e?.message ?? e));
// A guessed maker model name that the maker does not know: try OpenRouter instead (when that key is saved).
const wrongModel = (e) => /\b(400|404)\b/.test(e.message) && /model|not.?found|does not exist|unknown|invalid/i.test(e.message);

// Picture sizes for makers that want pixels instead of a shape.
const PIXELS = {
  openai: { "1:1": "1024x1024", "16:9": "1792x1008", "9:16": "1008x1792", "4:3": "1536x1152", "3:4": "1152x1536" },
  byteplus: { "1:1": "2048x2048", "16:9": "2560x1440", "9:16": "1440x2560", "4:3": "2304x1728", "3:4": "1728x2304" },
  alibaba: { "1:1": "2048*2048", "16:9": "2048*1152", "9:16": "1152*2048", "4:3": "2048*1536", "3:4": "1536*2048" },
};

// ---- video --------------------------------------------------------------------------------------------------------
// spec: { family, tier, route, prompt, seconds, resolution, aspect, firstFrame?, lastFrame?, references?[], videoRefs?[],
//         audio?, seed?, promptExtend? (Wan with the Alibaba key) }
// OpenRouter takes a video as a reference asset: { type: "video_url", video_url: { url } } (checked 2026-11-22; only
// BytePlus Seedance 2 and newer honor it today). A maker's own video API has not been tried with a video, so that case
// goes through OpenRouter instead of guessing.
export function referenceParts(references = [], videoRefs = []) {
  const parts = references.map((url) => ({ type: "image_url", image_url: { url } }));
  for (const url of videoRefs) parts.push({ type: "video_url", video_url: { url } });
  return parts;
}
export async function createTask(spec) {
  const frames = spec.firstFrame || spec.lastFrame;
  if (DUMMY) {
    // Reads the input pictures exactly like the real path does, so tests prove they arrive (sizes are logged).
    const size = async (u) => (u ? (await asDataUrl(u)).length : 0);
    const inputs = { first: await size(spec.firstFrame), last: await size(spec.lastFrame), refs: await Promise.all((spec.references ?? []).map(size)), videos: await Promise.all((spec.videoRefs ?? []).map(size)) };
    return { provider: "dummy", id: `dummy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, started: Date.now(), spec, inputs };
  }
  const f = findFamily(spec.family);
  if (!f) throw new Error(`Flow Plus no longer has the model ${spec.family}.`);
  const t = tierOf(f, spec.tier);
  const route = routeOf(f.id, t.tier, spec.route);
  if (!route) throw new Error(missingKey(f.id, t.tier));
  const estimate = estimateCost({ family: f.id, tier: t.tier, seconds: spec.seconds, resolution: spec.resolution, audio: spec.audio !== false });
  if (spec.videoRefs?.length && route !== "openrouter") {
    const r = await orVideo(spec, t, frames);
    return { ...r, estimate, note: "A clip was sent, so OpenRouter ran this one (that route takes video; a maker's own key route has not been tried with a clip)." };
  }
  if (route === "openrouter") return { ...(await orVideo(spec, t, frames)), estimate };
  const n = nativeOf(t.or);
  const lost = (NOT_SENT[n.provider] ?? []).filter((k) => spec[k]?.length).map((k) => (k === "lastFrame" ? "an end picture" : "reference pictures"));
  if (lost.length) {
    const why = `Flow Plus cannot send ${lost.join(" or ")} on the ${label(n.provider)} key`;
    if (spec.route === "maker" || !getKey("openrouter")) throw new Error(`${why}. Nothing was ordered. Leave ${lost.length > 1 ? "them" : "that"} out${spec.route === "maker" ? "" : ", or add an OpenRouter key"}.`);
    return { ...(await orVideo(spec, t, frames)), estimate, note: `${why}, so OpenRouter ran this one.` };
  }
  try {
    return { ...(await NATIVE_VIDEO[n.provider](spec, n.model, frames)), estimate };
  } catch (e) {
    if (spec.route !== "maker" && getKey("openrouter") && wrongModel(e)) return { ...(await orVideo(spec, t, frames)), estimate, note: `${label(n.provider)}: ${e.message}` };
    throw e;
  }
}

async function orVideo(spec, t, frames) {
  const key = getKey("openrouter");
  const size = exactSize(t, spec.resolution, spec.aspect);
  if (!t.resolutions.includes(spec.resolution) && !size)
    throw new Error(`OpenRouter only has ${videoResolutions(t, "openrouter").join(", ")} for this model. Pick one of those${nativeOf(t.or) ? `, or add the ${label(nativeOf(t.or).provider)} key` : ""}.`);
  if (!frames && !spec.videoRefs?.length && t.aspects.length && !t.aspects.includes(spec.aspect)) throw new Error(`OpenRouter has no ${spec.aspect} for this model. Pick another shape.`);
  if (spec.lastFrame && !t.frames.includes("last_frame")) throw new Error("This model cannot take an end frame. Use a start frame only.");
  const frameImages = [];
  if (spec.firstFrame) frameImages.push({ type: "image_url", image_url: { url: await asDataUrl(spec.firstFrame) }, frame_type: "first_frame" });
  if (spec.lastFrame) frameImages.push({ type: "image_url", image_url: { url: await asDataUrl(spec.lastFrame) }, frame_type: "last_frame" });
  const refUrls = [];
  for (const ref of spec.references ?? []) refUrls.push(await asDataUrl(ref));
  const referenceAssets = referenceParts(refUrls, spec.videoRefs ?? []);
  const body = {
    model: t.or,
    prompt: spec.prompt,
    // A clip in the prompt: Seedance decides itself whether it is an edit, and an edit refuses any length but -1 (the
    // new clip follows the input clip: "`duration` must be -1", seen live 2026-11-22). -1 is also fine when Seedance
    // reads it as a reference instead (it then picks the length), so a clip always goes with -1.
    duration: spec.videoRefs?.length && t.durations?.includes(-1) ? -1 : pickDuration(t.durations, spec.seconds),
    // An exact size stands in for both size and shape (OpenRouter refuses the pair next to it).
    ...(size ? { size } : { resolution: spec.resolution, ...(frames || spec.videoRefs?.length ? {} : { aspect_ratio: spec.aspect }) }), // a clip, or a start / end frame, sets the shape
    ...(frameImages.length ? { frame_images: frameImages } : {}),
    ...(referenceAssets.length ? { input_references: referenceAssets } : {}),
    ...(t.audio ? { generate_audio: spec.audio ?? true } : {}),
    ...(t.seed && Number.isInteger(spec.seed) ? { seed: spec.seed } : {}),
  };
  const res = await call(`${OPENROUTER}/videos`, { method: "POST", key, body });
  if (!res?.id) throw new Error(`OpenRouter did not return a job id: ${JSON.stringify(res).slice(0, 200)}`);
  return { provider: "openrouter", id: res.id, family: spec.family, resolution: spec.resolution };
}

// Pictures these makers' own functions below have no place for. createTask never drops them from a paid order.
const NOT_SENT = { xai: ["lastFrame", "references"], bfl: ["references"], minimax: ["references"] };
const NATIVE_VIDEO = {
  async byteplus(spec, model, frames) {
    const content = [{ type: "text", text: spec.prompt }];
    if (spec.firstFrame) content.push({ type: "image_url", image_url: { url: await asDataUrl(spec.firstFrame) }, role: "first_frame" });
    if (spec.lastFrame) content.push({ type: "image_url", image_url: { url: await asDataUrl(spec.lastFrame) }, role: "last_frame" });
    for (const ref of spec.references ?? []) content.push({ type: "image_url", image_url: { url: await asDataUrl(ref) }, role: "reference_image" });
    const body = {
      model,
      content,
      resolution: spec.resolution,
      ratio: frames ? "adaptive" : spec.aspect, // Seedance only takes "adaptive" with start / end frames
      duration: spec.seconds,
      generate_audio: spec.audio ?? true,
      watermark: false,
      ...(Number.isInteger(spec.seed) ? { seed: spec.seed } : {}),
    };
    const res = await call(`${BASE.byteplus}/contents/generations/tasks`, { method: "POST", provider: "byteplus", key: getKey("byteplus"), body });
    return { provider: "byteplus", id: res.id, resolution: spec.resolution };
  },

  async alibaba(spec, model, frames) {
    const wan = /^wan/.test(model);
    const media = [];
    if (spec.firstFrame) media.push({ type: "first_frame", url: await asDataUrl(spec.firstFrame) });
    if (spec.lastFrame) media.push({ type: "last_frame", url: await asDataUrl(spec.lastFrame) });
    for (const ref of spec.references ?? []) media.push({ type: "reference_image", url: await asDataUrl(ref) });
    // HappyHorse has one model name per job kind.
    const name = wan ? model : `${model}-${spec.references?.length ? "r2v" : frames ? "i2v" : "t2v"}`;
    const body = {
      model: name,
      input: { prompt: spec.prompt, ...(media.length ? { media } : {}) },
      parameters: {
        resolution: spec.resolution.toUpperCase(),
        ...(frames ? (wan ? { ratio: "adaptive" } : {}) : { ratio: spec.aspect }),
        duration: spec.seconds,
        watermark: false,
        ...(wan ? { audio: spec.audio ?? true, prompt_extend: spec.promptExtend ?? true } : {}),
        ...(Number.isInteger(spec.seed) ? { seed: spec.seed } : {}),
      },
    };
    const res = await call(`${BASE.alibaba}/api/v1/services/aigc/video-generation/video-synthesis`, {
      method: "POST", provider: "alibaba", key: getKey("alibaba"), body, headers: { "X-DashScope-Async": "enable" },
    });
    const id = res?.output?.task_id;
    if (!id) throw new Error(`Alibaba did not return a task id: ${JSON.stringify(res).slice(0, 200)}`);
    return { provider: "alibaba", id, model: name, resolution: spec.resolution };
  },

  async xai(spec, model) {
    const body = {
      model,
      prompt: spec.prompt,
      duration: spec.seconds,
      resolution: spec.resolution,
      ...(spec.firstFrame ? { image: { url: await asDataUrl(spec.firstFrame) } } : { aspect_ratio: spec.aspect }),
    };
    const res = await call(`${BASE.xai}/videos/generations`, { method: "POST", provider: "xai", key: getKey("xai"), body });
    if (!res?.request_id) throw new Error(`xAI did not return a job id: ${JSON.stringify(res).slice(0, 200)}`);
    return { provider: "xai", id: res.request_id };
  },

  async bfl(spec, model, frames) {
    const res = { "720p": "hd", "1080p": "fhd", "2K": "qhd", "4K": "uhd" }[spec.resolution] ?? "hd";
    const first = spec.firstFrame && (await asDataUrl(spec.firstFrame));
    const last = spec.lastFrame && (await asDataUrl(spec.lastFrame));
    const body = {
      mode: frames ? "i2v" : "t2v",
      prompt: spec.prompt,
      duration: spec.seconds,
      resolution: res,
      generate_audio: spec.audio ?? true,
      ...(frames ? { keyframes: last ? [first, last] : first } : { aspect_ratio: spec.aspect }),
    };
    const r = await call(`${BASE.bfl}/v1/${model}`, { method: "POST", provider: "bfl", key: getKey("bfl"), body });
    if (!r?.polling_url) throw new Error(`Black Forest Labs did not return a job: ${JSON.stringify(r).slice(0, 200)}`);
    assertSafeBflPollingUrl(r.polling_url);
    return { provider: "bfl", id: r.id, poll: r.polling_url };
  },

  async minimax(spec, model, frames) {
    const content = [{ type: "text", text: spec.prompt }];
    if (spec.firstFrame) content.push({ type: "image_url", image_url: { url: await asDataUrl(spec.firstFrame) }, role: "first_frame" });
    if (spec.lastFrame) content.push({ type: "image_url", image_url: { url: await asDataUrl(spec.lastFrame) }, role: "last_frame" });
    const body = { model, content, resolution: spec.resolution.toUpperCase(), duration: spec.seconds, ...(frames ? {} : { ratio: spec.aspect }) };
    const r = await call(`${BASE.minimax}/v2/video_generation`, { method: "POST", provider: "minimax", key: getKey("minimax"), body });
    if (!r?.task_id) throw new Error(`MiniMax did not return a job id: ${JSON.stringify(r).slice(0, 200)}`);
    return { provider: "minimax", id: r.task_id };
  },
};

// -> { status: "running" | "done" | "failed", videoUrl?, error?, cost? (US dollars) }
// One try, no longer than `timeout`: both callers ask again by themselves every few seconds.
export async function pollTask(task, timeout = 120_000) {
  const ask = (url, opts) => call(url, { ...opts, tries: 1, timeout });
  if (task.provider === "dummy") return pollDummy(task);
  const est = task.estimate ?? null;

  if (task.provider === "byteplus") {
    const r = await ask(`${BASE.byteplus}/contents/generations/tasks/${task.id}`, { provider: "byteplus", key: getKey("byteplus") });
    if (r.status === "succeeded") {
      const tokens = r.usage?.completion_tokens ?? r.usage?.total_tokens;
      return { status: "done", videoUrl: r.content?.video_url, cost: tokens ? (tokens / 1e6) * 10.7 : est };
    }
    if (["failed", "cancelled", "expired"].includes(r.status)) return { status: "failed", error: r.error?.message ?? `Seedance ${r.status}` };
    return { status: "running" };
  }

  if (task.provider === "alibaba") {
    const r = await ask(`${BASE.alibaba}/api/v1/tasks/${task.id}`, { provider: "alibaba", key: getKey("alibaba") });
    const s = r.output?.task_status;
    if (s === "SUCCEEDED") return { status: "done", videoUrl: r.output?.video_url, cost: est };
    if (["FAILED", "CANCELED", "UNKNOWN"].includes(s)) return { status: "failed", error: r.output?.message ?? r.output?.code ?? `Alibaba ${s}` };
    return { status: "running" };
  }

  if (task.provider === "xai") {
    const r = await ask(`${BASE.xai}/videos/${task.id}`, { provider: "xai", key: getKey("xai") });
    if (r.status === "done" || r.video?.url) return { status: "done", videoUrl: r.video?.url, cost: est };
    if (["failed", "expired"].includes(r.status)) return { status: "failed", error: r.error?.message ?? r.error ?? `Grok ${r.status}` };
    return { status: "running" };
  }

  if (task.provider === "bfl") {
    assertSafeBflPollingUrl(task.poll);
    const r = await ask(task.poll, { provider: "bfl", key: getKey("bfl") });
    if (r.status === "Ready") return { status: "done", videoUrl: r.result?.sample, cost: est };
    if (["Pending", "Reasoning", "Generating"].includes(r.status)) return { status: "running" };
    return { status: "failed", error: `FLUX: ${r.status}` };
  }

  if (task.provider === "minimax") {
    const r = await ask(`${BASE.minimax}/v2/query/video_generation/${task.id}`, { provider: "minimax", key: getKey("minimax") });
    const s = r.task?.status ?? r.status;
    if (s === "succeeded") return { status: "done", videoUrl: r.task?.content?.url, cost: est };
    if (s === "failed") return { status: "failed", error: r.task?.error?.message ?? "MiniMax failed" };
    return { status: "running" };
  }

  if (task.provider === "openrouter") {
    const r = await ask(`${OPENROUTER}/videos/${task.id}`, { key: getKey("openrouter") });
    if (r.status === "completed") return { status: "done", videoUrl: `${OPENROUTER}/videos/${task.id}/content`, cost: r.usage?.cost ?? est };
    if (["failed", "cancelled", "expired"].includes(r.status)) return { status: "failed", error: r.error?.message ?? r.error ?? `OpenRouter ${r.status}` };
    return { status: "running" };
  }
  throw new Error(`Unknown provider ${task.provider}`);
}

export async function downloadVideo(url, file, opts = {}) {
  if (typeof url !== "string" || !url) throw new Error("Missing video URL.");
  if (url.startsWith("file://")) {
    if (opts?.allowLocalFile === true || DUMMY) return copyFileSync(url.slice(7), file);
    throw new Error("Refused to copy a local file:// URL from a remote provider.");
  }
  assertSafeMediaUrl(url);
  // OpenRouter's download link needs the key; the makers' links are signed and need nothing.
  const auth = url.startsWith(`${OPENROUTER}/`) ? { Authorization: `Bearer ${getKey("openrouter")}` } : {};
  writeFileSync(file, (await fetchBytes(url, auth)).data);
}

// ---- pictures -----------------------------------------------------------------------------------------------------
// spec: { family, tier, route, prompt, aspect ("1:1" | "16:9" | "9:16" | "4:3" | "3:4"), resolution? ("1K" | "2K" | "4K"), seed?,
//         inputs?: [picture links] }
// -> { images: [{ data: Buffer, mime }], cost (US dollars or null) }
export async function makeImages(spec) {
  if (DUMMY) return dummyImage(spec);
  const f = findFamily(spec.family);
  if (!f) throw new Error(`Flow Plus no longer has the model ${spec.family}.`);
  const t = tierOf(f, spec.tier);
  const route = routeOf(f.id, t.tier, spec.route);
  if (!route) throw new Error(missingKey(f.id, t.tier));
  const send = async (inputs) => {
    if (route === "openrouter") return orImage(spec, t, inputs);
    const n = nativeOf(t.or);
    try {
      const images = await NATIVE_IMAGE[n.provider](spec, n.model, inputs);
      if (!images.length) throw new Error(`${label(n.provider)} sent no picture back.`);
      // Makers' own APIs send no price back and make their own size, so only a model with one sure price (no size
      // choice, one price line on OpenRouter, same list price) gets a cost here.
      const [low, high] = t.costs?.[""] ?? [];
      return { images, cost: low != null && low === high ? low : null };
    } catch (e) {
      if (spec.route !== "maker" && getKey("openrouter") && wrongModel(e)) return orImage(spec, t, inputs);
      throw e;
    }
  };
  // A maker that refuses a picture for its size names its limit in the refusal. Flow Plus then shrinks to that and
  // sends again by itself (a refusal costs nothing), and remembers the limit for that model (LEARNED).
  let limit = inputLimit(t.or);
  for (let tries = 0; ; tries++) {
    const inputs = [];
    for (const u of spec.inputs ?? []) inputs.push(await asDataUrl(u, limit));
    try {
      return await send(inputs);
    } catch (e) {
      const told = toldLimit(e);
      if (!inputs.length || !told || tries >= 2 || (limit && told >= limit)) throw e;
      limit = told;
      LEARNED.set(t.or, told);
    }
  }
}

async function orImage(spec, t, inputs) {
  const body = {
    model: t.or,
    prompt: spec.prompt,
    n: 1,
    aspect_ratio: spec.aspect,
    ...(t.resolutions?.length ? { resolution: t.resolutions.includes(spec.resolution) ? spec.resolution : t.resolutions[0] } : {}),
    ...(inputs.length ? { input_references: inputs.map((url) => ({ type: "image_url", image_url: { url } })) } : {}),
    ...(t.seed && Number.isInteger(spec.seed) ? { seed: spec.seed } : {}),
  };
  const send = () => call(`${OPENROUTER}/images`, { method: "POST", key: getKey("openrouter"), body, timeout: 300_000 });
  let r;
  try {
    r = await send();
  } catch (e) {
    // OpenRouter's lists have been wrong about which models take a seed (catalog.mjs), and a seed is only a nice-to-have
    // (Flow sends a random one with every picture), so a refused seed gets one more try without it. "seed" inside a
    // model id ("bytedance-seed/...") does not count.
    if (!("seed" in body) || !/^4\d\d:/.test(e.message) || !/(^|[^\w/-])seed\b/i.test(e.message)) throw e;
    delete body.seed;
    r = await send();
  }
  const images = (r.data ?? []).filter((d) => d.b64_json).map((d) => ({ data: Buffer.from(d.b64_json, "base64"), mime: d.media_type ?? "image/png" }));
  if (!images.length) throw new Error(`OpenRouter sent no picture back: ${JSON.stringify(r).slice(0, 200)}`);
  return { images, cost: r.usage?.cost ?? null };
}

// ---- picture files --------------------------------------------------------------------------------------------------
// "png" | "jpg" | "webp", read from the file's first bytes (surer than the type a server names).
export const pictureType = (buf) =>
  buf?.[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG" ? "png" : buf?.[0] === 0xff && buf[1] === 0xd8 ? "jpg" : buf?.toString("latin1", 8, 12) === "WEBP" ? "webp" : "png";

// Keeps a picture in dir (Movies, Flow Plus, Pictures) the moment it is made, so a paid picture is never lost: on
// 2026-11-12 two paid 4K FLUX pictures ($0.61 each) were gone because Flow would not take them. Named like the agents'
// pictures (mcp.mjs): "2026-11-12 FLUX edit the name on this paper 3f2a9c1b.png". -> the file's path
export function keepPicture(img, title, dir) {
  mkdirSync(dir, { recursive: true });
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const words = String(title ?? "").normalize("NFKD").replace(/[^\x20-\x7e]/g, " ").replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const file = join(dir, `${day} ${words || "Flow Plus picture"} ${randomUUID().slice(0, 8)}.${pictureType(img.data)}`);
  writeFileSync(file, img.data);
  return file;
}

// What goes into Flow: a big PNG becomes a JPEG with the same pixels and about a quarter of the bytes (a 4K FLUX 3
// picture, 3072 x 5456: 27.9 MB PNG, 6.4 MB JPEG at quality 92, made in 0.4 s by macOS's own sips, 2026-11-12), so it
// reaches Flow much sooner. The PNG stays on the Mac (keepPicture). Anything else goes in as it is.
const BIG_PICTURE = 8 * 1024 * 1024;
export function pictureForFlow(img, file) {
  if (img.data.length < BIG_PICTURE || pictureType(img.data) !== "png") return img;
  const jpg = join(tmpdir(), `flow-plus-${randomUUID()}.jpg`);
  try {
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "92", file, "--out", jpg], { stdio: "ignore", timeout: 60_000 });
    const data = readFileSync(jpg);
    return data.length && data.length < img.data.length ? { data, mime: "image/jpeg" } : img;
  } catch {
    return img; // the PNG still goes in, only slower
  } finally {
    rmSync(jpg, { force: true });
  }
}

const b64 = (d) => ({ data: Buffer.from(d.b64_json, "base64"), mime: "image/png" });
const NATIVE_IMAGE = {
  async openai(spec, model, inputs) {
    const key = getKey("openai");
    const size = PIXELS.openai[spec.aspect] ?? "1024x1024";
    const r = inputs.length
      ? await call(`${BASE.openai}/images/edits`, { method: "POST", provider: "openai", key, body: { model, prompt: spec.prompt, images: inputs.map((image_url) => ({ image_url })), size }, timeout: 300_000 })
      : await call(`${BASE.openai}/images/generations`, { method: "POST", provider: "openai", key, body: { model, prompt: spec.prompt, n: 1, size }, timeout: 300_000 });
    return (r.data ?? []).filter((d) => d.b64_json).map(b64);
  },

  async xai(spec, model, inputs) {
    const key = getKey("xai");
    const r = inputs.length
      ? await call(`${BASE.xai}/images/edits`, { method: "POST", provider: "xai", key, body: { model, prompt: spec.prompt, images: inputs.slice(0, 5).map((url) => ({ url })), response_format: "b64_json" }, timeout: 300_000 })
      : await call(`${BASE.xai}/images/generations`, { method: "POST", provider: "xai", key, body: { model, prompt: spec.prompt, n: 1, aspect_ratio: spec.aspect, response_format: "b64_json" }, timeout: 300_000 });
    return (r.data ?? []).filter((d) => d.b64_json).map(b64);
  },

  async bfl(spec, model, inputs) {
    const key = getKey("bfl");
    const klein = /klein/.test(model);
    const body = {
      prompt: spec.prompt,
      aspect_ratio: spec.aspect,
      ...(inputs.length ? { images: inputs.slice(0, 10) } : {}),
      ...(klein && Number.isInteger(spec.seed) ? { seed: spec.seed } : {}),
    };
    const job = await call(`${BASE.bfl}/v1/${model}`, { method: "POST", provider: "bfl", key, body });
    assertSafeBflPollingUrl(job?.polling_url);
    let last; // what went wrong in the newest check
    for (let i = 0; i < 120; i++) {
      await sleep(1500);
      let r;
      try {
        r = await call(job.polling_url, { provider: "bfl", key, tries: 1, timeout: 20_000 });
        if (r.status === "Ready") return [await fetchBytes(r.result?.sample)]; // a signed link: no key
        last = null;
      } catch (e) {
        // The picture is paid: a busy server or a link that ran out is asked again, which gives a fresh link.
        if (!passing(e) && !staleLink(e)) throw e;
        last = e;
        continue;
      }
      if (!["Pending", "Reasoning", "Generating"].includes(r.status)) throw new Error(`FLUX: ${r.status}`);
    }
    throw last ?? new Error("FLUX took longer than 3 minutes.");
  },

  async byteplus(spec, model, inputs) {
    const body = {
      model,
      prompt: spec.prompt,
      size: PIXELS.byteplus[spec.aspect] ?? "2K",
      response_format: "b64_json",
      watermark: false,
      ...(inputs.length ? { image: inputs.length === 1 ? inputs[0] : inputs.slice(0, 10) } : {}),
    };
    const r = await call(`${BASE.byteplus}/images/generations`, { method: "POST", provider: "byteplus", key: getKey("byteplus"), body, timeout: 300_000 });
    return (r.data ?? []).filter((d) => d.b64_json).map(b64);
  },

  async alibaba(spec, model, inputs) {
    const content = [...inputs.slice(0, 3).map((image) => ({ image })), { text: spec.prompt }];
    const body = {
      model,
      input: { messages: [{ role: "user", content }] },
      parameters: { size: PIXELS.alibaba[spec.aspect] ?? "2048*2048", n: 1, watermark: false, prompt_extend: true },
    };
    const r = await call(`${BASE.alibaba}/api/v1/services/aigc/multimodal-generation/generation`, { method: "POST", provider: "alibaba", key: getKey("alibaba"), body, timeout: 300_000 });
    const urls = (r.output?.choices ?? []).flatMap((c) => c.message?.content ?? []).map((c) => c.image).filter(Boolean);
    return Promise.all(urls.map((u) => fetchBytes(u)));
  },
};

// ---- voice and music ----------------------------------------------------------------------------------------------
// spec: { family, tier, route, text, voice? } -> { data: Buffer, ext ("mp3" | "wav"), cost (US dollars or null) }
export async function makeAudio(spec) {
  if (DUMMY) return dummyAudio(spec);
  const f = findFamily(spec.family);
  if (!f) throw new Error(`Flow Plus no longer has the model ${spec.family}.`);
  const t = tierOf(f, spec.tier);
  const route = routeOf(f.id, t.tier, spec.route);
  if (!route) throw new Error(missingKey(f.id, t.tier));
  const voice = spec.voice && (t.voices ?? []).includes(spec.voice) ? spec.voice : t.voices?.[0];
  const guess = t.perChar ? t.perChar * spec.text.length : null;
  if (route === "openrouter") return f.type === "music" ? orMusic(spec, t) : orSpeech(spec, t, voice, guess);
  const n = nativeOf(t.or);
  try {
    return { ...(await NATIVE_AUDIO[n.provider](spec, n.model, voice, f.type)), cost: guess };
  } catch (e) {
    if (spec.route !== "maker" && getKey("openrouter") && wrongModel(e)) return f.type === "music" ? orMusic(spec, t) : orSpeech(spec, t, voice, guess);
    throw e;
  }
}

async function orSpeech(spec, t, voice, guess) {
  const key = getKey("openrouter");
  // Gemini voices only come back as raw 24 kHz audio ("pcm"), which is wrapped into a .wav below.
  const pcm = /^google\/gemini/.test(t.or);
  const body = { model: t.or, input: spec.text, response_format: pcm ? "pcm" : "mp3", ...(voice ? { voice } : {}) };
  const r = await call(`${OPENROUTER}/audio/speech`, { method: "POST", key, body, raw: true, timeout: 300_000 });
  // OpenRouter puts the price on a separate record a moment later.
  let cost = guess;
  const id = r.headers.get("x-generation-id");
  if (id) {
    for (let i = 0; i < 3; i++) {
      await sleep(1500);
      const g = await call(`${OPENROUTER}/generation?id=${encodeURIComponent(id)}`, { key }).catch(() => null);
      if (g?.data?.total_cost != null) {
        cost = g.data.total_cost;
        break;
      }
    }
  }
  return pcm ? { data: wav(r.data), ext: "wav", cost } : { data: r.data, ext: "mp3", cost };
}

// Music (Lyria) comes back from OpenRouter's chat route as base64 audio. OpenRouter only sends audio
// when the answer is streamed, so the pieces are read off the stream ("data: {...}" lines) and joined.
async function orMusic(spec, t) {
  const body = { model: t.or, messages: [{ role: "user", content: spec.text }], modalities: ["text", "audio"], stream: true };
  const r = await fetch(`${OPENROUTER}/chat/completions`, {
    method: "POST",
    headers: { ...authFor("openrouter", getKey("openrouter")), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(600_000),
  });
  if (!r.ok) {
    const text = await r.text();
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text)?.error?.message ?? msg;
    } catch {}
    throw new Error(`${r.status}: ${msg}`);
  }
  const pieces = [];
  let fmt = null;
  let cost = null;
  let rest = "";
  const take = (line) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j.error) throw new Error(`OpenRouter: ${j.error.message ?? JSON.stringify(j.error).slice(0, 200)}`);
    for (const c of j.choices ?? []) {
      const a = c.delta?.audio ?? c.message?.audio;
      if (a?.data) pieces.push(a.data);
      if (a?.format) fmt = a.format;
    }
    if (j.usage?.cost != null) cost = j.usage.cost;
  };
  const decoder = new TextDecoder();
  for await (const chunk of r.body) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split(/\r?\n/);
    rest = lines.pop();
    lines.forEach((l) => take(l.trim()));
  }
  take(rest.trim());
  if (!pieces.length) throw new Error("OpenRouter sent no music back.");
  // Each piece is usually its own base64 string; if they are slices of one long string, join them first.
  const padded = pieces.slice(0, -1).some((p) => p.includes("="));
  const data = padded ? Buffer.concat(pieces.map((p) => Buffer.from(p, "base64"))) : Buffer.from(pieces.join(""), "base64");
  const head = data.subarray(0, 4).toString("latin1");
  if (head === "RIFF") return { data, ext: "wav", cost };
  if (head.startsWith("ID3") || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)) return { data, ext: "mp3", cost };
  if (fmt === "wav" || fmt === "mp3") return { data, ext: fmt, cost };
  // No file header: raw 16-bit audio, which Lyria sends at 48 kHz stereo.
  return { data: wav(data, 48000, 2), ext: "wav", cost };
}

// 16-bit PCM (Gemini voices send 24 kHz mono) -> a .wav file.
function wav(pcm, rate = 24000, channels = 1) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2 * channels, 28);
  h.writeUInt16LE(2 * channels, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

let elevenVoices = null;
const NATIVE_AUDIO = {
  async elevenlabs(spec, model, voice) {
    const key = getKey("elevenlabs");
    // OpenRouter names Eleven voices ("george"); the Eleven API wants the voice id.
    const requested = spec.voice || voice;
    let id = "JBFqnCBsd6RMkjVDRZzb"; // George only when no voice was requested or listed
    if (requested) {
      const voices = elevenVoices ?? (await call(`${BASE.elevenlabs}/v1/voices`, { provider: "elevenlabs", key })).voices ?? [];
      const name = requested.toLowerCase();
      const match = voices.find((x) => x.voice_id === requested || x.name?.toLowerCase() === name)
        ?? voices.find((x) => x.name?.toLowerCase().split(/[\s-]/)[0] === name);
      if (!match?.voice_id) {
        elevenVoices = null;
        throw new Error("ElevenLabs could not find the selected voice.");
      }
      elevenVoices = voices;
      id = match.voice_id;
    }
    const r = await call(`${BASE.elevenlabs}/v1/text-to-speech/${id}?output_format=mp3_44100_128`, {
      method: "POST", provider: "elevenlabs", key, body: { text: spec.text, model_id: model }, raw: true, timeout: 300_000,
    });
    return { data: r.data, ext: "mp3" };
  },

  async xai(spec, _model, voice) {
    const body = { text: spec.text, voice_id: voice ?? "eve", language: "auto", output_format: { codec: "mp3", sample_rate: 24000, bit_rate: 128000 } };
    const r = await call(`${BASE.xai}/tts`, { method: "POST", provider: "xai", key: getKey("xai"), body, raw: true, timeout: 300_000 });
    return { data: r.data, ext: "mp3" };
  },

  async minimax(spec, model, voice) {
    const body = {
      model,
      text: spec.text,
      stream: false,
      output_format: "url",
      voice_setting: { voice_id: voice ?? "English_expressive_narrator", speed: 1, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
    };
    const r = await call(`${BASE.minimax}/v1/t2a_v2`, { method: "POST", provider: "minimax", key: getKey("minimax"), body, timeout: 300_000 });
    if (!r.data?.audio) throw new Error(`MiniMax sent no audio back: ${JSON.stringify(r).slice(0, 200)}`);
    return { data: (await fetchBytes(r.data.audio)).data, ext: "mp3" };
  },

  async google(spec, model, voice, type) {
    const music = type === "music";
    const body = {
      contents: [{ parts: [{ text: spec.text }] }],
      generationConfig: music
        ? { responseModalities: ["AUDIO", "TEXT"] }
        : { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice ?? "Kore" } } } },
    };
    const r = await call(`${BASE.google}/models/${model}:generateContent`, { method: "POST", provider: "google", key: getKey("google"), body, timeout: 600_000 });
    const part = (r.candidates?.[0]?.content?.parts ?? []).find((p) => p.inlineData?.data);
    if (!part) throw new Error(`Google sent no audio back: ${JSON.stringify(r).slice(0, 200)}`);
    const mime = part.inlineData.mimeType ?? "";
    const data = Buffer.from(part.inlineData.data, "base64");
    if (/L16|pcm/i.test(mime)) return { data: wav(data, Number(mime.match(/rate=(\d+)/)?.[1] ?? 24000)), ext: "wav" };
    return { data, ext: /wav/.test(mime) ? "wav" : "mp3" };
  },
};

// ---- free fake models for testing ---------------------------------------------------------------------------------
const DUMMY_SECONDS = Number(process.env.FLOWPLUS_DUMMY_DELAY ?? 20);
const dummyDir = () => {
  const dir = join(tmpdir(), "flow-plus-dummy");
  mkdirSync(dir, { recursive: true });
  return dir;
};
const failOnPurpose = (text) => /\bfail\b/i.test(text ?? "");

function pollDummy(task) {
  if (Date.now() - task.started < DUMMY_SECONDS * 1000) return { status: "running" };
  if (failOnPurpose(task.spec.prompt)) return { status: "failed", error: "Dummy model failed on purpose." };
  const file = join(dummyDir(), `${task.id}.mp4`);
  if (!existsSync(file)) {
    const p = parseInt(task.spec.resolution, 10) || { "2K": 1440, "4K": 2160 }[task.spec.resolution] || 720;
    const [aw, ah] = (task.spec.aspect ?? "16:9").split(":").map(Number);
    const even = (n) => Math.round(n / 2) * 2;
    const size = aw >= ah ? `${even((p * aw) / ah)}x${p}` : `${p}x${even((p * ah) / aw)}`;
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=24:duration=${task.spec.seconds}`,
      "-f", "lavfi", "-i", task.spec.audio === false ? `anullsrc=r=44100:cl=mono:d=${task.spec.seconds}` : `sine=frequency=440:duration=${task.spec.seconds}`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
    ]);
  }
  return { status: "done", videoUrl: `file://${file}`, cost: 0 };
}

async function dummyImage(spec) {
  await sleep(Math.min(DUMMY_SECONDS, 8) * 1000);
  if (failOnPurpose(spec.prompt)) throw new Error("Dummy model failed on purpose.");
  const size = { "1:1": "1024x1024", "16:9": "1344x768", "9:16": "768x1344", "4:3": "1152x864", "3:4": "864x1152" }[spec.aspect] ?? "1024x1024";
  const file = join(dummyDir(), `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=1`, "-frames:v", "1", file]);
  for (const u of spec.inputs ?? []) await asDataUrl(u); // proves input pictures can be read
  return { images: [{ data: readFileSync(file), mime: "image/png" }], cost: 0 };
}

async function dummyAudio(spec) {
  await sleep(Math.min(DUMMY_SECONDS, 3) * 1000);
  if (failOnPurpose(spec.text)) throw new Error("Dummy model failed on purpose.");
  const file = join(dummyDir(), `audio-${Date.now()}.mp3`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=523:duration=2", "-c:a", "libmp3lame", file]);
  return { data: readFileSync(file), ext: "mp3", cost: 0 };
}
