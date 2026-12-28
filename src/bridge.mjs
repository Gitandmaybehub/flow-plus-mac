#!/usr/bin/env node
// Flow Plus bridge: runs next to the Flow Plus Chrome window and
//  1. adds the newest video and picture models (catalog.mjs, checked twice a day) to Flow's own model lists,
//  2. catches Generate for those models and sends the job to the model's maker or OpenRouter instead of Google,
//  3. answers Flow's progress checks so the tile shows a normal % bar,
//  4. puts the finished clip or picture into the Flow project and swaps it into the tile,
//  5. makes voice and music from the Flow Plus panel (Flow has no place for sound, so they are saved as files).
//  6. keeps every clip's full-quality file in Movies, Flow Plus, for Flow's Download and the phone page (src/phone).
//
//   node src/bridge.mjs          start (opens the Flow Plus window if none is open)
//   node src/bridge.mjs --open   open another Flow Plus window (starts the bridge if needed)

import { spawn } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync, appendFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream";
import { chromium } from "playwright-core";
import * as B from "./clipblock.mjs";
import * as C from "./chatproto.mjs";
import { openChats } from "./chats.mjs";
import { addMemory, openDefaults, readPicks, saveCall, savesMemory, withPicks } from "./defaults.mjs";
import * as P from "./flowproto.mjs";
import { googleAccount, saveGoogleAccount, videoUploadPath, withAccount } from "./account.mjs";
import { askKeyAsync, deleteKey, keyInfo, keySlot, PROVIDERS, setKey } from "./keys.mjs";
import { cacheExists, catalog, findFamily, needsRefresh, refreshCatalog, tierOf } from "./catalog.mjs";
import { checkKey, createTask, pollTask, downloadVideo, familyInfo, keepPicture, makeAudio, makeImages, makerOf, missingKey, passing, pickDuration, pickResolution, pictureForFlow, pictureType, refused, staleLink } from "./providers.mjs";
import { startLive } from "./live.mjs";
import { closeNewTabs } from "./newtab.mjs";
import { startWindows } from "./windows.mjs";

export const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
export const HTTP_PORT = Number(process.env.FLOWPLUS_PORT ?? 8905);
const PROFILE = join(HOME, "chrome-profile");
const CDP_PORT = Number(process.env.FLOWPLUS_CDP_PORT ?? 9346);
const CACHE = join(HOME, "cache");
const JOBS_FILE = join(HOME, "jobs.json");
const PICS_FILE = join(HOME, "pictures.json");
const OPTIONS_FILE = join(HOME, "options.json"); // the extra choices picked in Flow's settings panel
const UI_SCRIPT = join(import.meta.dirname, "ui.js");
const LOG = join(HOME, "bridge.log");
const SOUNDS = process.env.FLOWPLUS_SOUNDS ?? join(homedir(), "Movies/Flow Plus/Sounds"); // voice and music files
const MOVIES = process.env.FLOWPLUS_OUT ?? join(homedir(), "Movies/Flow Plus"); // full-quality clips, next to the agents' clips (mcp.mjs)
const PICTURES = join(MOVIES, "Pictures"); // every Flow Plus picture as the model made it, like the agents' pictures
const FLOW_URL = "https://flow.google.com/?hl=en";
// Flow opens on the Google account Flow Plus is set to (account.mjs), read again each time a window opens.
const flowUrl = () => withAccount(FLOW_URL, googleAccount(HOME));
// The window is the Flow Plus app itself (a renamed copy of Chrome for Testing, see app/build-app.sh), never
// Google Chrome.app, so a second Chrome never steals focus from your regular browser in the Dock.
const APP_ENGINE = join(homedir(), "Applications/Flow Plus.app/Contents/MacOS/Flow Plus Engine");
const LOCAL_CHROME = join(HOME, "chrome/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
const ROBOT_CHROME = join(homedir(), ".cache/robot-chrome/Robot Chrome.app/Contents/MacOS/Google Chrome for Testing");
const CHROME = process.env.FLOWPLUS_CHROME ?? [APP_ENGINE, LOCAL_CHROME, ROBOT_CHROME].find((p) => existsSync(p)) ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// Set by the Flow Plus app: it opens the window itself, so the bridge only waits for it.
const NO_LAUNCH = process.env.FLOWPLUS_NO_LAUNCH === "1";
// Set by the launchd service (scripts/service.mjs): the helper stays up when the Flow Plus window closes, so the phone
// page keeps working, and it takes the window over again whenever Flow Plus opens.
const SERVICE = process.env.FLOWPLUS_SERVICE === "1";
const APP = process.env.FLOWPLUS_APP_PATH ?? join(homedir(), "Applications/Flow Plus.app");
const APP_ID = process.env.FLOWPLUS_BUNDLE_ID ?? "com.flowplus.app";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FLOW_ORIGIN = "https://flow.google.com";
// Only Flow's own calls, made by a flow.google.com page, may start paid jobs. Anything else passes through untouched.
// Since about 2026-12-10 Flow puts the Google account in front of every address when more than one is signed in
// (/u/1/project/..., /u/1/_/AiSandboxAngularFrontend/...). The old addresses answer 400 for that account, so every call
// goes to the account's own path. Code that runs inside a Flow page uses the same rule: /^\/u\/\d+(?=\/|$)/.
const BATCH = /^https:\/\/flow\.google\.com(?:\/u\/\d+)?\/_\/AiSandboxAngularFrontend\/data\/batchexecute(?:[?#]|$)/;
const originOf = (u) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};
function fromFlowPage(req) {
  try {
    const frame = req.frame();
    const origin = req.headers().origin;
    return originOf(frame.url()) === FLOW_ORIGIN && originOf(frame.page().url()) === FLOW_ORIGIN && (!origin || origin === FLOW_ORIGIN);
  } catch {
    return false; // no frame (service worker) or a detached one: not Flow's own call
  }
}
const fromFlow = (req) => originOf(req.url()) === FLOW_ORIGIN && fromFlowPage(req);
const pageOf = (req) => {
  try {
    return req.frame().page();
  } catch {
    return null;
  }
};
// The __flowPlus panel binding answers only the Flow Plus panel: the top frame of a flow.google.com page.
function fromFlowPanel(source) {
  try {
    const frame = source?.frame;
    return Boolean(frame && source.page && !frame.parentFrame() && originOf(frame.url()) === FLOW_ORIGIN && originOf(source.page.url()) === FLOW_ORIGIN);
  } catch {
    return false;
  }
}
const FILE_ROUTE = /^https:\/\/flow\.google\.com\/__flowplus\/(file|sound|upscaled|original)\//;
// Flow's calls Flow Plus already knows. Anything else is logged once, so a new kind of request is visible in bridge.log.
const KNOWN_RPCS = new Set(["HTrJv", "yBhWQ", "nzlxg", "as29s", "jwpduf", "ogiZ0b", "p0UkFb", "YhhmEf", "eb1hJf", "nprQif", "MZZa6b", "jIps6", "maseQ",
  "vrrFtb", "bOKtO", "iFxMud", "Zzl0ze", "UpteDb", "jHPbke", "ngNC2", "Kcr7Ub", "mrlkwd", "GN0Bre", "TunYMc", "Dcn2Le", "CK0Pk", "cz8Z4b", "Z9cAtf"]);
const seenRpcs = new Set();
// Test mode: attach to some other Chrome (FLOWPLUS_CDP_PORT) and only touch tabs opened after the bridge starts.
const TEST = process.env.FLOWPLUS_ATTACH_TEST === "1";
const owned = new Set();
// What the panel's names in the page start with. A test may share its Chrome with the real helper, so it uses its own.
const PANEL = TEST ? "__flowPlusTest" : "__flowPlus";

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

ensurePrivateDir(HOME);
mkdirSync(CACHE, { recursive: true });
if (existsSync(PROFILE)) {
  try {
    chmodSync(PROFILE, 0o700);
  } catch {}
}
const log = (...a) => {
  const line = `${new Date().toLocaleString("en-US", { hour12: true })}  ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`;
  freshLog();
  appendFileSync(LOG, line + "\n", { mode: 0o600 });
  if (process.env.FLOWPLUS_DEBUG) console.error(line);
};
// Past 2 MB the log starts over in a new file only he can read. The old one stays next to it with its date in the name.
const LOG_MAX = Number(process.env.FLOWPLUS_LOG_MAX ?? 2 * 1024 * 1024);
function freshLog() {
  try {
    if (statSync(LOG).size < LOG_MAX) return;
    chmodSync(LOG, 0o600);
    renameSync(LOG, join(HOME, `bridge-${new Date().toISOString().replace(/[:.]/g, "-")}.log`));
  } catch {} // no log yet, or it cannot be moved now: the same file goes on
}
// Flow's own error tiles cannot say why, so a Mac notification does (and the Flow Plus panel, when the page has it).
const notify = (title, msg, page) => {
  const clean = (t) => String(t).replace(/["\\]/g, "'").slice(0, 200);
  if (TEST) log("notify", title, msg);
  else spawn("osascript", ["-e", `display notification "${clean(msg)}" with title "${clean(title)}"`], { stdio: "ignore" }).unref();
  if (page && !page.isClosed()) page.evaluate(([f, t, m]) => window[f]?.(`${t}: ${m}`), [`${PANEL}Toast`, title, String(msg)]).catch(() => {});
};

// ---- jobs -----------------------------------------------------------------------------------------------------------
// One job per clip. mediaId / workflowId are our placeholder ids; realMediaId / realWorkflowId are the uploaded clip's.
const jobs = new Map();
const loadJobs = () => {
  try {
    for (const j of JSON.parse(readFileSync(JOBS_FILE, "utf8"))) jobs.set(j.mediaId, j);
  } catch (e) {
    if (!existsSync(JOBS_FILE)) return; // the first start
    // A damaged list is put aside, never written over: it still names his clips and the paid ones being made.
    const kept = join(HOME, `jobs-damaged-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    renameSync(JOBS_FILE, kept);
    log("jobs.json could not be read, it is kept as", basename(kept), String(e?.message ?? e).slice(0, 200));
  }
};
const atomicWrite = (file, content) => {
  const part = `${file}.${process.pid}.part`;
  try {
    writeFileSync(part, content);
    renameSync(part, file);
  } finally {
    rmSync(part, { force: true });
  }
};
const saveJobs = () => {
  // Finished clips stay listed for good: Flow's Download sizes and Reuse prompt need to know them (flowPlusClips below).
  // So do the clips and pictures of a Flow Agent chat, failed ones too: the chat shows them again after a reload.
  const keep = [...jobs.values()].filter((j) => j.realMediaId || j.file || j.chatId || Date.now() - j.createdAt < 3 * 86400_000);
  atomicWrite(JOBS_FILE, JSON.stringify(keep.map(({ page, ...j }) => j), null, 1));
};
// Every Flow Plus picture put into Flow and how it was asked for, kept for good: Flow shows Reuse prompt on a picture
// only when it is told the prompt (P.fixPictures), and ui.js picks the picture's own model again (uiApi "picture").
const pictures = new Map();
const loadPictures = () => {
  try {
    for (const p of JSON.parse(readFileSync(PICS_FILE, "utf8"))) if (p?.mediaId) pictures.set(p.mediaId, p);
  } catch {}
};
const savePictures = () => {
  atomicWrite(PICS_FILE, JSON.stringify([...pictures.values()], null, 1));
};

// Width and height of an mp4's picture, read from its track headers (the moov box), so no ffprobe is needed.
function videoSize(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    const head = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= size; ) {
      readSync(fd, head, 0, 16, pos);
      let len = head.readUInt32BE(0);
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      else if (len === 0) len = size - pos;
      if (len < 8) return null;
      if (head.toString("latin1", 4, 8) === "moov") {
        const moov = Buffer.alloc(Math.min(len, 32 * 1024 * 1024));
        readSync(fd, moov, 0, moov.length, pos);
        // The picture track is the one with a size (sound tracks are 0 x 0). Fields after "tkhd": version and flags, the
        // times and track number (20 bytes, or 32 in version 1), 16 more, the 36 byte matrix, then width and height.
        for (let i = moov.indexOf("tkhd"); i > 0; i = moov.indexOf("tkhd", i + 4)) {
          const at = i + 8 + (moov[i + 4] === 1 ? 32 : 20) + 16;
          if (at + 44 > moov.length) break;
          const w = Math.round(moov.readUInt32BE(at + 36) / 65536);
          const h = Math.round(moov.readUInt32BE(at + 40) / 65536);
          const turned = moov.readInt32BE(at) === 0 && moov.readInt32BE(at + 4) !== 0; // a 90 degree turn in the matrix
          if (w > 0 && h > 0) return turned ? { width: h, height: w } : { width: w, height: h };
        }
        return null;
      }
      pos += len;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
// A clip's full-quality file and its picture size, while the file is still on the Mac.
const fileSizes = new Map();
function ownFile(file) {
  if (!file || !existsSync(file)) return {};
  if (!fileSizes.has(file)) fileSizes.set(file, videoSize(file));
  return { file, ...(fileSizes.get(file) ?? {}) };
}
const agentJobs = () => {
  try {
    return readdirSync(AGENT_JOBS).filter((n) => n.endsWith(".json")).flatMap((n) => {
      try {
        const job = JSON.parse(readFileSync(join(AGENT_JOBS, n), "utf8"));
        return job?.id ? [job] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
};
// Every Flow Plus clip in Flow (window jobs and agent jobs) -> the size it was made at and how it was asked for, so
// Flow shows its prompt and Reuse prompt. See P.fixClips. file: its full-quality file, for Flow's Download.
const flowPlusClips = () => {
  const m = new Map();
  for (const j of jobs.values()) {
    if (!j.realMediaId || j.type === "image") continue; // pictures have their own list (pictures.json)
    // Phone clips take pictures from the phone, not from Flow, so like agent clips they show the prompt and the model.
    const phone = j.from === "phone";
    m.set(j.realMediaId, { resolution: j.resolution, prompt: j.prompt, key: j.key, kind: phone ? "text" : j.kind, inputIds: phone ? [] : j.inputIds, seed: j.seed, ...ownFile(j.file) });
  }
  for (const j of agentJobs()) {
    // Agent clips take pictures from files, not from Flow, so Reuse prompt brings back the prompt and the model.
    const res = ["720p", "1080p"].includes(j.resolution) ? j.resolution : "720p";
    if (j.flow?.media) m.set(j.flow.media, { resolution: j.resolution, prompt: j.prompt, key: `${j.model}_t2v_${j.seconds}s_${res}`, kind: "text", ...ownFile(j.file) });
  }
  return m;
};
// Picture link tokens of the Flow Plus clips seen in Flow's replies. ui.js asks for them (uiApi "clipLinks") to hide
// Flow's 4K "Upscaled" download row for these clips.
const clipLinks = new Set();
const fixClips = (text, clips = flowPlusClips()) => P.fixPictures(P.fixClips(text, clips, clipLinks), pictures);
// Flow's calls that send media records back (project contents, media, search, status).
const MEDIA_RPCS = new Set(["Zzl0ze", "as29s", "Iyc41d", "bOKtO", "GLc8O", "iFxMud", "heTLee", "Hnrtob", "jwpduf", "cMxpTd"]);
const fakeToReal = () => {
  const m = new Map();
  for (const j of jobs.values()) {
    if (j.realMediaId) m.set(j.mediaId, j.realMediaId);
    if (j.realWorkflowId) m.set(j.workflowId, j.realWorkflowId);
  }
  return m;
};

// Pages that still show our placeholder tiles (same document since the job started). Cleared on every page load.
const pageFakes = new WeakMap();
const realToFakeFor = (page) => {
  const fakes = page && pageFakes.get(page);
  const m = new Map();
  if (!fakes?.size) return m;
  for (const j of jobs.values()) {
    if (!fakes.has(j.mediaId)) continue;
    if (j.realMediaId) m.set(j.realMediaId, j.mediaId);
    if (j.realWorkflowId) m.set(j.realWorkflowId, j.workflowId);
  }
  return m;
};

let credits = null;
let ctx = null;
let chrome = null; // the Flow Plus Chrome, as Playwright sees it
// True once the windows are set up after attaching (attach reloads them first), so jobs never use a page mid-reload.
let attached = false;

// ---- the Flow Plus panel inside Flow (src/ui.js) talks to these -------------------------------------------------
let uiOptions = {};
try {
  uiOptions = JSON.parse(readFileSync(OPTIONS_FILE, "utf8"));
} catch {}
const saveOptions = () => atomicWrite(OPTIONS_FILE, JSON.stringify(uiOptions, null, 1));
// tier = the model's version ("Prime (faster)", "Lite", "Pro"...), route = "auto" (maker's key first) | "maker" |
// "openrouter", voice = the voice for voice models. "prime" is the old Wan switch, read as tier "prime".
const OPTION_NAMES = new Set(["aspect", "resolution", "audio", "seed", "prime", "promptExtend", "tier", "route", "voice"]);
const TYPES = ["video", "image", "speech", "music"];
const allFamilies = () => TYPES.flatMap((t) => catalog()[t] ?? []);
const optionsFor = (id) => {
  const o = uiOptions[id] ?? {};
  const f = findFamily(id);
  return f ? { ...o, tier: tierOf(f, o.tier ?? (o.prime ? "prime" : "")).tier } : o;
};

function uiState() {
  const families = {};
  const makers = {};
  for (const f of allFamilies()) {
    families[f.id] = familyInfo(f.id, optionsFor(f.id));
    for (const t of f.tiers) {
      const m = makerOf(f.id, t.tier);
      if (m) (makers[m] ??= new Set()).add(f.name);
    }
  }
  const keys = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    const usedFor = id === "openrouter" ? "Every model, when its maker's key is not added" : makers[id] ? `For ${[...makers[id]].join(", ")}` : "No model in the list uses it right now";
    keys[id] = { name: p.label.split(" (")[0], usedFor, ...keyInfo(id) };
  }
  const options = Object.fromEntries(allFamilies().map((f) => [f.id, optionsFor(f.id)]));
  const order = Object.fromEntries(TYPES.map((t) => [t, (catalog()[t] ?? []).map((f) => f.id)]));
  return { families, order, options, keys, googleAccount: googleAccount(HOME), clipModels: listed?.clips ?? null, lastFamily: uiOptions.lastFamily ?? null, lastSound: uiOptions.lastSound ?? null, sounds: recentSounds(), updated: catalog().updated };
}

// The newest voice and music files, for the panel's list.
function recentSounds() {
  try {
    return readdirSync(SOUNDS)
      .filter((n) => /\.(mp3|wav)$/i.test(n))
      .map((name) => ({ name, at: statSync(join(SOUNDS, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 6);
  } catch {
    return [];
  }
}
const soundFile = (name) => {
  const n = String(name ?? "");
  if (!n || n.includes("/") || n.startsWith(".")) return null;
  const file = join(SOUNDS, n);
  return existsSync(file) ? file : null;
};

async function uiApi(source, cmd, arg) {
  if (!fromFlowPanel(source)) {
    log("ui call refused", String(cmd), String(source?.frame?.url?.() ?? "?").slice(0, 200));
    throw new Error("Not allowed.");
  }
  if (cmd === "state") return uiState();
  if (cmd === "clipLinks") return [...clipLinks];
  if (cmd === "original") {
    // Flow's Download is about to save this clip: is its full-quality file on the Mac? (ui.js, then onFile serves it)
    const own = flowPlusClips().get(String(arg ?? ""));
    return own?.file ? statSync(own.file).size : 0;
  }
  if (cmd === "picture") {
    // Reuse prompt was pressed on this picture: the Flow Plus model and choices it was made with (ui.js picks them again).
    const p = pictures.get(String(arg ?? ""));
    return p && findFamily(p.family) ? { family: p.family, tier: p.tier ?? null, resolution: p.resolution ?? null, prompt: p.prompt } : null;
  }
  if (cmd === "lastFamily") {
    uiOptions.lastFamily = findFamily(arg) ? arg : null;
    saveOptions();
    return true;
  }
  if (cmd === "makeSound") {
    const f = findFamily(arg?.family);
    const text = String(arg?.text ?? "").trim();
    if (!f || !["speech", "music"].includes(f.type)) throw new Error("Pick a voice or music model.");
    if (!text) return { ok: false, message: f.type === "music" ? "Describe the music first." : "Type what to say first." };
    const o = optionsFor(f.id);
    uiOptions.lastSound = f.id;
    saveOptions();
    const missing = missingKey(f.id, o.tier);
    if (missing) return { ok: false, message: missing };
    try {
      const r = await makeAudio({ family: f.id, tier: o.tier, route: o.route, text, voice: o.voice });
      mkdirSync(SOUNDS, { recursive: true });
      const words = text.normalize("NFKD").replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).slice(0, 6).join(" ") || "sound";
      const stamp = new Date().toLocaleString("en-US", { month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true }).replace(/[/:,]/g, "-").replace(/\s+/g, " ");
      const name = `${f.short} ${words} ${stamp}.${r.ext}`;
      writeFileSync(join(SOUNDS, name), r.data);
      log("sound", f.id, o.tier, name, r.cost != null ? `$${r.cost.toFixed(4)}` : "");
      return { ok: true, name, message: `Saved to Movies, Flow Plus, Sounds${r.cost != null ? ` (cost $${r.cost.toFixed(3)})` : ""}.`, state: uiState() };
    } catch (e) {
      log("sound failed", f.id, String(e?.message ?? e));
      return { ok: false, message: String(e?.message ?? e).slice(0, 300) };
    }
  }
  if (cmd === "showSound") {
    const file = soundFile(arg);
    if (!file) throw new Error("That sound file is gone.");
    spawn("open", ["-R", file], { stdio: "ignore", detached: true }).unref();
    return true;
  }
  if (cmd === "setOption") {
    const { family, name, value } = arg ?? {};
    if (!findFamily(family) || !OPTION_NAMES.has(name)) throw new Error("Unknown option.");
    uiOptions[family] = { ...(uiOptions[family] ?? {}), [name]: value ?? null };
    saveOptions();
    log("option", family, name, value ?? null);
    return true;
  }
  if (cmd === "setKey") {
    const value = String(arg?.value ?? "").trim();
    if (!PROVIDERS[arg?.provider]) throw new Error("Unknown key.");
    if (value.length < 10 || /\s/.test(value)) return { ok: false, message: "That does not look like a full key. Copy it again and paste the whole thing.", state: uiState() };
    const slot = keySlot(arg.provider, value); // an OpenRouter key pasted in another row still lands in the OpenRouter slot
    const check = await checkKey(slot, value);
    if (check.ok) setKey(slot, value);
    log("key", slot, check.ok ? "saved" : "refused");
    const moved = slot !== arg.provider ? " (That is an OpenRouter key, so it was saved as your OpenRouter key.)" : "";
    return { ok: check.ok, message: check.message + (check.ok ? moved : ""), state: uiState() };
  }
  if (cmd === "removeKey") {
    if (!PROVIDERS[arg]) throw new Error("Unknown key.");
    deleteKey(arg);
    log("key", arg, "removed");
    return uiState();
  }
  if (cmd === "setAccount") {
    const saved = saveGoogleAccount(HOME, arg);
    log("googleAccount", saved.ok ? (saved.account || "cleared") : "refused");
    return { ...saved, state: uiState() };
  }
  if (cmd === "cards") return chatCards(source.page, arg ?? {});
  if (cmd === "makeCards") return makeCards(source.page, arg ?? {});
  if (cmd === "openUrl") {
    if (!PROVIDERS[arg]) throw new Error("Unknown key.");
    openLink(PROVIDERS[arg].getUrl, source.page);
    return true;
  }
  if (cmd === "openLink") {
    if (!/^https?:\/\//.test(String(arg))) throw new Error("Not a web address.");
    if (!(await isAgents(source.page))) openLink(new URL(arg).href, source.page); // agents never open a page on his screen
    return true;
  }
  throw new Error(`Unknown command ${cmd}`);
}

// A link opens in his own browser, or on the phone when it was tapped there.
function openLink(url, page = null) {
  if (live.isPhonePage(page)) return live.link(url);
  if (TEST) return log("link", url);
  spawn("open", [url], { stdio: "ignore", detached: true }).unref();
}

async function addPanel(target) {
  await target.exposeBinding(PANEL, uiApi);
  await target.addInitScript({ content: readFileSync(UI_SCRIPT, "utf8").replaceAll("__flowPlus", PANEL) });
}

// ---- Chrome ---------------------------------------------------------------------------------------------------------
async function cdpUp() {
  try {
    return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

// Opens a Flow window as its own app window. If this profile's Chrome is already running, Chrome hands the
// request to it and just opens the window. hidden: starts Flow Plus with no window at all, for the agents (a window
// of his would jump in front of whatever he is doing).
function openWindow({ hidden = false } = {}) {
  ensurePrivateDir(HOME);
  ensurePrivateDir(PROFILE);
  const child = spawn(
    CHROME,
    [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check",
      // Chrome for Testing would otherwise ask for a Mac password to use another app's Keychain item.
      "--use-mock-keychain", "--password-store=basic",
      // No "Chrome for Testing is only for automated testing" bar, no "Restore pages?" bubble.
      "--disable-infobars", "--hide-crash-restore-bubble",
      // The phone's Flow window sits off the screen and must keep drawing there (src/live.mjs).
      "--disable-backgrounding-occluded-windows", hidden ? "--no-startup-window" : `--app=${flowUrl()}`],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
}

async function ensureChrome() {
  if (!NO_LAUNCH && (await portFree(CDP_PORT))) openWindow();
  for (let i = 0; i < 120; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome did not open its control port ${CDP_PORT}.`);
}

const flowPages = () => (ctx ? ctx.pages().filter((p) => (!TEST || owned.has(p)) && p.url().startsWith("https://flow.google.com/")) : []);

function track(page) {
  pageFakes.set(page, new Set());
  if (page.url().endsWith(`#${AGENTS_MARK}`)) agentsPages.add(page); // flow-mcp opens its window at this address
  page.on("domcontentloaded", () => {
    pageFakes.set(page, new Set());
    settle();
  });
  settle(); // a quick page has loaded before Playwright hands it over
}

// Clicking the Dock icon while Flow Plus runs (or Cmd+N / Cmd+T) makes Chrome open a plain "New Tab" window.
// src/newtab.mjs closes it at once, then this brings your own Flow Plus window forward, or opens one if none is
// open. The phone's window and the agents' window are separate: flow-mcp tags the agents' one in sessionStorage.
const AGENTS_MARK = "flowMcpRobot";
const agentsPages = new WeakSet(); // a window that carried the tag once stays the agents', also while a page loads in it
// ms: how long the page may take to say so. A page that just asked Google for something gets longer (ASKING_MS): on a busy
// Mac the agents' window would pass for his, and what they pick would become his default.
const ASKING_MS = 10_000;
async function isAgents(p, ms = 1000) {
  if (!p || agentsPages.has(p)) return Boolean(p);
  const tag = await Promise.race([p.evaluate((k) => sessionStorage.getItem(k), AGENTS_MARK).catch(() => null), sleep(ms).then(() => null)]);
  if (tag) agentsPages.add(p);
  return Boolean(tag);
}
async function ownWindow() {
  for (const p of ctx?.pages() ?? []) {
    if (p.isClosed() || !/^https?:\/\//.test(p.url()) || live.isPhonePage(p)) continue;
    if (!(await isAgents(p))) return p;
  }
  return null;
}
async function showWindow() {
  for (let tries = 0; tries < 2; tries++) {
    if (tries) await sleep(1500); // on launch the Flow Plus window may still be loading
    const mine = await ownWindow();
    if (mine) return mine.bringToFront();
  }
  if (ctx) windows.openOnce();
}
// Keeps the agents' and the phone's windows off the screen, and his own window the one he gets (src/windows.mjs).
const windows = startWindows({
  appId: APP_ID,
  pages: () => ctx?.pages() ?? [],
  isHidden: async (p) => live.isPhonePage(p) || (await isAgents(p)),
  open: () => openWindow(),
  log,
});
const settle = () => (TEST ? null : windows.settle());

// ---- calls made from inside a Flow page (they carry the user's Google session) -------------------------------------
async function pageRpc(page, rpc, inner) {
  const body = await page.evaluate(
    async ({ rpc, inner }) => {
      const at = window.WIZ_global_data?.SNlM0e;
      const form = new URLSearchParams({ "f.req": JSON.stringify([[[rpc, JSON.stringify(inner), null, "generic"]]]) });
      if (at) form.set("at", at);
      const r = await fetch(`${location.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? ""}/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpc}&source-path=${encodeURIComponent(location.pathname)}&hl=en&rt=c`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", "x-same-domain": "1" },
        body: form.toString(),
        signal: AbortSignal.timeout(60_000),
      });
      return r.text();
    },
    { rpc, inner },
  );
  return P.parseReply(body)[rpc];
}

// Signed link for an uploaded frame, reference picture or clip (lives for hours; OpenRouter, BytePlus and Alibaba fetch it).
async function mediaInfo(page, mediaId) {
  const rec = await pageRpc(page, "as29s", [mediaId]);
  // Generated clips use flow-content.google/image/<id>, uploads use storage.googleapis.com/.../image/<id>; a clip is
  // the same link with /video/ in place of /image/.
  const text = JSON.stringify(rec ?? "");
  const safeId = String(mediaId ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const v = text.match(new RegExp(`https://[^"\\\\]+/video/${safeId}[^"\\\\]*`));
  if (v) return { url: v[0], video: true };
  const m = text.match(new RegExp(`https://[^"\\\\]+/image/${safeId}[^"\\\\]*`));
  return m ? { url: m[0], video: false } : null;
}
async function mediaUrl(page, mediaId) {
  return (await mediaInfo(page, mediaId))?.url ?? null;
}
// A character is picked by its own id, which names no picture: the model gets its portrait. The clip or picture then lists
// that portrait too, so Reuse prompt and Retry bring it back. asks: what readGenerate or readImageGenerate gave.
async function withPortraits(page, asks) {
  if (!page || !asks.some((a) => a.characters?.length)) return asks;
  const cast = await pageRpc(page, "Zzl0ze", [`projects/${asks[0].projectId}`]).then((all) => all?.[5] ?? [], (e) => log("characters not read", String(e?.message ?? e)) ?? []);
  const portraits = new Map(cast.filter((c) => typeof c?.[4] === "string").map((c) => [c[1], c[4]]));
  const swap = (ids) => [...new Set(ids.map((id) => portraits.get(id) ?? id))];
  return asks.map((a) => (!a.characters?.length ? a : { ...a, ...(a.inputs ? { inputs: swap(a.inputs) } : { mediaIds: swap(a.mediaIds) }) }));
}

// Local files reach the page through /__flowplus/file/<token>?part=N in 8 MB parts: one big reply (a 55 MB 1080p
// clip) is too much for one message to Chrome, which then drops the helper's connection.
const serving = new Map(); // token -> local file
const PART = 8 * 1024 * 1024;
const readPart = (file, i) => {
  const size = statSync(file).size;
  const start = i * PART;
  const buf = Buffer.alloc(Math.max(0, Math.min(PART, size - start)));
  if (buf.length > 0) {
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
  }
  return { buf, parts: Math.max(1, Math.ceil(size / PART)) };
};

async function uploadToFlow(page, projectId, file, title) {
  const token = P.newId();
  serving.set(token, file);
  const name = (title.normalize("NFKD").replace(/[^\x20-\x7e]/g, "").replace(/[\\/:*?"<>|]/g, " ").trim() || "Flow Plus clip") + ".mp4";
  const uploadPath = videoUploadPath(projectId, page.url());
  try {
    return await page.evaluate(
      async ({ uploadPath, src, name }) => {
        // The page reads the file in parts (see PART above).
        const chunks = [];
        for (let i = 0, parts = 1; i < parts; i++) {
          const r = await fetch(`${src}?part=${i}`, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
          if (!r.ok) throw new Error(`Flow Plus could not read its own file (${r.status}).`);
          parts = Number(r.headers.get("x-parts") || 1);
          chunks.push(await r.blob());
        }
        const blob = new Blob(chunks, { type: "video/mp4" });
        const start = await fetch(uploadPath, {
          method: "POST",
          credentials: "include",
          headers: {
            "x-goog-upload-protocol": "resumable",
            "x-goog-upload-command": "start",
            "x-goog-upload-header-content-length": String(blob.size),
            slug: name,
            "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          },
          signal: AbortSignal.timeout(60_000),
        });
        const url = start.headers.get("x-goog-upload-url");
        if (!url) throw new Error(`Flow refused the upload (${start.status}).`);
        const fin = await fetch(url, {
          method: "POST",
          credentials: "include",
          headers: { "x-goog-upload-command": "upload, finalize", "x-goog-upload-offset": "0", "content-type": "application/x-www-form-urlencoded;charset=utf-8" },
          body: blob,
          signal: AbortSignal.timeout(180_000),
        });
        if (!fin.ok) throw new Error(`Flow upload failed (${fin.status}).`);
        return fin.json();
      },
      { uploadPath, src: `https://flow.google.com/__flowplus/file/${token}`, name },
    );
  } finally {
    serving.delete(token);
  }
}

// ---- agent clips (Flow Plus MCP) that finished while no Flow Plus window was open go into Flow later ----------------
const AGENT_JOBS = join(HOME, "agent-jobs");
let agentSyncBusy = false;
async function syncAgentClips() {
  const page = flowPages()[0];
  if (agentSyncBusy || !attached || !page || !existsSync(AGENT_JOBS)) return;
  agentSyncBusy = true;
  try {
    for (const name of readdirSync(AGENT_JOBS).filter((n) => n.endsWith(".json"))) {
      const path = join(AGENT_JOBS, name);
      let job;
      try {
        job = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue;
      }
      if (!job?.id || job.status !== "done" || job.send_to_flow === false || job.flow?.media || (job.flowTries ?? 0) >= 5) continue;
      if (!job.file || !existsSync(job.file) || Date.now() - statSync(job.file).mtimeMs < 120000) continue; // the agent tool may still be adding it
      const projectId = await newestProject(page);
      if (!projectId) break;
      job.flowTries = (job.flowTries ?? 0) + 1;
      try {
        const up = await uploadToFlow(page, projectId, job.file, job.title || "Flow Plus clip");
        job.flow = { project: projectId, media: up.mediaId };
        log(`agent clip ${job.id} added to Flow project ${projectId}`);
      } catch (e) {
        job.flow = { error: String(e?.message ?? e) };
        log(`agent clip ${job.id} upload failed`, job.flow.error);
      }
      const part = `${path}.${process.pid}.part`;
      writeFileSync(part, JSON.stringify(job, null, 1));
      renameSync(part, path);
    }
  } catch (e) {
    log("agent clip sync failed", String(e?.message ?? e));
  } finally {
    agentSyncBusy = false;
  }
}

function pickPage(job) {
  if (!attached) return null;
  if (job?.page && !job.page.isClosed()) return job.page;
  const pages = flowPages();
  return pages.find((p) => job && p.url().includes(job.projectId)) ?? pages[0] ?? null;
}

// Opens Flow Plus behind the other windows (for a phone clip that needs a Flow page to go into Flow).
function openApp() {
  if (TEST || !existsSync(APP)) return;
  log("opening Flow Plus for the phone");
  spawn("open", ["-g", APP], { stdio: "ignore", detached: true }).unref();
}
// Waits up to some minutes for a Flow window for this job. Phone clips open Flow Plus when none is open.
async function waitPage(job, minutes) {
  let opened = false;
  for (const end = Date.now() + minutes * 60_000; ; await sleep(5000)) {
    const page = pickPage(job);
    if (page || Date.now() > end) return page;
    if (job.from === "phone" && !opened && SERVICE) {
      opened = true;
      openApp();
    }
  }
}
const newestProject = async (page) =>
  page.url().match(/\/project\/([0-9a-f-]{36})/)?.[1] ?? (await pageRpc(page, "UpteDb", ["projects/*", 1, null, null, null, null, [1]]))?.[0]?.[0]?.[0];

// "2026-11-05 Wan make a video from this photo c7222cd4.mp4"
function clipFileName(job) {
  const d = new Date(job.createdAt);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const title = String(job.title ?? "").normalize("NFKD").replace(/[^\x20-\x7e]/g, " ").replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${day} ${title || "Flow Plus clip"} ${job.mediaId.slice(0, 8)}.mp4`;
}
// The clip exactly as the model made it, kept in Movies, Flow Plus. Flow keeps only a smaller copy (every upload comes
// back 1280 pixels wide at about 2 Mbps: a 1080 x 1920 Wan clip of 76 MB became 1280 x 2274 and 1.8 MB, 2026-11-05), so
// this file is what Flow's Download and the phone page hand out.
async function keepOriginal(job, url) {
  mkdirSync(MOVIES, { recursive: true });
  const part = join(CACHE, `${job.mediaId}.mp4`);
  await downloadVideo(url, part);
  const file = join(MOVIES, clipFileName(job));
  try {
    renameSync(part, file);
  } catch {
    copyFileSync(part, file); // another disk
    rmSync(part, { force: true });
  }
  return file;
}

// ---- running a job --------------------------------------------------------------------------------------------------
// Once the original is saved, a restart can resume the upload even if the maker has expired the task.
// Limits on "no answer" count tries, not minutes: after a sleep of the Mac the clock has moved but nobody has asked yet.
const AGAIN_MS = Number(process.env.FLOWPLUS_AGAIN_MS ?? 10_000); // first pause after a broken download, then longer ones
const MOST_CHECKS = 17_000; // one every 5 seconds: about a day with no answer from the maker
const MOST_DOWNLOADS = 300; // also about a day
// Asks the maker until the clip is finished. Gives its answer, or nothing when he cancelled the clip.
async function clipAnswer(job) {
  const deadline = job.createdAt + 25 * 60_000;
  let missed = 0; // checks in a row without an answer
  let refusals = 0; // checks in a row where the maker refused our key
  for (;;) {
    if (job.status === "cancelled") return;
    let result;
    try {
      result = await pollTask(job.task);
      missed = refusals = 0;
    } catch (e) {
      // A key the Keychain did not give for a moment works again soon. One that stays refused ends the clip with the reason.
      if (refused(e) ? ++refusals > 24 : !passing(e)) throw e; // 24 checks: 2 minutes
      // No internet or a busy server says nothing about the clip, which is paid and may be finished: the 25 minutes only
      // count when the maker itself says "still working".
      if (missed >= MOST_CHECKS) throw e;
      if (!missed++) log("progress check failed, asking again", job.mediaId, String(e?.message ?? e).slice(0, 200));
      result = { status: "running" };
    }
    if (result.status === "failed") throw new Error(result.error || "The model could not make this clip.");
    if (result.status !== "running") return result;
    if (!missed && Date.now() > deadline) throw new Error("The model took longer than 25 minutes.");
    await new Promise((r) => setTimeout(r, 5000));
  }
}
async function collectClip(job) {
  if (!job.task) {
    const images = {};
    if (job.inputFiles?.length) {
      // Phone clips bring their pictures as files.
      const f = job.inputFiles;
      if (job.kind === "start") images.firstFrame = f[0];
      else if (job.kind === "start_end") [images.firstFrame, images.lastFrame] = f;
      else images.references = f;
    } else if (job.inputIds?.length) {
      const page = await waitPage(job, 1);
      if (!page) throw new Error("No Flow window is open to read the input pictures from.");
      const found = [];
      for (const id of job.inputIds) found.push(await mediaInfo(page, id));
      if (job.mode === "v2v") {
        // A clip in the prompt: send the clip itself. Any pictures that came with it stay as references.
        const clips = found.filter((f) => f?.video).map((f) => f.url);
        const pics = found.filter((f) => f && !f.video).map((f) => f.url);
        if (!clips.length) throw new Error("Could not read the video clip from Flow.");
        images.videoRefs = clips.slice(0, 1);
        if (pics.length) images.references = pics;
      } else {
        if (found.some((f) => !f)) throw new Error("Could not read one of the input pictures from Flow.");
        const urls = found.map((f) => f.url);
        if (job.kind === "start") images.firstFrame = urls[0];
        else if (job.kind === "start_end") [images.firstFrame, images.lastFrame] = urls;
        else images.references = urls;
      }
    }
    if (job.status === "cancelled") return; // deleted while its pictures were read: nothing is ordered
    // Saved before the order goes out: a helper that stops before the answer is saved cannot know if the clip is paid
    // (resume in main).
    job.ordering = true;
    saveJobs();
    job.task = await createTask({ family: job.family, tier: job.tier ?? (job.prime ? "prime" : ""), route: job.route, prompt: job.prompt, seconds: job.seconds,
      resolution: job.resolution, aspect: job.aspect, audio: job.audio, seed: job.seed, promptExtend: job.promptExtend, ...images }).finally(() => delete job.ordering);
    if (job.status !== "cancelled") job.status = "running";
    saveJobs();
    log("job started", job.mediaId, job.family, job.task);
  }
  let result = await clipAnswer(job);
  let stale = 0; // downloads in a row where the link or the key was refused
  for (let i = 1; result; i++) {
    if (job.status === "cancelled") return;
    job.cost = result.cost ?? null;
    try {
      job.file = await keepOriginal(job, result.videoUrl);
      return;
    } catch (e) {
      // The clip is finished and paid. A refused download means that its link ran out or that the Keychain gave no key for
      // a moment: ask the maker again, which gives a fresh link and key. 24 in a row (4 minutes) is a real no.
      const old = staleLink(e);
      stale = old ? stale + 1 : 0;
      if (old ? stale > 24 : !passing(e) || i >= MOST_DOWNLOADS) throw e;
      if (i <= 3 || stale === 1) log("download try failed, trying again", job.mediaId, String(e?.message ?? e).slice(0, 200));
      await sleep(old ? AGAIN_MS : Math.min(i * AGAIN_MS, 5 * 60_000));
      if (old) result = await clipAnswer(job);
    }
  }
}

const CONFIRM_MS = Number(process.env.FLOWPLUS_CONFIRM_MS ?? 5000); // pause between questions whether Flow is done with an upload
// He deleted the tile while its clip or picture was on its way into Flow, and Flow was only told now which ids it has there.
// So the delete he made (answerBatch keeps it in job.deleted) goes to Flow again with those ids.
async function deleteInFlow(job, mediaId, workflowId) {
  job.realMediaId = mediaId;
  job.realWorkflowId = workflowId;
  const call = job.deleted;
  delete job.deleted;
  saveJobs();
  if (!call) return;
  try {
    await pageRpc(pickPage(job), call.rpc, JSON.parse(P.swapIds(JSON.stringify(call.inner), fakeToReal())));
    log("deleted in Flow after its upload", job.mediaId, "->", mediaId);
  } catch (e) {
    log("not deleted in Flow", job.mediaId, "->", mediaId, String(e?.message ?? e).slice(0, 200));
  }
}
// A short internet drop or a busy maker server while checking on a paid clip is asked again, not given up
// (providers.mjs passing; the agents' wait_video does the same).
async function runJob(job) {
  try {
    if (job.status !== "uploading" || !job.file || !existsSync(job.file)) await collectClip(job);
    if (job.status === "cancelled") return;
    job.status = "uploading";
    saveJobs();
    if (!job.inFlow) {
      const page = await waitPage(job, 60);
      if (!page) throw new Error("No Flow window to upload the clip into.");
      job.projectId ??= await newestProject(page);
      if (!job.projectId) throw new Error("Flow has no project to put the clip into.");
    }
    // A window that reloads or closes mid-upload breaks it, so try again a few times on whatever window is open then.
    for (let i = 1; !job.inFlow; i++) {
      if (job.status === "cancelled") return;
      try {
        const up = await uploadToFlow(pickPage(job) ?? (await waitPage(job, 10)), job.projectId, job.file, job.title);
        const ids = { mediaId: up.mediaId, workflowId: up.workflow?.name ?? up.media?.workflowId };
        if (job.status === "cancelled") return await deleteInFlow(job, ids.mediaId, ids.workflowId);
        job.inFlow = ids;
        saveJobs();
      } catch (e) {
        if (i >= 3) throw e;
        log("upload try failed", job.mediaId, String(e?.message ?? e).slice(0, 200));
        await sleep(10_000);
      }
    }
    // Flow needs about a minute to process an upload. Keep showing the % tile until it is playable, then swap it in.
    // Flow has the clip by now, so only Flow's own "could not process" fails it. With no answer (he closed Flow Plus, or
    // Google is slow) it is swapped in after 10 minutes: a failed clip would invite a second, paid one.
    const ask = async () => job.status === "cancelled" ? 3 : (await pageRpc(pickPage(job), "jwpduf", [null, null, [[job.inFlow.mediaId]]]))?.[2]?.[0]?.[5]?.[8]?.[0];
    if (!(await P.uploadReady(ask, CONFIRM_MS))) log("Flow did not confirm the upload in time, finishing anyway", job.mediaId);
    if (job.status === "cancelled") return; // the delete went to Flow by itself (answerBatch)
    job.realMediaId = job.inFlow.mediaId;
    job.realWorkflowId = job.inFlow.workflowId;
    delete job.inFlow;
    job.status = "done";
    saveJobs();
    log("job done", job.mediaId, "->", job.realMediaId, job.cost != null ? `$${job.cost.toFixed(3)}` : "");
  } catch (e) {
    if (job.status === "cancelled") return log("job stopped after it was deleted", job.mediaId, String(e?.message ?? e));
    job.status = "failed";
    job.error = String(e?.message ?? e);
    saveJobs();
    log("job failed", job.mediaId, job.error);
    notify(`Flow Plus: ${job.title} failed`, job.error, pickPage(job));
  }
}

// ---- the request handler --------------------------------------------------------------------------------------------
// ---- Flow's "Upscaled" downloads for Flow Plus clips ----------------------------------------------------------------
// Google's upscaler refuses Flow Plus clips (they reach Flow as uploads; rpc p0UkFb answered error 3, 2026-10-21), so
// the Mac upscales them: app/flowplus-upscale runs Apple's built-in AI video upscaler (about 45 seconds for a 7 second
// 480p clip). Flow's own "Upscaling your video" note shows meanwhile. The reply is a copy of the clip's record whose
// video link is the local file, so Flow saves it as "<name> 1080p". Its id ends in "_upsampled_1080p": Flow files that
// under the clip's upscaled copies, not as a new version in its history. Files stay 3 days, so a repeat is instant.
// Nothing about these clicks goes to Google.
const UPSCALER = join(import.meta.dirname, "../app/flowplus-upscale");
const UPSCALED = join(CACHE, "upscaled");
const UPSCALE_SHORT = { 1: 720, 2: 1080, 3: 2160 }; // Flow's size number -> shorter side in pixels
const upscales = new Map(); // upscaled id -> promise of its file, while the upscaler runs
const upscaledRecords = new Map(); // upscaled id -> record, for Flow's media lookups (as29s)

function runUpscaler(src, out, short, madeAt) {
  return new Promise((resolve, reject) => {
    const child = spawn(UPSCALER, [src, out, String(short), String(madeAt)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-600)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split("\n").pop() || `The upscaler stopped (${code}).`))));
  });
}
function upscaleFile(link, upId, short, madeAt, opts = {}) {
  const out = join(UPSCALED, `${upId}.mp4`);
  if (existsSync(out)) return out;
  if (!upscales.has(upId)) {
    upscales.set(upId, (async () => {
      mkdirSync(UPSCALED, { recursive: true });
      for (const f of readdirSync(UPSCALED)) {
        try {
          const p = join(UPSCALED, f);
          if (Date.now() - statSync(p).mtimeMs > 3 * 86400_000) rmSync(p, { force: true });
        } catch (e) {
          if (e?.code !== "ENOENT") throw e;
        }
      }
      const src = join(UPSCALED, `${upId}.source.mp4`);
      const part = join(UPSCALED, `${upId}.part.mp4`);
      try {
        await downloadVideo(link, src, opts);
        await runUpscaler(src, part, short, madeAt);
        renameSync(part, out);
        return out;
      } finally {
        rmSync(src, { force: true });
        rmSync(part, { force: true });
        upscales.delete(upId);
      }
    })());
  }
  return upscales.get(upId);
}
async function upscaleForFlow(route, page) {
  const call = P.parseRequest(route.request().postData() ?? "").calls.find((c) => c.rpc === "p0UkFb");
  const text = JSON.stringify(call?.inner ?? "");
  const clips = flowPlusClips();
  const id = [...clips.keys()].find((k) => text.includes(k));
  if (!id || !page) return route.continue();
  const short = UPSCALE_SHORT[call.inner?.[0]?.[0]?.[6]] ?? 1080;
  const reply = (records) => route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: P.buildReply("p0UkFb", [null, null, [], records]) });
  try {
    const rec = await pageRpc(page, "as29s", [id]);
    const link = rec?.[7]?.[0]?.[8];
    if (!link || !Array.isArray(rec[7][1])) throw new Error("Flow did not give the clip's video link.");
    const upId = `${id}_upsampled_${short}p`;
    const started = Date.now();
    const [w, h, length] = rec[7][1]; // the size the clip was made at (fixClips)
    // The full-quality file when the Mac still has it: far better than Google's smaller copy.
    const localFile = clips.get(id).file;
    await upscaleFile(localFile ? `file://${localFile}` : link, upId, short, Math.min(w, h), { allowLocalFile: Boolean(localFile) });
    const up = JSON.parse(JSON.stringify(rec));
    const even = (x) => Math.round(x / 2) * 2;
    const url = `https://flow.google.com/__flowplus/upscaled/${upId}`;
    up[0] = upId;
    up[5][8] = [3];
    up[7][0][8] = url;
    up[7][1] = [even((w * short) / Math.min(w, h)), even((h * short) / Math.min(w, h)), length];
    up[7][2] = [upId];
    if (Array.isArray(up[7][5]?.[1])) up[7][5][1][0] = url;
    upscaledRecords.set(upId, up);
    log("upscaled", id, `${short}p`, `${Math.round((Date.now() - started) / 1000)} s`);
    return await reply([up]);
  } catch (e) {
    log("upscale failed", id, String(e?.message ?? e));
    notify("Flow Plus upscale", e?.message ?? e, page);
    return reply([]); // Flow shows "Upscaling failed!"
  }
}

// Flow puts what it asks at the same moment into one call (coming back to its window does that: the open chat and the
// credits, for one). Each question is answered here as if it came alone, and the answers go back together. A call that
// makes something stays as it is.
const ASKS = new Set(["as29s", "jwpduf", "vrrFtb", "bOKtO", "iFxMud", "Zzl0ze", "ngNC2", "jHPbke", "Kcr7Ub", "mrlkwd", "GN0Bre", "TunYMc", "Dcn2Le"]);
const MAKES = (rpc) => P.GENERATE_RPCS[rpc] || ["ogiZ0b", "Z9cAtf", "maseQ", "p0UkFb"].includes(rpc);
async function eachAlone(route, { params, calls }) {
  const req = route.request();
  const parts = await Promise.all(calls.map(({ rpc, raw }) => new Promise((resolve, reject) => {
    const url = new URL(req.url());
    url.searchParams.set("rpcids", rpc);
    const form = new URLSearchParams(params);
    form.set("f.req", JSON.stringify([[raw]]));
    const postData = form.toString();
    const request = Object.create(req, { url: { value: () => url.href }, postData: { value: () => postData } });
    const alone = {
      request: () => request,
      fetch: (o) => route.fetch({ url: url.href, postData, ...o }),
      continue: async (o) => alone.fulfill({ response: await alone.fetch(o) }),
      fulfill: async ({ response, body, status = response?.status() ?? 200 }) => {
        const text = body ?? (await response.text());
        resolve({ rpc, id: raw[3], body: status === 200 ? text : "" });
      },
    };
    answerBatch(alone).catch(reject);
  })));
  return route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: P.joinReplies(parts) });
}

// How long Google may take to answer. Playwright gives up after 30 seconds, and Flow then got Google's plain model list: no
// outside models, and his picks gone (seen on 6 days from 2026-11-26 to 2026-12-22, whenever the Mac was very busy).
const GOOGLE_MS = Number(process.env.FLOWPLUS_GOOGLE_MS ?? 120_000);
const patient = (route) => ({
  request: () => route.request(),
  fetch: (o) => route.fetch({ timeout: GOOGLE_MS, ...o }),
  fulfill: (o) => route.fulfill(o),
  continue: (o) => route.continue(o),
});
const onBatch = (route) => answerBatch(patient(route));
async function answerBatch(route) {
  const req = route.request();
  if (!fromFlow(req)) return route.continue();
  const rpcs = P.rpcIdsOf(req.url());
  const page = pageOf(req);
  if (rpcs.some((r) => ASKS.has(r)) && !rpcs.some(MAKES)) {
    const all = P.parseRequest(req.postData() ?? "");
    if (all.calls.length > 1) {
      return eachAlone(route, all).catch((e) => {
        log("several calls in one", rpcs.join(), String(e?.message ?? e).slice(0, 200));
        return route.continue().catch(() => {});
      });
    }
  }
  let fetched = null;
  try {
    if (rpcs[0] === "WuwhI") return await route.continue(); // Flow's own usage counts; they name models but ask for nothing
    if (rpcs.includes("p0UkFb")) return await upscaleForFlow(route, page);
    if (rpcs.length === 1 && rpcs[0] === "as29s" && upscaledRecords.size) {
      const id = [...upscaledRecords.keys()].find((k) => (req.postData() ?? "").includes(k));
      if (id) return await route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: P.buildReply("as29s", upscaledRecords.get(id)) });
    }
    if (rpcs.length === 1 && rpcs[0] === "Kcr7Ub") return await settingsSaved(route, page);
    if (rpcs.length === 1 && (rpcs[0] === "ngNC2" || rpcs[0] === "jHPbke")) return await projectOpened(route, rpcs[0], page);
    if (rpcs.includes("HTrJv") || rpcs.includes("yBhWQ") || rpcs.includes("nzlxg")) {
      fetched = await route.fetch();
      let body = await fetched.text();
      if (rpcs.includes("HTrJv")) {
        // Flow's size buttons follow the key each model runs on right now.
        const families = P.videoFamilies().map((f) => ({ ...f, resolutions: familyInfo(f.id, optionsFor(f.id))?.resolutions ?? f.resolutions }));
        const picks = (await isAgents(page, ASKING_MS)) ? {} : defaults.models();
        body = P.rewriteReply(body, "HTrJv", (inner) => {
          const all = P.addImageFamilies(P.addFamilies(inner, families));
          listed = { video: new Set(all?.[0]?.[4]?.map((f) => f[3])), image: new Set(all?.[0]?.[5]?.map((f) => f[3])), clips: P.clipFamilies(all) };
          return P.setDefaults(all, picks);
        });
      }
      if (rpcs.includes("yBhWQ")) {
        const ids = [...P.videoFamilies().map((f) => f.id), ...(catalog().image ?? []).map((f) => f.id)];
        body = P.rewriteReply(body, "yBhWQ", (inner) => P.addStatuses(inner, ids));
      }
      if (rpcs.includes("nzlxg")) credits = P.parseReply(body).nzlxg?.[0] ?? credits;
      return await route.fulfill({ response: fetched, body });
    }
    const post = req.postData() ?? "";
    const gen = rpcs.find((r) => P.GENERATE_RPCS[r]);
    if (gen) {
      const parsed = P.parseRequest(post);
      const call = parsed.calls.find((c) => c.rpc === gen);
      const specs = call ? P.readGenerate(gen, call.inner) : [];
      // A clip edit must carry the prompt; when it does not, keep the exact shape so the reader can be fixed.
      if (gen === "jIps6" && call && !specs.some((s) => s.prompt)) log("jIps6 no prompt", post.slice(0, 2000));
      if (specs.length && specs.every((s) => s.parsed)) return await startJobs(route, gen, specs, page);
      if (specs.length) log("generate not handled", gen, specs.map((s) => ({ key: s.key, parsed: Boolean(s.parsed) })), post.slice(0, 600));
      return await route.continue();
    }
    // Anything else that still names a Flow Plus model goes to Google, which refuses it; keep the exact call so a new
    // kind of request (an edit, for one) can be handled instead of failing.
    if (P.videoFamilies().some((f) => post.includes(f.id + "_"))) log("request not handled", rpcs.join(","), post.slice(0, 1200));
    else if (!rpcs.some((r) => KNOWN_RPCS.has(r) || seenRpcs.has(r))) {
      rpcs.forEach((r) => seenRpcs.add(r));
      log("batch unknown", rpcs.join(",")); // the name only: the request holds a Google page token
    }
    if (rpcs.includes("ogiZ0b")) {
      const parsed = P.parseRequest(post);
      const call = parsed.calls.find((c) => c.rpc === "ogiZ0b");
      const pics = call ? P.readImageGenerate(call.inner) : [];
      if (pics.length && pics.every((x) => x.family)) return (await retryPictures(route, pics, page)) || (await makePictures(route, pics, page));
      return await route.continue();
    }
    if (rpcs.includes("Z9cAtf")) { // Retry on a failed picture in a chat
      const inner = P.parseRequest(post).calls.find((c) => c.rpc === "Z9cAtf")?.inner;
      const pics = P.readImageGenerate([null, inner?.[0], inner?.[2], inner?.[3]]).map((pic) => pictureAgain(pic, page));
      if (pics.length && pics.every(Boolean)) return await retryPictures(route, pics, page, "Z9cAtf");
      return await route.continue();
    }
    if (rpcs.includes("jwpduf") && [...jobs.keys()].some((id) => post.includes(id))) return await statusCheck(route, post, page);
    if (rpcs.length === 1 && TILE_RPCS.has(rpcs[0]) && (await tileCheck(route, rpcs[0], post, page))) return;
    if (rpcs.length === 1 && CHAT_RPCS.has(rpcs[0]) && (await chatCall(route, rpcs[0], post, page))) return;
    if (rpcs.length === 1 && rpcs[0] === "Zzl0ze" && (await projectContents(route, post, page))) return;
    // Anything else that names one of our placeholder ids (open, rename, download, delete...): use the real ids.
    const map = fakeToReal();
    const params = new URLSearchParams(post);
    const freq = params.get("f.req") ?? "";
    const pending = [...jobs.values()].filter((j) => !j.realMediaId && (freq.includes(j.mediaId) || freq.includes(j.workflowId)));
    if (pending.length && /CK0Pk|cz8Z4b/.test(rpcs.join())) {
      const parsed = P.parseRequest(post);
      const call = parsed.calls[0];
      const only = (keep) => call.inner?.map?.((x) => (Array.isArray(x) && x.every((id) => typeof id === "string") ? x.filter(keep) : x)); // the call for some of its tiles
      for (const j of pending) {
        j.status = "cancelled";
        if (j.inFlow) {
          // Uploaded already, Flow is only getting it ready: Google can delete it, by the ids it has there.
          j.realMediaId = j.inFlow.mediaId;
          j.realWorkflowId = j.inFlow.workflowId;
          delete j.inFlow;
          if (j.realMediaId) map.set(j.mediaId, j.realMediaId);
          if (j.realWorkflowId) map.set(j.workflowId, j.realWorkflowId);
        } else j.deleted = { rpc: call.rpc, inner: only((id) => id === j.mediaId || id === j.workflowId) };
      }
      saveJobs();
      // Google does not know the ones that are not in Flow yet. It is only asked about the others, when there are any.
      const notYet = new Set(pending.filter((j) => !j.realMediaId).flatMap((j) => [j.mediaId, j.workflowId]));
      if (notYet.size) {
        const rest = only((id) => !notYet.has(id));
        const others = rest?.some((x) => Array.isArray(x) && x.length) && ![...notYet].some((id) => JSON.stringify(rest).includes(id));
        if (!others) return await sendReply(route, P.buildReply(rpcs[0], []));
        call.inner = rest;
        const { fetched: answer, body } = await askGoogle(route, parsed, page);
        return await route.fulfill({ response: answer, body });
      }
    }
    if (map.size && [...map.keys()].some((id) => freq.includes(id))) {
      params.set("f.req", P.swapIds(freq, map));
      fetched = await route.fetch({ postData: params.toString() });
      const body = P.swapIds(fixClips(await fetched.text()), realToFakeFor(page));
      return await route.fulfill({ response: fetched, body });
    }
    const clips = rpcs.some((r) => MEDIA_RPCS.has(r)) ? flowPlusClips() : null;
    if (clips?.size || (clips && pictures.size)) {
      fetched = await route.fetch();
      return await route.fulfill({ response: fetched, body: fixClips(await fetched.text(), clips) });
    }
    return await route.continue();
  } catch (e) {
    log("handler error", rpcs.join(), String(e?.stack ?? e).slice(0, 400));
    if (fetched) return route.fulfill({ response: fetched }).catch(() => {});
    return route.continue().catch(() => {});
  }
}

// ---- the models picked in Settings > Agent stay picked (defaults.mjs) -------------------------------------------------
const defaults = openDefaults(join(HOME, "defaults.json"));
let listed = null; // the models in Flow's own list right now, by kind, and the ones that can change a clip
const ownSaves = new Set(); // the saves Flow Plus itself sends (projectOpened): nothing to learn from
const settingsOf = new Map(); // project -> its settings, as they are now
// The words of the Memory note a project's defaults need ("" when both are Google's own).
const memoryWords = (settings) => {
  const { video, image } = readPicks(settings);
  return B.memoryNote({ video: outside("video", video?.model), image: outside("image", image?.model) });
};
// Flow saves a project's settings. New default models are kept, /video and /image start on them too, and the project's
// Memory note goes along in the same save, so the page has it as well.
async function settingsSaved(route, page) {
  const parsed = P.parseRequest(route.request().postData() ?? "");
  const inner = parsed.calls.find((c) => c.rpc === "Kcr7Ub")?.inner;
  if (!inner || ownSaves.delete(JSON.stringify(inner)) || (await isAgents(page, ASKING_MS))) return route.continue();
  const id = String(inner[0]).replace(/^projects\//, "");
  const { all: picks, fresh } = defaults.learn(inner, outside);
  if (Object.keys(fresh).length) {
    log("default model", fresh);
    page?.evaluate(([f, models]) => window[f]?.(models), [`${PANEL}Picked`, fresh]).catch(() => {});
  }
  let words = null;
  if (Object.keys(picks).length && settingsOf.has(id) && !savesMemory(inner)) {
    const next = withPicks(settingsOf.get(id), picks);
    const memory = defaults.memory(id, next[1], memoryWords(next));
    if (memory) {
      words = memoryWords(next);
      addMemory(inner, memory);
    }
  }
  let fetched = await route.fetch(words === null ? undefined : { postData: P.encodeRequest(parsed) });
  let body = await fetched.text();
  let all = P.parseReply(body).Kcr7Ub?.[0];
  if (!all && words !== null) { // refused with the note in it: his own change still goes through
    words = null;
    fetched = await route.fetch();
    body = await fetched.text();
    all = P.parseReply(body).Kcr7Ub?.[0];
  }
  if (all) settingsOf.set(id, all);
  if (all && words !== null) defaults.memorySaved(id, words);
  return route.fulfill({ response: fetched, body });
}
// A project opens (ngNC2) or was just made (jHPbke): it gets the last picks and their Memory note, saved in the project so
// Flow's agent has them.
async function projectOpened(route, rpc, page) {
  const fetched = await route.fetch();
  let body = await fetched.text();
  const inner = P.parseReply(body)[rpc];
  const id = inner?.[0];
  try {
    const settings = rpc === "ngNC2" ? inner?.[5] : null;
    if (typeof id === "string" && page && !(await isAgents(page, ASKING_MS))) {
      const known = (kind, model) => !listed || listed[kind].has(model);
      const picks = defaults.missing(settings, known);
      const next = withPicks(settings, picks ?? {});
      settingsOf.set(id, next);
      const words = memoryWords(next);
      const memory = defaults.memory(id, next[1], words);
      const need = { ...picks, ...(memory ? { memory } : {}) };
      if (Object.keys(need).length) {
        const call = saveCall(id, need);
        ownSaves.add(JSON.stringify(call));
        const saved = (await pageRpc(page, "Kcr7Ub", call))?.[0];
        log("defaults carried into project", id, { image: need.image, video: need.video, memory: Boolean(memory) }, saved ? "saved" : "refused");
        if (saved && memory) defaults.memorySaved(id, words);
        if (saved) settingsOf.set(id, saved);
        if (saved && rpc === "ngNC2") {
          inner[5] = saved;
          body = P.setReply(body, rpc, Array.from(inner, (v) => v ?? null));
        }
      }
    }
  } catch (e) {
    log("defaults not carried over", String(e?.message ?? e).slice(0, 200));
  }
  return route.fulfill({ response: fetched, body });
}

// ---- Flow Agent, the chat layout (chatproto.mjs) ---------------------------------------------------------------------
// Flow sends a chat message in two steps: it asks for the answer first and sends the message about 2 ms later. So the
// first step waits for the second. A /video, /animate or /image with a Flow Plus model never goes to Google: Flow Plus
// makes the jobs and gives the answer. Everything else goes on to Google untouched and streams back as always.
const chats = openChats(join(HOME, "chats.json"));
const channels = new Map(); // Google's id of one message's channel -> { whose: promise of { answer } (ours) or null, tell }
function channelOf(sid) {
  let c = channels.get(sid);
  if (!c) {
    c = { at: Date.now(), mine: null };
    c.whose = new Promise((resolve) => (c.tell = resolve));
    channels.set(sid, c);
    for (const [k, v] of channels) if (Date.now() - v.at > 3600_000) channels.delete(k);
  }
  return c;
}
async function onChannel(route) {
  const req = route.request();
  const query = new URL(req.url()).searchParams;
  const sid = query.get("SID");
  if (!sid || query.get("TYPE") === "terminate" || !fromFlowPage(req)) return route.continue().catch(() => {});
  const channel = channelOf(sid);
  const ours = (body) => route.fulfill({ status: 200, headers: C.HEADERS, body });
  try {
    if (req.method() === "GET") {
      const mine = await Promise.race([channel.whose, C.ranFor(1500).then(() => null)]);
      if (mine) return await ours(await mine.answer);
      answering(pageOf(req), sid);
      return await route.continue();
    }
    if (channel.mine) return await ours(C.TAKEN); // the same message sent again
    const post = req.postData() ?? "";
    const command = C.readMessages(post).map(C.readCommand).find(Boolean);
    const work = command && readWork(command);
    if (work) {
      channel.mine = { answer: answerCommand(command, work, pageOf(req)) };
      channel.mine.answer.catch((e) => log("chat command failed", String(e?.stack ?? e).slice(0, 400)));
      channel.tell(channel.mine);
      return await ours(C.TAKEN);
    }
    const news = unheard.get(pageOf(req));
    const pickUp = news?.told && C.readMessages(post).map(C.readPickUp).find((p) => p?.chatId === news.chatId);
    if (pickUp) {
      unheard.delete(pageOf(req));
      channel.mine = { answer: C.pickUpAnswer(pickUp.turnId, chatJobs(pageOf(req))({ jobs: news.ids })) };
      channel.tell(channel.mine);
      return await ours(C.TAKEN);
    }
    channel.tell(null);
    const sent = C.swapPost(post, fakeToReal());
    return await route.continue(sent === post ? undefined : { postData: sent });
  } catch (e) {
    channel.tell(null);
    if (/closed|aborted|Invalid InterceptionId|already handled/i.test(String(e?.message))) return; // the page moved on
    log("chat handler error", String(e?.stack ?? e).slice(0, 400));
    return (channel.mine ? route.abort() : route.continue()).catch(() => {});
  }
}

// The Flow Plus work in a command, or null when it is for one of Google's models.
function readWork({ rpc, inner }) {
  if (rpc === "ogiZ0b") {
    const pics = P.readImageGenerate(inner);
    return pics.length && pics.every((x) => x.family) ? { pics } : null;
  }
  const specs = P.readGenerate(rpc, inner);
  if (specs.length && specs.every((s) => s.parsed)) return { specs };
  if (specs.some((s) => P.familyOf(s.key))) log("chat command not handled", rpc, JSON.stringify(inner).slice(0, 1200));
  return null;
}

async function answerCommand(command, work, page) {
  const turn = { id: P.newId(), at: Date.now(), typed: JSON.parse(P.swapIds(JSON.stringify(command.typed), fakeToReal())) };
  const asks = await withPortraits(page, work.pics ?? work.specs);
  const created = work.pics ? createPictureJobs(asks, page) : await createJobs(command.rpc, asks, page);
  for (const j of created) j.chatId = command.chatId;
  turn.jobs = created.map((j) => j.mediaId);
  // The first message of a chat names it, like Flow does.
  const words = P.titleWords((work.pics ?? work.specs)[0].words);
  const title = (command.number ?? 1) <= 1 ? words : null;
  chats.addTurn({ chatId: command.chatId, projectId: command.projectId, title: words, turn });
  saveJobs();
  startAll(created, page);
  return C.commandAnswer(turn.id, created, title);
}

// ---- plain chat with a Flow Plus model as the default (clipblock.mjs) -------------------------------------------------
const outside = (kind, id) => (id && (kind === "video" ? P.videoFamilies() : catalog().image ?? []).find((f) => f.id === id)) || null;
const SHAPES = { video: P.ASPECT, image: P.IMAGE_ASPECT };
// Answers of Flow's agent that are still coming in (page -> their channels): the chat is loaded again only after them.
const answers = new WeakMap();
const over = new Set(); // channels Flow has closed: one can still ask for more a moment later
function answering(page, sid) {
  if (!page || over.has(sid)) return;
  if (!answers.has(page)) {
    answers.set(page, new Set());
    page.on("domcontentloaded", () => answers.get(page).clear()); // the page itself was loaded again
    page.on("request", (r) => { // Flow closes a channel with a beacon, which never comes through onChannel
      const url = r.url();
      if (!url.includes("TYPE=terminate")) return;
      const closed = new URL(url).searchParams.get("SID");
      over.add(closed);
      if (over.size > 200) over.delete(over.values().next().value);
      answers.get(page).delete(closed);
    });
  }
  answers.get(page).add(sid);
}
// Loads the open chat again without reloading the page (ui.js), so what was just made shows in it.
const unheard = new WeakMap(); // page -> { chatId, ids, told }: jobs it has not heard of yet (chatproto.mjs mergeChat)
const loaded = new WeakMap(); // page -> chat id -> when it last got that chat
const KEEPS = 5200; // Flow shows a chat it got in the last 5 seconds again without asking for it
async function showChat(page, created) {
  if (!page) return;
  for (let i = 0; i < 360 && answers.get(page)?.size; i++) await sleep(500);
  const { chatId } = created[0];
  const before = unheard.get(page);
  unheard.set(page, { chatId, ids: [...(before?.chatId === chatId ? before.ids : []), ...created.map((j) => j.mediaId)], told: false });
  for (let i = 0; i < 3 && unheard.get(page)?.told === false; i++) {
    for (let wait; (wait = (loaded.get(page)?.get(chatId) ?? 0) + KEEPS - Date.now()) > 0;) await sleep(wait);
    await page.evaluate((f) => window[f]?.(), `${PANEL}ShowChat`).catch(() => {});
    for (let k = 0; k < 20 && unheard.get(page)?.told === false; k++) await sleep(100);
  }
}

const clipLengths = new Map(); // Flow media id -> seconds, for the price of a clip edit
async function clipLength(page, id) {
  if (!clipLengths.has(id)) {
    const url = await mediaUrl(page, id).catch(() => null);
    const secs = url && (await page.evaluate((src) => new Promise((done) => {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      v.onloadedmetadata = () => done(v.duration);
      v.onerror = () => done(null);
      setTimeout(() => done(null), 6000);
      v.src = src;
    }), url).catch(() => null));
    if (!(secs > 0)) return null;
    clipLengths.set(id, Math.max(1, Math.round(secs)));
  }
  return clipLengths.get(id);
}
// What one block becomes: the model, the choices and the price. like: the size and length picked for /video.
async function planBlock(page, text, projectId, like = {}) {
  const block = B.readBlock(text);
  if (!block) return { problem: "This one has no prompt." };
  const { type } = block;
  const pick = readPicks(settingsOf.get(projectId))[type] ?? { shape: null, count: 1 };
  // An answer from before he went back to one of Google's models keeps the model it was written for.
  const family = outside(type, pick.model) ?? outside(type, defaults.before(type)) ?? (type === "video" ? P.videoFamilies() : catalog().image ?? [])[0];
  if (!family) return { problem: "No model for this in the list right now." };
  const o = optionsFor(family.id);
  const info = familyInfo(family.id, o);
  const shape = block.shape ?? SHAPES[type][pick.shape] ?? "16:9";
  const base = { type, family, info, prompt: block.prompt };
  if (type === "image") {
    const shapeEnum = Number(Object.keys(P.IMAGE_ASPECT).find((n) => P.IMAGE_ASPECT[n] === shape) ?? 3);
    const size = info.resolutions.includes(o.resolution) ? o.resolution : info.resolutions[0] ?? "";
    const cost = info.costs?.[size];
    if (block.refs.length && !info.inputImages) return { ...base, problem: `${family.name} can't take pictures.` };
    return { ...base, count: pick.count, shape: P.IMAGE_ASPECT[shapeEnum], shapeEnum, size, mediaIds: block.refs, price: cost ? cost.map((c) => c * pick.count) : null };
  }
  const work = B.blockWork(block, family);
  if (work.problem) return { ...base, problem: work.problem };
  const edit = work.mode === "v2v";
  const seconds = edit ? (await clipLength(page, block.clip)) ?? block.seconds : pickDuration(info.durations, block.seconds ?? (Number(like.seconds) || 5));
  const wanted = P.resolutionName(like.size);
  const size = pickResolution(info, info.resolutions.includes(wanted) ? wanted : info.resolutions[0], o.resolution);
  const aspect = shape in { "16:9": 1, "9:16": 1 } || info.extraAspects.includes(shape) ? shape : "16:9";
  const count = edit ? 1 : pick.count;
  const each = seconds > 0 ? seconds * (info.prices[size]?.[info.audio && o.audio !== false ? "sound" : "silent"] || info.prices[size]?.sound || 0) : 0;
  // A clip edit is billed with the input clip too: up to 1.5 times the text price (ui.js syncCost).
  return { ...base, ...work, count, shape: aspect, size, seconds, price: each ? [each * count, each * count * (edit ? 1.5 : 1)] : null };
}
const askedCards = (arg) => {
  const texts = (Array.isArray(arg.texts) ? arg.texts : []).filter((t) => typeof t === "string").slice(0, 200);
  return { texts, keys: B.cardKeys(texts), chat: /^[0-9a-f-]{36}$/.test(arg.chatId ?? "") ? chats.get(arg.chatId) : null };
};
// The page asks about every block in the open chat, in order: already made, or what its card shows.
async function chatCards(page, arg) {
  const { texts, keys, chat } = askedCards(arg);
  return Promise.all(texts.map(async (text, i) => {
    const p = await planBlock(page, text, arg.projectId, arg.like);
    const made = chat?.cards[keys[i]]?.jobs.map((id) => jobs.get(id)).filter(Boolean);
    return { made: Boolean(made), tiles: (made ?? []).flatMap((j) => [j.workflowId, j.realWorkflowId]).filter(Boolean), settled: made?.every((j) => ["done", "failed", "cancelled"].includes(j.status)),
      type: p.type, model: p.family?.name, prompt: p.prompt, seconds: p.seconds > 0 ? p.seconds : null, size: p.size, count: p.count,
      shape: ["start", "start_end", "edit"].includes(p.kind) ? null : p.shape, // the picture or clip sets it
      price: p.price ?? null, route: p.info?.route ?? null, problem: p.problem ?? null };
  }));
}
// Make was pressed on some of them.
async function makeCards(page, arg) {
  const { texts, keys } = askedCards(arg);
  const { chatId, projectId } = arg;
  if (![chatId, projectId].every((id) => /^[0-9a-f-]{36}$/.test(id ?? ""))) throw new Error("Open the chat first.");
  const started = [];
  for (const i of arg.which ?? []) {
    if (!texts[i] || chats.card(chatId, keys[i])) continue;
    const p = await planBlock(page, texts[i], projectId, arg.like);
    if (p.problem || chats.card(chatId, keys[i])) continue; // pressed twice: made once
    const card = chats.setCard(chatId, projectId, keys[i], { at: Date.now(), jobs: [] });
    // The agent names what it was given by id, a character too.
    const same = { prompt: p.prompt, words: p.prompt, aspect: p.shape, projectId, batchId: P.newId(), characters: p.mediaIds };
    const flowSize = ["720p", "1080p"].includes(p.size) ? p.size : "720p";
    const spec = p.type === "image"
      ? { ...same, family: p.family, key: P.imageKey(p.family.id), shape: p.shapeEnum, seed: null, inputs: p.mediaIds }
      : { ...same, key: `${p.family.id}_${p.mode}_${p.seconds > 0 ? p.seconds : p.family.durations[0]}s_${flowSize}`, parsed: { family: p.family, mode: p.mode, seconds: p.seconds, resolution: flowSize },
        exact: true, aspectEnum: p.shape === "9:16" ? 1 : 2, kind: p.kind, mediaIds: p.mediaIds };
    let created;
    try {
      const specs = Array(p.count).fill((await withPortraits(page, [spec]))[0]);
      created = p.type === "image" ? createPictureJobs(specs, page) : await createJobs("chat", specs, page);
    } catch (e) {
      chats.setCard(chatId, projectId, keys[i], null); // nothing was started, so its card can be pressed again
      throw e;
    }
    for (const j of created) j.chatId = chatId;
    chats.setCard(chatId, projectId, keys[i], { ...card, jobs: created.map((j) => j.mediaId) });
    saveJobs();
    startAll(created, page);
    started.push(...created);
  }
  if (started.length) showChat(page, started);
  return started.length;
}

// Flow's calls about its chats: Google's answer, with the turns it never saw put back in. false: nothing of ours in it.
const CHAT_RPCS = new Set(["GN0Bre", "mrlkwd", "TunYMc", "Dcn2Le"]);
const chatJobs = (page) => (turn) => turn.jobs.map((id) => jobs.get(id)).filter(Boolean).map((j) => {
  if (!j.realMediaId && page) pageFakes.get(page)?.add(j.mediaId); // this page now shows the placeholder's tile
  return { ...j, mediaId: j.realMediaId ?? j.mediaId, workflowId: j.realWorkflowId ?? j.workflowId };
});
async function chatCall(route, rpc, post, page) {
  const inner = P.parseRequest(post).calls.find((c) => c.rpc === rpc)?.inner;
  const id = inner?.[0];
  const got = () => page && rpc === "GN0Bre" && loaded.set(page, (loaded.get(page) ?? new Map()).set(id, Date.now()));
  got();
  const mine = rpc === "mrlkwd" ? chats.withTurns(id) : chats.get(id);
  if (!mine || (rpc === "mrlkwd" && !mine.length)) return false;
  if (rpc === "TunYMc") chats.rename(id, inner[1]);
  if (rpc === "Dcn2Le") chats.remove(id);
  const fetched = await route.fetch();
  const body = await fetched.text();
  const theirs = P.parseReply(body)[rpc] ?? null; // null: Google has never heard of this chat
  const news = page && rpc === "GN0Bre" && unheard.get(page);
  const tell = news && news.chatId === id && !news.told;
  if (tell) news.told = true;
  else if (news && news.chatId === id) unheard.delete(page); // Flow did not pick the answer up
  const reply = {
    GN0Bre: () => C.mergeChat(theirs, mine, chatJobs(page), tell ? chatJobs(page)({ jobs: news.ids }) : []),
    mrlkwd: () => C.mergeChats(theirs, mine),
    TunYMc: () => theirs ?? C.chatHead(mine),
    Dcn2Le: () => theirs ?? [],
  }[rpc]();
  await sendReply(route, P.swapIds(P.setReply(body, rpc, reply), realToFakeFor(page)));
  got();
  return true;
}

// ---- picture models --------------------------------------------------------------------------------------------------
// Flow waits on this one call for its own picture models too, so the pictures are made, put into the project, and sent
// back in the reply. An edit (a picture fed in) joins the picture's own tile as a new version, like Flow's edits.
const RECAPTCHA_KEY = "6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV"; // Flow's site key (2026-10-21); the page's own is read first
async function uploadPicture(page, projectId, img, name, workflowId, clientId) {
  const file = join(CACHE, `pic-${P.newId()}`);
  writeFileSync(file, img.data);
  const token = P.newId();
  serving.set(token, file);
  let text, ms;
  try {
    ({ text, ms } = await page.evaluate(
    async ({ projectId, src, mime, name, workflowId, clientId, fallbackKey }) => {
        const t0 = performance.now();
        const chunks = [];
        for (let i = 0, parts = 1; i < parts; i++) {
          const r = await fetch(`${src}?part=${i}`, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
          if (!r.ok) throw new Error(`Flow Plus could not read its own file (${r.status}).`);
          parts = Number(r.headers.get("x-parts") || 1);
          chunks.push(await r.blob());
        }
        const blob = new Blob(chunks, { type: mime });
      const b64 = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(",")[1]);
        fr.onerror = () => reject(new Error("Could not read the picture."));
        fr.readAsDataURL(blob);
      });
      const t1 = performance.now();
      const site = document.querySelector('script[src*="recaptcha/enterprise.js"]')?.src.match(/render=([^&]+)/)?.[1];
      const token = await window.grecaptcha.enterprise.execute(site && site !== "explicit" ? site : fallbackKey, { action: "UPLOAD_IMAGE" });
      const t2 = performance.now();
      const id = () => crypto.randomUUID().toUpperCase();
      const inner = [[null, 22, null, null, workflowId, projectId, null, null, null, null, [token, 1]], b64, mime, 1, null, null, null, null, name, null, id(), clientId ?? id()];
      const form = new URLSearchParams({ "f.req": JSON.stringify([[["maseQ", JSON.stringify(inner), null, "generic"]]]) });
      const at = window.WIZ_global_data?.SNlM0e;
      if (at) form.set("at", at);
      const r = await fetch(`${location.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? ""}/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=maseQ&source-path=${encodeURIComponent(location.pathname)}&hl=en&rt=c`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", "x-same-domain": "1" },
        body: form.toString(),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await r.text();
      return { text, ms: { read: Math.round(t1 - t0), captcha: Math.round(t2 - t1), send: Math.round(performance.now() - t2), status: r.status } };
    },
    { projectId, src: `https://flow.google.com/__flowplus/file/${token}`, mime: img.mime || "image/png", name, workflowId: workflowId ?? null, clientId: clientId ?? null, fallbackKey: RECAPTCHA_KEY },
    ));
  } finally {
    serving.delete(token);
    rmSync(file, { force: true });
  }
  const media = P.parseReply(text).maseQ?.[0];
  // Each try's steps (read the file, Flow's robot check, sending), and Flow's own answer when it says no.
  log("flow upload", { MB: +(img.data.length / 1048576).toFixed(1), type: img.mime, ...ms, took: Boolean(media?.[0]), ...(media?.[0] ? {} : { reply: String(text).slice(0, 300) }) });
  if (!media?.[0] && clientId) return uploadPicture(page, projectId, img, name, workflowId); // that id was taken: any id works
  if (!media?.[0]) throw new Error("Flow did not take the picture.");
  const [width, height] = media[6]?.[2] ?? [];
  return { mediaId: media[0], workflowId: media[2], width, height, url: await mediaUrl(page, media[0]) };
}

// One picture: made, saved on the Mac, put into the project. saved: called with the file and its price as soon as it is on
// the Mac. A picture that is on the Mac already (pic.file) only goes into the project.
async function makePicture(pic, o, page, saved) {
  const f = pic.family;
  const missing = pic.file ? null : missingKey(f.id, o.tier);
  if (missing) throw new Error(missing);
  const inputs = [];
  for (const id of pic.file ? [] : pic.inputs) {
    const url = await mediaUrl(page, id);
    if (!url) throw new Error("Could not read the input picture from Flow.");
    inputs.push(url);
  }
  const t0 = Date.now();
  const kept = pic.file ? readFileSync(pic.file) : null;
  const out = kept ? { images: [{ data: kept, mime: `image/${pictureType(kept).replace("jpg", "jpeg")}` }], cost: pic.cost ?? null }
    : await makeImages({ family: f.id, tier: o.tier, route: o.route, prompt: pic.prompt, aspect: pic.aspect, resolution: o.resolution, seed: pic.seed ?? undefined, inputs });
  const t1 = Date.now();
  const title = P.shortTitle(pic.words || pic.prompt, f);
  // On the Mac first, so a paid picture is never lost; Flow gets a smaller copy of a big one (providers.mjs).
  const file = pic.file ?? keepPicture(out.images[0], title, PICTURES);
  if (saved?.(file, out.cost) === false) return null; // deleted meanwhile: it stays on the Mac only
  const copy = pictureForFlow(out.images[0], file);
  const name = `${title.normalize("NFKD").replace(/[^\x20-\x7e]/g, "").replace(/[\\/:*?"<>|]/g, " ").trim() || "Flow Plus picture"}.${pictureType(copy.data)}`;
  const t2 = Date.now();
  try {
    const up = await uploadPicture(page, pic.projectId, copy, name, pic.workflowId, pic.clientId);
    try {
      pictures.set(up.mediaId, { mediaId: up.mediaId, family: f.id, tier: o.tier ?? null, resolution: o.resolution ?? null, prompt: pic.prompt, seed: pic.seed ?? null, aspect: pic.aspect, inputs: pic.inputs, createdAt: Date.now() });
      savePictures();
    } catch (e) {
      log("pictures list not saved", String(e?.message ?? e));
    }
    return { ...up, prompt: pic.prompt, seed: pic.seed, title, projectId: pic.projectId, batchId: pic.batchId, inputs: pic.inputs, aspect: pic.aspect, cost: out.cost, family: f.id, tier: o.tier };
  } catch (e) {
    throw new Error(`${e.message} It is saved on the Mac: Movies, Flow Plus, Pictures, ${basename(file)}`);
  } finally {
    log("picture steps", { family: f.id, tier: o.tier, size: o.resolution ?? null, makeSeconds: Math.round((t1 - t0) / 1000), intoFlowSeconds: Math.round((Date.now() - t2) / 1000),
      madeMB: +(out.images[0].data.length / 1048576).toFixed(1), sentMB: +(copy.data.length / 1048576).toFixed(1), file: basename(file) });
  }
}

// The old layout: the pictures go back in the reply to Flow's one call.
async function makePictures(route, pics, page) {
  const started = Date.now();
  const made = await Promise.allSettled((await withPortraits(page, pics)).map((pic) => makePicture(pic, optionsFor(pic.family.id), page)));
  const done = made.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const errors = made.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message ?? r.reason));
  log("pictures", { family: pics[0].family.id, asked: pics.length, made: done.length, seconds: Math.round((Date.now() - started) / 1000), cost: done.map((d) => d.cost),
    edit: Boolean(pics[0].workflowId), aspect: pics[0].aspect, errors, prompt: pics[0].prompt.slice(0, 80) });
  if (errors.length) notify(`Flow Plus: ${pics[0].family.name} ${done.length ? `made ${done.length} of ${pics.length}` : "failed"}`, errors[0], page);
  if (!done.length) return route.fulfill({ status: 500, contentType: "text/plain", body: errors[0] ?? "Flow Plus could not make the picture." });
  return route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: P.buildReply("ogiZ0b", P.imageReply(done)) });
}

// A new job, known to the page that asked for it (its tile keeps the placeholder id until the next reload).
function remember(job, page) {
  Object.defineProperty(job, "page", { value: page, enumerable: false, writable: true });
  jobs.set(job.mediaId, job);
  if (page) pageFakes.get(page)?.add(job.mediaId);
  return job;
}

// One job per clip asked for, not started yet.
async function createJobs(rpc, specs, page) {
  const created = [];
  const real = fakeToReal();
  const asked = new Set(); // ask once per Generate click, not once per clip (x2 to x4)
  for (const s of specs) {
    const { family, mode, seconds, resolution } = s.parsed;
    // The extra choices from the Flow Plus panel. Shapes do not apply to start / end frames (the picture sets it).
    const o = optionsFor(family.id);
    // First use of a model with no key saved: ask for one right here (its maker's key or an OpenRouter key).
    const ask = makerOf(family.id, o.tier) ?? "openrouter";
    if (missingKey(family.id, o.tier) && !asked.has(ask)) {
      asked.add(ask);
      const key = await askKeyAsync(ask);
      if (key) setKey(keySlot(ask, key), key);
    }
    const error = s.lost ? "The pictures for this clip are gone. Add them again and press Generate." : missingKey(family.id, o.tier);
    const info = familyInfo(family.id, o);
    const frames = s.kind === "start" || s.kind === "start_end";
    const aspect = !s.exact && !frames && info.extraAspects.includes(o.aspect) ? o.aspect : s.aspect;
    const [aw, ah] = aspect.split(":").map(Number);
    const job = {
      mediaId: P.newId(),
      workflowId: P.newId(),
      projectId: s.projectId,
      batchId: s.batchId,
      key: s.key,
      family: family.id,
      tier: o.tier,
      route: o.route ?? "auto",
      provider: info.route,
      mode,
      kind: s.kind,
      seconds: mode === "v2v" && seconds == null ? -1 : pickDuration(info.durations, seconds),
      resolution: pickResolution(info, resolution ?? (info.resolutions.includes("720p") ? "720p" : info.resolutions[0]), o.resolution),
      resolutionEnum: P.resolutionEnum(resolution),
      aspect,
      aspectEnum: aspect === s.aspect ? s.aspectEnum : ah > aw ? 1 : 2, // the waiting tile: tall or wide
      audio: o.audio !== false,
      seed: Number.isInteger(o.seed) ? o.seed : undefined,
      promptExtend: info.promptExtend ? o.promptExtend !== false : undefined,
      prompt: s.prompt,
      inputIds: s.mediaIds.map((id) => real.get(id) ?? id),
      inputFiles: s.inputFiles,
      title: P.shortTitle(s.words || s.prompt, family),
      createdAt: Date.now(),
      status: error ? "failed" : "queued",
      error: error || undefined,
    };
    created.push(remember(job, page));
  }
  saveJobs();
  log("generate", rpc, created.map((j) => ({ id: j.mediaId, key: j.key, tier: j.tier, via: j.provider, aspect: j.aspect, res: j.resolution, secs: j.seconds, audio: j.audio, seed: j.seed,
    rewrite: j.promptExtend, inputs: j.inputIds, kind: j.kind, prompt: j.prompt.slice(0, 80) })));
  return created;
}
function startAll(created, page) {
  for (const j of created) {
    if (j.status === "queued") (j.type === "image" ? runPicture : runJob)(j);
    else if (j.error) notify(`Flow Plus: ${j.title} failed`, j.error, page);
  }
}

async function startJobs(route, rpc, specs, page) {
  const created = await createJobs(rpc, await withPortraits(page, specs.map((s) => P.withInputs(s, jobs.values()))), page);
  const again = takePlace(created, page);
  await sendReply(route, P.buildReply(rpc, P.generateReply(created, credits)));
  startAll(created, page);
  if (again) showAgain(page, created);
}

// Retry on a failed tile in a chat comes as a plain request, and Flow then deletes the failed one, which would leave
// "Video has been deleted" in the chat. The new clip takes the failed one's place, and the chat loads again to show it.
const chatOn = (page) => chats.get(page?.url().match(/\/chat\/([0-9a-f-]{36})/i)?.[1]);
function failedLike(chat, key, prompt) {
  const failed = chats.jobsIn(chat?.id).map((id) => jobs.get(id)).filter((j) => j?.status === "failed" && j.key === key);
  return failed.findLast((j) => j.prompt === prompt) ?? (failed.length === 1 ? failed[0] : null);
}
function takePlace(created, page) {
  const chat = chatOn(page);
  let took = false;
  for (const job of created) {
    const old = failedLike(chat, job.key, job.prompt);
    if (!old || old === job) continue;
    old.status = "cancelled";
    job.chatId = chat.id;
    chats.swapJob(chat.id, old.mediaId, job.mediaId);
    took = true;
  }
  if (took) saveJobs();
  return took;
}
async function showAgain(page, created) {
  page?.evaluate((f) => window[f]?.(true), `${PANEL}ShowChat`).catch(() => {});
  await sleep(1500); // Flow's delete of the failed one goes first
  await showChat(page, created);
}
// Flow does not know which outside model a failed picture was for and asks one of its own, so the failed job says it.
function pictureAgain(pic, page) {
  const failed = chats.jobsIn(chatOn(page)?.id).map((id) => jobs.get(id)).filter((j) => j?.type === "image" && j.status === "failed");
  const old = failed.findLast((j) => j.prompt === pic.prompt);
  const family = old && P.imageFamilyOf(old.key);
  return family ? { ...pic, family, key: old.key, aspect: old.aspect, shape: old.aspectEnum, inputs: old.inputIds ?? [], projectId: old.projectId } : null;
}
async function retryPictures(route, pics, page, rpc = "ogiZ0b") {
  if (!pics.every((pic) => failedLike(chatOn(page), pic.key, pic.prompt))) return false;
  const created = createPictureJobs(pics, page);
  takePlace(created, page);
  const going = created.filter((j) => j.status === "queued");
  const shown = showAgain(page, created);
  const made = (await Promise.all(created.map((j) => (j.status === "queued" ? runPicture(j) : null)))).filter(Boolean);
  if (made.length) await sendReply(route, P.buildReply(rpc, P.imageReply(made))).catch(() => {});
  else await route.fulfill({ status: 500, contentType: "text/plain", body: created[0].error ?? "Flow Plus could not make the picture." }).catch(() => {});
  const failed = going.filter((j) => j.status === "failed");
  if (failed.length) shown.then(() => showAgain(page, failed)); // Flow no longer asks about these: their tiles would count on
  return true;
}

// The chat layout: one job per picture, so each shows its own % tile like a clip does.
function createPictureJobs(pics, page) {
  const real = fakeToReal();
  const created = pics.map((pic) => {
    const o = optionsFor(pic.family.id);
    const missing = missingKey(pic.family.id, o.tier);
    return remember({
      type: "image", mediaId: P.newId(), workflowId: P.newId(), projectId: pic.projectId, batchId: pic.batchId, key: pic.key, family: pic.family.id, tier: o.tier,
      route: o.route ?? "auto", resolution: o.resolution ?? undefined, aspect: pic.aspect, aspectEnum: pic.shape, seed: pic.seed ?? undefined, prompt: pic.prompt,
      inputIds: pic.inputs.map((id) => real.get(id) ?? id), title: P.shortTitle(pic.words || pic.prompt, pic.family), createdAt: Date.now(),
      status: missing ? "failed" : "queued", error: missing || undefined,
    }, page);
  });
  saveJobs();
  log("pictures asked for", created.map((j) => ({ id: j.mediaId, family: j.family, tier: j.tier, size: j.resolution, aspect: j.aspect, inputs: j.inputIds, prompt: j.prompt.slice(0, 80) })));
  return created;
}
async function runPicture(job) {
  try {
    const page = await waitPage(job, 10);
    if (!page) throw new Error("No Flow window is open to make the picture in.");
    if (job.status === "cancelled") return;
    job.status = "running";
    saveJobs();
    // Google names an uploaded picture after the id it is sent with, so the tile's own id becomes the picture's.
    const pic = { family: findFamily(job.family), prompt: job.prompt, aspect: job.aspect, seed: job.seed ?? null, inputs: job.inputIds ?? [], projectId: job.projectId,
      batchId: job.batchId, workflowId: null, clientId: job.mediaId.toUpperCase(), cost: job.cost, file: job.file && existsSync(job.file) ? job.file : null };
    if (!pic.family) throw new Error("That picture model is not in the list any more.");
    const up = await makePicture(pic, { tier: job.tier, route: job.route, resolution: job.resolution }, page, (file, cost) => {
      job.file = file;
      job.cost = cost ?? null;
      const wanted = job.status !== "cancelled";
      if (wanted) job.status = "uploading";
      saveJobs();
      return wanted;
    });
    if (!up) return;
    if (job.status === "cancelled") return await deleteInFlow(job, up.mediaId, up.workflowId);
    job.realMediaId = up.mediaId;
    job.realWorkflowId = up.workflowId;
    job.status = "done";
    saveJobs();
    log("picture done", job.mediaId, "->", job.realMediaId, job.cost != null ? `$${job.cost.toFixed(3)}` : "");
    return up;
  } catch (e) {
    if (job.status === "cancelled") return log("picture stopped after it was deleted", job.mediaId, String(e?.message ?? e));
    job.status = "failed";
    job.error = String(e?.message ?? e);
    saveJobs();
    log("picture failed", job.mediaId, job.error);
    notify(`Flow Plus: ${job.title} failed`, job.error, pickPage(job));
  }
}

// A clip or picture that is not in Flow yet, the way Flow lists its own: 2 being made, 4 failed.
const waitingRecord = (job) => (job.type === "image" ? C.pictureRecord : P.mediaRecord)(job, job.status === "failed" || job.status === "cancelled" ? 4 : 2);
const sendReply = (route, body) => route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body });
// The page's call to Google with other ids (or other arguments) in it, and Google's answer.
async function askGoogle(route, parsed, page) {
  const params = new URLSearchParams(P.encodeRequest(parsed));
  params.set("f.req", P.swapIds(params.get("f.req"), fakeToReal()));
  const fetched = await route.fetch({ postData: params.toString() });
  return { fetched, body: P.swapIds(fixClips(await fetched.text()), realToFakeFor(page)) };
}

// The chat layout asks how its tiles are doing by media id or by tile id. Google does not know the ones still being made,
// so Flow Plus answers for those and Google for the rest. false: none of ours.
// A finished Flow Plus picture is an upload to Google, and iFxMud calls every uploaded picture "failed" (2026-12-21), so
// Flow Plus answers for those too.
const TILE_RPCS = new Set(["iFxMud", "bOKtO", "vrrFtb", "as29s"]);
async function tileCheck(route, rpc, post, page) {
  const parsed = P.parseRequest(post);
  const call = parsed.calls.find((c) => c.rpc === rpc);
  if (rpc === "as29s") {
    const job = jobs.get(call?.inner?.[0]);
    if (!job || job.realMediaId) return false;
    await sendReply(route, P.buildReply(rpc, waitingRecord(job)));
    return true;
  }
  const ask = C.readAsk(rpc, call?.inner);
  if (!ask) return false;
  const mine = new Map(); // asked id -> the answer to it
  for (const j of jobs.values()) {
    if (j.status === "cancelled") continue; // deleted: Flow shows its own "deleted" card
    if (!j.realMediaId) {
      if (ask.ids.includes(j[ask.by])) mine.set(j[ask.by], rpc === "vrrFtb" ? C.tileRecord(j) : waitingRecord(j));
    } else if (rpc === "iFxMud" && j.type === "image") {
      const id = ask.ids.find((x) => x === j.mediaId || x === j.realMediaId);
      const record = id && C.madePicture(await pageRpc(page, "as29s", [j.realMediaId]).catch(() => null));
      if (record) mine.set(id, record);
    }
  }
  if (!mine.size) return false;
  const records = JSON.parse(P.swapIds(JSON.stringify([...mine.values()]), realToFakeFor(page)));
  const others = ask.ids.filter((id) => !mine.has(id));
  if (!others.length) {
    await sendReply(route, P.buildReply(rpc, [records]));
    return true;
  }
  call.inner = ask.with(others);
  const { fetched, body } = await askGoogle(route, parsed, page);
  const theirs = P.parseReply(body)[rpc] ?? [];
  await route.fulfill({ response: fetched, body: P.setReply(body, rpc, [[...records, ...(theirs[0] ?? [])], ...theirs.slice(1)]) });
  return true;
}

// Everything in a project, asked for when it opens. Google does not know the clips and pictures still being made, so they
// are put in: their % tiles are still there after a reload. A finished clip that Google is still processing is on its list
// already, and would show twice.
async function projectContents(route, post, page) {
  const parsed = P.parseRequest(post);
  const projectId = String(parsed.calls[0]?.inner?.[0] ?? "").replace(/^projects\//, "");
  const waiting = [...jobs.values()].filter((j) => j.projectId === projectId && !j.realMediaId && ["queued", "running", "uploading"].includes(j.status));
  if (!waiting.length) return false;
  const { fetched, body } = await askGoogle(route, parsed, page);
  const all = P.parseReply(body).Zzl0ze;
  if (Array.isArray(all)) {
    const twice = new Set(waiting.flatMap((j) => (j.inFlow ? [j.inFlow.mediaId, j.inFlow.workflowId] : [])));
    const theirs = (list) => (list ?? []).filter((x) => !twice.has(x?.[0]));
    all[1] = [...theirs(all[1]), ...waiting.map(C.tileRecord)];
    all[2] = [...theirs(all[2]), ...waiting.map(waitingRecord)];
    for (const j of waiting) pageFakes.get(page)?.add(j.mediaId);
  }
  await route.fulfill({ response: fetched, body: Array.isArray(all) ? P.setReply(body, "Zzl0ze", all) : body });
  return true;
}

async function statusCheck(route, post, page) {
  const parsed = P.parseRequest(post);
  const call = parsed.calls.find((c) => c.rpc === "jwpduf");
  const ids = (call?.inner?.[2] ?? []).map((x) => x[0]);
  const synthetic = [];
  const forward = [];
  for (const id of ids) {
    const job = jobs.get(id);
    if (!job) forward.push(id);
    else if (job.realMediaId) forward.push(job.realMediaId);
    else synthetic.push(waitingRecord(job));
  }
  let records = [];
  let left = credits;
  if (forward.length) {
    call.inner[2] = forward.map((id) => [id]);
    const fetched = await route.fetch({ postData: P.encodeRequest(parsed) });
    const body = P.swapIds(fixClips(await fetched.text()), realToFakeFor(page));
    if (!synthetic.length) return route.fulfill({ response: fetched, body });
    const rep = P.parseReply(body).jwpduf;
    records = rep?.[2] ?? [];
    left = rep?.[1] ?? credits;
  }
  return route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: P.buildReply("jwpduf", [null, left, [...records, ...synthetic]]) });
}

// /__flowplus/file/<token>: a finished clip, for the upload. /__flowplus/sound/<name>: a voice or music file, for the
// panel's play button. /__flowplus/original/<Flow media id>: a clip's full-quality file, for Flow's Download (ui.js).
async function onFile(route) {
  const url = new URL(route.request().url());
  const [kind, last] = url.pathname.split("/").slice(-2);
  // Flow adds "=d" (download) or "=mm,..." after the last "=" of a video link.
  const name = last.split("=")[0];
  let decoded;
  if (kind === "sound") {
    try {
      decoded = decodeURIComponent(last);
    } catch {
      return route.fulfill({ status: 400, body: "" });
    }
  }
  const file = kind === "sound" ? soundFile(decoded)
    : kind === "upscaled" ? (/^[\w-]+$/.test(name) ? join(UPSCALED, `${name}.mp4`) : null)
    : kind === "original" ? flowPlusClips().get(name)?.file
    : serving.get(last);
  if (!file || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
  if (url.searchParams.has("part")) {
    const rawPart = url.searchParams.get("part");
    const part = Number(rawPart);
    if (rawPart === "" || !Number.isSafeInteger(part) || part < 0) return route.fulfill({ status: 400, body: "" });
    const { buf, parts } = readPart(file, part);
    return route.fulfill({ status: 200, body: buf, contentType: "application/octet-stream", headers: { "x-parts": String(parts), "cache-control": "no-store" } });
  }
  const type = kind === "sound" ? (file.endsWith(".wav") ? "audio/wav" : "audio/mpeg") : "video/mp4";
  return route.fulfill({ status: 200, path: file, contentType: type, headers: { "cache-control": "no-store" } });
}

// ---- the model list ---------------------------------------------------------------------------------------------------
// Checks OpenRouter's lists when the last check is over 12 hours old. New models show in Flow after its next reload.
async function updateCatalog() {
  if (!needsRefresh()) return;
  const first = !cacheExists();
  try {
    const { catalog: c, added } = await refreshCatalog();
    log("model list updated", { video: c.video.length, image: c.image.length, speech: c.speech.length, music: c.music.length, added });
    const names = added.map((id) => findFamily(id)?.name).filter(Boolean);
    if (names.length && !first) notify("Flow Plus has new models", `${names.join(", ")}. Reload Flow (Cmd+R) to see them.`);
  } catch (e) {
    log("model list check failed", String(e?.message ?? e));
  }
}

// ---- the phone page (src/phone) ----------------------------------------------------------------------------------------
// Google's Flow app on the iPhone has only Google's models and hands out only Google's smaller copy of a clip. This page
// makes clips on the Flow Plus models from the phone and saves the full-quality file to Photos. It listens on 127.0.0.1;
// optional Tailscale Serve gives your phone a private https link to it. It has only these routes, never the agents'
// /upload, which takes any file path on the Mac.
const PHONE_PORT = Number(process.env.FLOWPLUS_PHONE_PORT ?? 8913);
const PHONE_DIR = join(import.meta.dirname, "phone");
const PHONE_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/simple": ["simple.html", "text/html; charset=utf-8"],
  "/app.webmanifest": ["app.webmanifest", "application/manifest+json"],
  "/icon-180.png": ["icon-180.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
  "/favicon.png": ["favicon.png", "image/png"],
};
const PROJECTS_FILE = join(HOME, "projects.json");
let projects = [];
try {
  projects = JSON.parse(readFileSync(PROJECTS_FILE, "utf8"));
} catch {}
let projectsAt = 0;
// Flow's project list, read from a Flow window at most once a minute and kept for when no window is open.
async function refreshProjects() {
  const page = flowPages()[0];
  if (!page || Date.now() - projectsAt < 60_000) return;
  projectsAt = Date.now();
  try {
    const list = (await pageRpc(page, "UpteDb", ["projects/*", 30, null, null, null, null, [1]]))?.[0] ?? [];
    const got = list.map((p) => ({ id: p?.[0], name: String(p?.[1]?.[0] || "Untitled") })).filter((p) => /^[0-9a-f-]{36}$/.test(p.id ?? ""));
    if (got.length) {
      projects = got;
      atomicWrite(PROJECTS_FILE, JSON.stringify(projects, null, 1));
    }
  } catch (e) {
    log("project list failed", String(e?.message ?? e));
  }
}
const newest = (list) => [...list].sort((a, b) => b.createdAt - a.createdAt)[0];
const lastProject = () => newest([...jobs.values()].filter((j) => j.projectId))?.projectId ?? projects[0]?.id ?? null;

function phoneState() {
  const fams = new Map(P.videoFamilies().map((f) => [f.id, f]));
  const frameNames = (t) => [...((t.frames ?? []).includes("first_frame") ? ["start"] : []), ...((t.frames ?? []).includes("last_frame") ? ["end"] : [])];
  const models = (catalog().video ?? []).map((f) => {
    const o = optionsFor(f.id);
    const info = familyInfo(f.id, o);
    const t = tierOf(f, o.tier);
    const missing = missingKey(f.id, o.tier);
    // Each version has its own prices, sizes and sound (Wan Prime costs more, Hailuo Max is 768p with no sound).
    const versions = f.tiers.map((x) => {
      const vi = familyInfo(f.id, { ...o, tier: x.tier });
      const why = missingKey(f.id, x.tier);
      return { value: x.tier, label: x.label, sizes: vi.allResolutions, lengths: vi.durations, shapes: x.aspects ?? [], sound: vi.audio, frames: frameNames(x), prices: vi.prices, ready: !why, why };
    });
    return {
      id: f.id, name: f.name, versions,
      sizes: info.allResolutions, lengths: info.durations, shapes: t.aspects ?? [], sound: info.audio,
      frames: frameNames(t),
      references: fams.get(f.id)?.modes.includes("r2v") ? fams.get(f.id).maxRefs : 0,
      prices: info.prices, ready: !missing, why: missing,
    };
  });
  const j = newest([...jobs.values()].filter((x) => x.type !== "image"));
  const last = uiOptions.phoneLast ?? (j ? { model: j.family, version: j.tier ?? "", size: j.resolution, length: j.seconds, shape: j.aspect, sound: j.audio !== false } : {});
  return { models, projects, last: { ...last, project: last.project ?? lastProject() } };
}

const PHONE_STATUS = { queued: "making", running: "making", uploading: "making", done: "done", failed: "failed", cancelled: "failed" };
const SHORT_SIDE = { "480p": 480, "720p": 720, "768p": 768, "1080p": 1080, "2K": 1440, "4K": 2160 };
// A Flow Plus clip as the phone page shows it. agent: a clip an AI agent made (mcp.mjs, agent-jobs).
function phoneClip(j, agent = false) {
  const own = ownFile(j.file);
  const id = agent ? `agent-${j.id}` : j.mediaId;
  const family = agent ? j.model : j.family;
  const [aw, ah] = String(j.aspect ?? "16:9").split(":").map(Number);
  const short = SHORT_SIDE[j.resolution] ?? 720;
  const expected = P.videoFamilies().find((f) => f.id === family)?.expectedSeconds ?? 180;
  const status = own.file ? "done" : (PHONE_STATUS[j.status] ?? "making");
  return {
    id, title: j.title, prompt: j.prompt, model: findFamily(family)?.name ?? family, status,
    percent: status === "done" ? 100 : status === "failed" ? 0 : Math.min(95, Math.round(((Date.now() - j.createdAt) / 1000 / expected) * 100)),
    error: status === "failed" ? String(j.error || "It did not work.").slice(0, 300) : "",
    createdAt: j.createdAt, length: j.seconds, size: j.resolution, shape: j.aspect,
    width: own.width ?? (ah > aw ? short : Math.round((short * aw) / ah)), height: own.height ?? (ah > aw ? Math.round((short * ah) / aw) : short),
    bytes: own.file ? statSync(own.file).size : 0, cost: j.cost ?? j.task?.estimate ?? j.estimate ?? null, video: own.file ? `clip/${id}.mp4` : null,
  };
}
function phoneClips() {
  const list = [];
  for (const j of jobs.values()) {
    if (j.type === "image") continue;
    // Older clips have only Google's copy left, which the Flow app already gives him.
    const busy = ["queued", "running", "uploading"].includes(j.status);
    if (ownFile(j.file).file || busy || (j.from === "phone" && Date.now() - j.createdAt < 86400_000)) list.push(phoneClip(j));
  }
  for (const a of agentJobs()) if ((a.kind ?? "video") === "video" && ownFile(a.file).file) list.push(phoneClip(a, true));
  return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 60);
}
const phoneFile = (id) => (id.startsWith("agent-") ? agentJobs().find((a) => `agent-${a.id}` === id)?.file : jobs.get(id)?.file);

// A clip asked for on the phone. The pictures come as data links and are saved as files for the model.
async function phoneMake(a) {
  const f = findFamily(a.model);
  if (!f || f.type !== "video") return { ok: false, message: "Pick a video model." };
  const prompt = String(a.prompt ?? "").trim();
  if (!prompt) return { ok: false, message: "Type what to make first." };
  const saved = optionsFor(f.id);
  const t = tierOf(f, typeof a.version === "string" ? a.version : saved.tier);
  const missing = missingKey(f.id, t.tier);
  if (missing) return { ok: false, message: missing };
  const o = { ...saved, tier: t.tier };
  const info = familyInfo(f.id, o);
  const fam = P.videoFamilies().find((x) => x.id === f.id);
  const use = ["start", "start_end", "references"].includes(a.use) ? a.use : "text";
  const pics = (Array.isArray(a.pictures) ? a.pictures : []).filter((p) => typeof p === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(p));
  const frames = t.frames ?? [];
  if (use !== "text" && !pics.length) return { ok: false, message: "Add a picture first." };
  if ((use === "start" || use === "start_end") && !frames.includes("first_frame")) return { ok: false, message: `${f.name} cannot start from a picture.` };
  if (use === "start_end" && (!frames.includes("last_frame") || pics.length < 2)) return { ok: false, message: `${f.name} needs two pictures for start and end.` };
  if (use === "references" && !fam?.modes.includes("r2v")) return { ok: false, message: `${f.name} cannot take ingredient pictures.` };
  const seconds = pickDuration(info.durations, Number(a.length) || 5);
  const resolution = pickResolution(info, String(a.size ?? ""), null);
  const aspect = (t.aspects ?? []).includes(a.shape) ? a.shape : (t.aspects ?? [])[0] ?? "16:9";
  const [aw, ah] = aspect.split(":").map(Number);
  const mediaId = P.newId();
  const dir = join(CACHE, "phone");
  mkdirSync(dir, { recursive: true });
  const inputFiles = pics.slice(0, use === "references" ? fam.maxRefs : use === "start_end" ? 2 : use === "start" ? 1 : 0).map((p, i) => {
    const [, type, data] = p.match(/^data:image\/(\w+);base64,(.*)$/s);
    const file = join(dir, `${mediaId}-${i + 1}.${type === "jpeg" ? "jpg" : type}`);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  });
  const projectId = /^[0-9a-f-]{36}$/.test(a.project ?? "") ? a.project : lastProject();
  const flowRes = ["720p", "1080p"].includes(resolution) ? resolution : "720p";
  const job = {
    mediaId, workflowId: P.newId(), projectId: projectId ?? undefined, from: "phone", key: `${f.id}_t2v_${seconds}s_${flowRes}`,
    family: f.id, tier: t.tier, route: o.route ?? "auto", provider: info.route, mode: "t2v", kind: use, seconds, resolution,
    resolutionEnum: P.resolutionEnum(flowRes), aspect, aspectEnum: ah > aw ? 1 : 2, audio: info.audio ? a.sound !== false : false,
    seed: Number.isInteger(o.seed) ? o.seed : undefined, promptExtend: info.promptExtend ? o.promptExtend !== false : undefined,
    prompt, inputFiles, title: P.shortTitle(prompt, f), createdAt: Date.now(), status: "queued",
  };
  jobs.set(mediaId, job);
  uiOptions.phoneLast = { model: f.id, version: t.tier, size: resolution, length: seconds, shape: aspect, sound: job.audio, project: projectId };
  saveOptions();
  saveJobs();
  log("phone generate", { id: mediaId, family: f.id, tier: t.tier, res: resolution, secs: seconds, aspect, audio: job.audio, use, pictures: inputFiles.length, project: projectId, prompt: prompt.slice(0, 80) });
  runJob(job);
  return { ok: true, clip: phoneClip(job) };
}

// A clip file with Range support (the iPhone's video player asks for parts). save: as a download.
function sendVideo(req, res, file, save, type = "video/mp4") {
  const size = statSync(file).size;
  const headers = { "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=86400" };
  if (save) headers["content-disposition"] = `attachment; filename="${basename(file).replace(/[^\x20-\x7e]|"/g, "")}"`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0;
  let end = size - 1;
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), size - 1);
    } else start = Math.max(0, size - Number(m[2]));
    if (start > end) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    headers["content-range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["content-length"] = end - start + 1;
  res.writeHead(headers["content-range"] ? 206 : 200, headers);
  if (req.method === "HEAD") return res.end();
  pipeline(createReadStream(file, { start, end }), res, () => {}); // closes the file when the phone stops loading early
}

// The phone app (src/phone/index.html): Flow's own phone screens from a Flow Plus window on the Mac (src/live.mjs).
const live = startLive({
  log, test: TEST, flowUrl, home: HOME, cache: CACHE, sendFile: sendVideo, openApp,
  context: () => (attached ? ctx : null), browser: () => chrome, ready: () => attached && Boolean(ctx),
  busy: (page) => [...jobs.values()].some((j) => j.page === page && ["queued", "running", "uploading"].includes(j.status)),
});
// Only the phone page itself may make clips, send files or drive the phone window. Any other website open on the
// phone could reach this link too (the phone is on the tailnet), but its requests carry its own Origin.
// The page is reached only as this Mac (127.0.0.1, localhost) or through Tailscale Serve, which keeps the tailnet
// hostname as Host. A web page that renamed itself to reach this port (DNS rebinding) sends its own name as both
// Origin and Host, so it is refused by Host, reads included.
const PHONE_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|([a-z0-9-]+\.)+ts\.net)(:\d+)?$/i;
function sameOrigin(req) {
  if (!PHONE_HOST.test(req.headers.host ?? "")) return false;
  const origin = req.headers.origin;
  if (!origin) return req.method === "GET" || req.method === "HEAD";
  try {
    const host = new URL(origin).host;
    const fwd = typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].trim() : "";
    return host === req.headers.host || (PHONE_HOST.test(fwd) && host === fwd);
  } catch {
    return false;
  }
}

function startPhone() {
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(obj));
    };
    try {
      const url = new URL(req.url ?? "/", "http://phone");
      const get = req.method === "GET" || req.method === "HEAD";
      if (!sameOrigin(req)) return send(403, { ok: false, message: "Not from the Flow Plus page." });
      if (get && PHONE_FILES[url.pathname]) {
        const [name, type] = PHONE_FILES[url.pathname];
        const file = join(PHONE_DIR, name);
        if (!existsSync(file)) return send(404, { error: "Not here." });
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
        return res.end(req.method === "HEAD" ? undefined : readFileSync(file));
      }
      if (get && url.pathname === "/api/state") {
        await Promise.race([refreshProjects(), sleep(2500)]);
        return send(200, phoneState());
      }
      if (get && url.pathname === "/api/clips") return send(200, { clips: phoneClips() });
      if (req.method === "POST" && url.pathname === "/api/make") {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 60 * 1024 * 1024) return send(413, { ok: false, message: "Those pictures are too big. Pick fewer." });
          chunks.push(c);
        }
        return send(200, await phoneMake(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
      }
      const clip = get && url.pathname.match(/^\/clip\/([\w-]+)\.mp4$/);
      const file = clip ? phoneFile(clip[1]) : null;
      if (file && existsSync(file)) return sendVideo(req, res, file, url.searchParams.has("save"));
      if (await live.route(req, res, url)) return;
      send(404, { error: "Not here." });
    } catch (e) {
      log("phone page error", String(e?.stack ?? e).slice(0, 300));
      if (!res.headersSent) send(500, { ok: false, message: String(e?.message ?? e).slice(0, 300) });
      else res.destroy();
    }
  });
  // The phone app's live link: pictures of the page one way, touches and typing the other.
  server.on("upgrade", (req, socket, head) => {
    let path;
    try {
      path = new URL(req.url ?? "/", "http://phone").pathname;
    } catch {
      return socket.destroy();
    }
    const ok = path === "/live" && req.headers.origin && sameOrigin(req);
    if (ok) live.upgrade(req, socket, head);
    else socket.destroy();
  });
  return new Promise((resolve) => {
    server.once("error", (e) => {
      log("phone page did not start", String(e?.message ?? e));
      resolve(null);
    });
    server.listen(PHONE_PORT, "127.0.0.1", () => resolve(server));
  });
}

// ---- small local API for the app launcher and the agents' MCP ----------------------------------------------------
// Only programs on this Mac call it (tools.mjs, the app launcher's curl, a second bridge.mjs), and none of them is a web
// page. A web page open in any browser could otherwise make it upload any file on the Mac (/upload takes a path) or open
// windows: browsers always name the page in Origin, and a page that renamed itself to reach this port (DNS rebinding)
// still shows its own name in Host.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const HTTP_BODY_LIMIT = 1024 * 1024;
function startHttp() {
  const server = http.createServer(async (req, res) => {
    const send = (code, obj, extraHeaders = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...extraHeaders });
      res.end(JSON.stringify(obj));
    };
    const rejectLarge = () => {
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "Request body too large (1 MB limit)." }), () => {
        if (!req.complete) req.destroy();
      });
    };
    if (req.headers.origin || !LOCAL_HOST.test(req.headers.host ?? "")) {
      req.resume();
      return send(403, { error: "Only programs on this Mac may use the Flow Plus helper." });
    }
    if (Number(req.headers["content-length"]) > HTTP_BODY_LIMIT) {
      return rejectLarge();
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > HTTP_BODY_LIMIT) return rejectLarge();
        chunks.push(c);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      let data = {};
      if (body) {
        try {
          data = JSON.parse(body);
        } catch {
          return send(400, { error: "Invalid JSON." });
        }
      }
      if (req.method === "GET" && req.url === "/health")
        return send(200, { ok: true, windows: flowPages().filter((p) => !live.isPhonePage(p)).length, jobs: jobs.size, service: SERVICE, phone: live.connected() });
      if (req.method === "GET" && req.url === "/jobs")
        return send(200, [...jobs.values()].slice(-30).map(({ page, ...j }) => j));
      if (req.method === "POST" && req.url === "/open") {
        // Like any Mac app: clicking the icon again brings the open window forward, or opens one if none is left.
        const page = await ownWindow();
        if (page) await page.bringToFront().catch(() => openWindow());
        else openWindow();
        return send(200, { ok: true, focused: Boolean(page) });
      }
      // flow-mcp asks for this when the agents need Flow Plus and it is closed (FLOW_MCP_SHARED_OPEN, see mcp.mjs).
      if (req.method === "POST" && req.url === "/open-for-agents") {
        if (await portFree(CDP_PORT)) openWindow({ hidden: true });
        return send(200, { ok: true });
      }
      if (req.method === "POST" && req.url === "/upload") {
        // { file, title, projectId? } -> puts a finished clip into the open Flow project.
        const page = flowPages().find((p) => !data.projectId || p.url().includes(data.projectId)) ?? flowPages()[0];
        if (!page) return send(409, { error: "No Flow Plus window is open." });
        const projectId = data.projectId ?? page.url().match(/\/project\/([0-9a-f-]{36})/)?.[1];
        if (!projectId) return send(409, { error: "Open a project in the Flow Plus window first." });
        if (!existsSync(data.file) || !statSync(data.file).isFile()) return send(400, { error: `No such file: ${data.file}` });
        const up = await uploadToFlow(page, projectId, data.file, data.title || "Flow Plus clip");
        return send(200, { projectId, mediaId: up.mediaId, workflowId: up.workflow?.name });
      }
      send(404, { error: "unknown" });
    } catch (e) {
      send(500, { error: String(e?.message ?? e) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(HTTP_PORT, "127.0.0.1", () => resolve(server));
  });
}

const SERVICE_LABEL = process.env.FLOWPLUS_SERVICE_LABEL ?? APP_ID;
const JOB_PLIST = join(homedir(), "Library/LaunchAgents", `${SERVICE_LABEL}.plist`);
const STANDBY_MS = Number(process.env.FLOWPLUS_STANDBY_MS ?? 10_000); // how often the waiting helper looks at the port
const YIELD_MS = Number(process.env.FLOWPLUS_YIELD_MS ?? 30_000); // how long the app's own helper lets the launchd job go first
const LOOK_MS = Number(process.env.FLOWPLUS_LOOK_MS ?? 5000); // how often the helper looks whether Flow Plus is still open
const CONNECT_MS = Number(process.env.FLOWPLUS_CONNECT_MS ?? 120_000); // how long Flow Plus may take to let the helper in
// A refused connection is the only proof that no helper, or no Flow Plus, is there. On a busy Mac both can take many
// seconds to answer, but macOS still accepts the connection for them, so silence proves nothing.
const portFree = (port = HTTP_PORT) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), resolve(false)));
    socket.once("error", (e) => resolve(e.code === "ECONNREFUSED"));
  });

// The launchd job's start: it waits for as long as a helper that the app started has the port (that one stops when its
// window closes). It never asks for the window and never quits because an answer was slow: on 2026-12-21 it did both,
// and Flow Plus jumped in front of his work five times.
async function startWhenFree() {
  for (let told = false; ; await sleep(STANDBY_MS)) {
    if (await portFree()) {
      try {
        return await startHttp();
      } catch (e) {
        if (e.code !== "EADDRINUSE") throw e; // taken a moment ago: another helper was quicker
      }
    }
    if (!told) log(`port ${HTTP_PORT} is in use by another helper, waiting until it stops`);
    told = true;
  }
}

async function bridgeRunning() {
  try {
    return (await fetch(`http://127.0.0.1:${HTTP_PORT}/health`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

// Takes over the Flow Plus Chrome (Flow's calls, the panel, every window). Returns when that Chrome goes away.
async function attach(onReady) {
  // noDefaults: Playwright leaves Chrome's downloads alone. Any Browser.setDownloadBehavior call (even "default") swaps
  // in DevTools' download handler for good, and that one has no "Show in Finder" or "Open": both buttons in the
  // download bubble did nothing (2026-11-05). Without it Playwright also sent downloads to a hidden temp folder under
  // made-up names (2026-10-21).
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { noDefaults: true, timeout: CONNECT_MS });
  ctx = browser.contexts()[0];
  chrome = browser;
  if (TEST) {
    if (process.env.FLOWPLUS_PHONE_PORT) await live.sweepWindows(ctx);
    ctx.on("page", async (p) => {
      owned.add(p);
      track(p);
      try {
        await p.route(BATCH, onBatch);
        await p.route(C.CHANNEL, onChannel);
        await p.route(FILE_ROUTE, onFile);
        await addPanel(p);
      } catch (e) {
        log("test page setup failed", String(e?.message ?? e));
      }
    });
  } else {
    // First, so a New Tab window never waits behind the rest of the setup.
    const link = (url, openerId) => (live.isPhoneTarget(openerId) ? false : openLink(url)); // live.mjs hands its own to the phone
    await closeNewTabs(await browser.newBrowserCDPSession(), { show: showWindow, link, log });
    await addPanel(ctx);
    await ctx.route(BATCH, onBatch);
    await ctx.route(C.CHANNEL, onChannel);
    await ctx.route(FILE_ROUTE, onFile);
    ctx.on("page", track);
    for (const p of ctx.pages()) track(p);
    await live.sweepWindows(ctx);
    if (!flowPages().length && !NO_LAUNCH) openWindow();
    // Windows that loaded before the bridge started do not have the new models yet.
    for (const p of flowPages()) await p.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  }
  // Closing the last window quits the app, like a normal single-window Mac app (Chrome would otherwise keep running
  // with no window, and clicking the Dock icon would open a plain browser tab). The phone's window stays while the
  // phone uses it; when only that one is left and the phone is gone, it closes too.
  if (!TEST) {
    const cdp = await browser.newBrowserCDPSession();
    const watch = (p) => p.on("close", () => setTimeout(() => {
      if (!ctx) return;
      const left = ctx.pages();
      if (!left.length) cdp.send("Browser.close").catch(() => {});
      else if (left.every((x) => live.isPhonePage(x)) && !live.connected()) live.closePage();
      else settle();
    }, 1500));
    ctx.on("page", watch);
    ctx.pages().forEach(watch);
  }
  attached = true;
  settle(); // a helper that starts again finds the windows as they are
  onReady();
  log(`bridge ready (Chrome ${CDP_PORT}, API ${HTTP_PORT})`);
  // Quit Chrome (Cmd+Q) and this returns. The event alone was not reliable, so also look at its port every 5 seconds.
  // Only at the port: connecting again reloads his open windows and closes the phone's page, and on 2026-12-22 slow
  // answers alone (up to 7 seconds on a busy Mac) did that to an open app twice in 10 minutes.
  await new Promise((resolve) => {
    let misses = 0;
    const timer = setInterval(async () => {
      misses = browser.isConnected() && !(await portFree(CDP_PORT)) ? 0 : misses + 1;
      if (misses >= 2) gone();
    }, LOOK_MS);
    const gone = () => {
      clearInterval(timer);
      resolve();
    };
    browser.on("disconnected", gone);
  });
  letGo();
}
function letGo() {
  attached = false;
  ctx = null;
  chrome = null;
  windows.stop();
}

async function main() {
  if (SERVICE) await startWhenFree();
  else {
    // Started by the app (which opens the window itself) while the launchd job exists: the job is the one that should
    // serve, so restarting it loads new code. After a Mac restart both start at once, so it gets a head start.
    if (NO_LAUNCH && !TEST && existsSync(JOB_PLIST))
      for (const end = Date.now() + YIELD_MS; Date.now() < end; await sleep(Math.min(YIELD_MS, 1000)))
        if (!(await portFree())) return log(`port ${HTTP_PORT} is served by the background helper, this second one stops`);
    if (await bridgeRunning()) {
      // Already running: just open a window.
      await fetch(`http://127.0.0.1:${HTTP_PORT}/open`, { method: "POST", signal: AbortSignal.timeout(10_000) });
      return;
    }
    await startHttp();
  }
  const phone = !TEST || process.env.FLOWPLUS_PHONE_PORT ? await startPhone() : null;
  loadJobs();
  loadPictures();
  const listReady = updateCatalog();
  setInterval(updateCatalog, 3600_000).unref();
  let resumed = false;
  const resume = () => {
    if (resumed) return;
    resumed = true;
    for (const j of jobs.values()) {
      if (!["running", "uploading", "queued"].includes(j.status)) continue;
      if (j.ordering && !j.task) {
        // The order may have reached the maker, and its answer went to the helper that stopped.
        delete j.ordering;
        j.status = "failed";
        j.error = "Flow Plus restarted while this clip was being ordered. It may already be paid, so check before ordering it again.";
        saveJobs();
        log("job failed", j.mediaId, j.error);
      } else if (j.type !== "image") runJob(j);
      else if (j.status !== "running") runPicture(j); // not asked for yet, or already on the Mac
      else {
        // Asking again could pay twice: the model answers once, and that answer went to the helper that stopped.
        j.status = "failed";
        j.error = "Flow Plus restarted before this picture came back.";
        saveJobs();
      }
    }
  };
  if (SERVICE) resume(); // clips keep going with no window open; they wait for one only to go into Flow
  setTimeout(syncAgentClips, 15000);
  setInterval(syncAgentClips, 60000).unref();
  log(`helper up (API ${HTTP_PORT}${phone ? `, phone page ${PHONE_PORT}` : ""}${SERVICE ? ", stays up when Flow Plus closes" : ""})`);
  for (;;) {
    if (SERVICE) while (!(await cdpUp())) await sleep(2000);
    else if (!TEST) await ensureChrome();
    await listReady;
    try {
      await attach(resume);
    } catch (e) {
      if (!SERVICE) throw e;
      // A very busy Mac, or Flow Plus quit while the helper connected (six crashes in November 2026). The clips being made
      // and the phone page go on. The half-made connection is closed first, or two would answer the same calls.
      log("could not connect to Flow Plus, trying again", String(e?.message ?? e).slice(0, 200));
      await chrome?.close().catch(() => {});
      letGo();
      await sleep(LOOK_MS);
      continue;
    }
    if (!SERVICE) {
      log("Chrome closed, bridge stopping");
      process.exit(0);
    }
    log("Flow Plus closed, helper waiting for it to open again");
  }
}

main().catch((e) => {
  log("bridge crashed", String(e?.stack ?? e));
  console.error(e);
  process.exit(1);
});
