// Google Flow's wire format (batchexecute), reverse engineered 2026-10-20 from flow.google.com.
// Every Flow call is POST /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=<ID> with f.req=<JSON> in the body.
// The reply is ")]}'" + length-prefixed chunks; the useful chunk is [["wrb.fr", "<ID>", "<JSON string>", ...]].

import { randomUUID } from "node:crypto";

import { catalog } from "./catalog.mjs";

// The video models Flow Plus adds come from the self-updating list in catalog.mjs. Field meanings of one Flow model
// entry (from GetModels / rpc HTrJv):
//  [0] key  [4] Flow credit cost per plan tier  [7] accepted inputs (1 text, 5 start frame, 7 end frame, 6 reference)
//  [9] max reference images  [12] aspect ratios (2 = 16:9, 1 = 9:16)  [14] expected seconds (drives the % bar)
//  [16] clip seconds  [23] resolution (1 = 720p, 2 = 1080p, 4 = 360p)
const FLOW_RES = ["720p", "1080p"]; // the sizes Flow's own buttons can show; the rest are Flow Plus panel buttons
const SLOW = { seedance: 150, wan: 240 }; // seconds the % bar plans for (a guess for new models: 180)
// Reference pictures (Flow's "ingredients" for video). OpenRouter's list does not say which models take them, so this
// is Flow Plus's best guess: Seedance and Wan do (checked), and models priced per reference picture do.
const takesRefs = (f) => /^(seedance|wan)_/.test(f.id) || f.tiers.some((t) => Object.keys(t.skus ?? {}).some((k) => /reference/.test(k)));
const MAX_REFS = { seedance: 30, wan: 10 };
// A model that takes a video to edit. Flow hides every family without a video input once a clip is attached
// (seen live 2026-11-22: only Omni stayed in its picker). Seedance 2.5 is priced for video input on OpenRouter.
const takesVideo = (f) => /^seedance_/.test(f.id) && f.tiers.some((t) => t.videoInput || Object.keys(t.skus ?? {}).some((k) => /video_input/.test(k)));

let cache = { at: null, list: [] };
export function videoFamilies() {
  const c = catalog();
  if (cache.at === c.updated && cache.list.length) return cache.list;
  const list = (c.video ?? []).map((f) => {
    const res = [...new Set(f.tiers.flatMap((t) => t.resolutions))];
    const durations = [...new Set(f.tiers.flatMap((t) => t.durations))].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    const frames = new Set(f.tiers.flatMap((t) => t.frames));
    const line = f.id.split("_")[0];
    const modes = ["t2v", ...(takesRefs(f) ? ["r2v"] : []), ...(frames.has("first_frame") ? ["i2v"] : []), ...(frames.has("last_frame") ? ["fl"] : []), ...(takesVideo(f) ? ["v2v"] : [])];
    const flowRes = FLOW_RES.filter((r) => res.includes(r));
    return {
      id: f.id,
      name: f.name,
      short: f.short,
      durations: durations.length ? durations : [5],
      resolutions: flowRes.length ? flowRes : ["720p"], // a model with only other sizes still needs one Flow button
      modes,
      maxRefs: MAX_REFS[line] ?? 4,
      expectedSeconds: SLOW[line] ?? 180,
    };
  });
  cache = { at: c.updated, list };
  return list;
}

const RES_ENUM = { "720p": 1, "1080p": 2, "360p": 4 };
const RES_NAME = { 1: "720p", 2: "1080p", 4: "360p" };
export const ASPECT = { 2: "16:9", 1: "9:16" };
const VIDEO_INPUT = 20;
const MODES = {
  t2v: { inputs: [[[[1]]]], refs: null },
  r2v: { inputs: [[[[1, 6]], [[1, 6, 18, 19]], [[1, 6, 18]]]], refs: true, limits: [5, 3, 7] },
  i2v: { inputs: [[[[1, 5]]]], refs: null },
  fl: { inputs: [[[[1, 5, 7]]]], refs: null },
  // The same input list Flow gives Omni's own edit model (macaron_cookie_edit): text, reference and video.
  v2v: { inputs: [[[[1, 6, 18, 19, VIDEO_INPUT]]]], refs: true, limits: [3, 3, 5, 15] },
};

// Longest match first, so "wan_3_0" never claims a "wan_3_0_..." family's keys.
export const familyOf = (key) =>
  typeof key === "string" ? videoFamilies().filter((f) => key.startsWith(f.id + "_")).sort((a, b) => b.id.length - a.id.length)[0] : undefined;

// "seedance_2_5_i2v_8s_1080p" -> { family, mode: "i2v", seconds: 8, resolution: "1080p" }
// A video-edit key may come with no length or size, the way Flow's own edit entry is just "macaron_cookie_edit".
export function parseModelKey(key) {
  const family = familyOf(key);
  if (!family) return null;
  const rest = key.slice(family.id.length + 1);
  const m = rest.match(/^(t2v|r2v|i2v|fl|v2v)_(\d+)s_(\d+p)$/);
  if (m) return { family, mode: m[1], seconds: Number(m[2]), resolution: m[3] };
  const e = rest.match(/^edit(?:_entry)?(?:_(\d+p))?$/);
  if (e && family.modes.includes("v2v")) return { family, mode: "v2v", seconds: null, resolution: e[1] ?? null };
  return null;
}

function modelEntry(family, mode, seconds, res) {
  const free = [[1, [[null, 0]]], [2, [[null, 0]]], [3, [[null, 0]]]];
  const refs = mode === "v2v" ? Math.min(family.maxRefs, 5) : family.maxRefs;
  const e = [`${family.id}_${mode}_${seconds}s_${res}`, null, null, null, free, null, null, MODES[mode].inputs, null,
    MODES[mode].refs ? refs : null, true, null, [[2, 1]], null, family.expectedSeconds, null, seconds, true,
    null, null, null, MODES[mode].limits ?? [], null, [[RES_ENUM[res]]]];
  return e;
}

export function familyEntry(family) {
  const models = [];
  for (const mode of family.modes ?? Object.keys(MODES))
    for (const res of family.resolutions) for (const s of family.durations) models.push(modelEntry(family, mode, s, res));
  return [family.name, models, true, family.id, [[family.short]]];
}

// ---- batchexecute framing -------------------------------------------------------------------------------------

const u16 = (s) => {
  let n = 0;
  for (const ch of s) n += ch.codePointAt(0) > 0xffff ? 2 : 1;
  return n;
};

export function rpcIdsOf(url) {
  const m = /[?&]rpcids=([^&]+)/.exec(url);
  return m ? decodeURIComponent(m[1]).split(",") : [];
}

// Request body -> [{ rpc, inner }] plus the raw params, so a changed request can be re-encoded.
export function parseRequest(postData) {
  const params = new URLSearchParams(postData || "");
  const freq = params.get("f.req");
  if (!freq) return { params, calls: [] };
  const outer = JSON.parse(freq);
  const calls = (outer[0] || []).map((c) => ({ rpc: c[0], inner: c[1] ? JSON.parse(c[1]) : null, raw: c }));
  return { params, outer, calls };
}

export function encodeRequest(parsed) {
  for (const c of parsed.calls) c.raw[1] = JSON.stringify(c.inner);
  parsed.params.set("f.req", JSON.stringify(parsed.outer));
  return parsed.params.toString();
}

// Reply body -> { rpc: inner } for every wrb.fr chunk.
export function parseReply(body) {
  const out = {};
  for (const line of (body || "").split("\n")) {
    if (!line.startsWith('[["wrb.fr"')) continue;
    try {
      for (const item of JSON.parse(line)) if (item[0] === "wrb.fr") out[item[1]] = item[2] ? JSON.parse(item[2]) : null;
    } catch {}
  }
  return out;
}

// Rewrites one rpc's inner reply in place, keeping Flow's length prefixes right.
export function rewriteReply(body, rpc, fn) {
  const lines = body.split("\n");
  const out = [];
  for (const l of lines) {
    if (l.startsWith(`[["wrb.fr","${rpc}"`)) {
      const outer = JSON.parse(l);
      outer[0][2] = JSON.stringify(fn(outer[0][2] ? JSON.parse(outer[0][2]) : null));
      const nl = JSON.stringify(outer);
      out[out.length - 1] = String(u16(nl) + 2);
      out.push(nl);
    } else out.push(l);
  }
  return out.join("\n");
}

// One rpc's answer in a reply body, replaced by ours even when Google answered it with an error.
export function setReply(body, rpc, inner) {
  const lines = (body || "").split("\n");
  const i = lines.findIndex((l) => l.startsWith(`[["wrb.fr","${rpc}"`));
  if (i < 1) return buildReply(rpc, inner);
  const outer = JSON.parse(lines[i]);
  outer[0] = ["wrb.fr", rpc, JSON.stringify(inner), null, null, null, outer[0][6] ?? "generic"];
  lines[i] = JSON.stringify(outer);
  lines[i - 1] = String(u16(lines[i]) + 2);
  return lines.join("\n");
}

// A whole reply made by us, in the same framing Flow's servers use.
export function buildReply(rpc, inner) {
  const l1 = JSON.stringify([["wrb.fr", rpc, JSON.stringify(inner), null, null, null, "generic"], ["di", 40], ["af.httprm", 40, "0", 1]]);
  const l2 = JSON.stringify([["e", 4, null, null, u16(l1) + 40]]);
  return `)]}'\n\n${u16(l1) + 2}\n${l1}\n${u16(l2) + 2}\n${l2}\n`;
}

// The answers to several calls in one reply, each under its own number. parts: [{ rpc, id, body }], body as Flow's
// servers answered that call alone. Without an answer the call gets an error of its own and the others still count.
export function joinReplies(parts) {
  const items = parts.map(({ rpc, id, body }) => {
    for (const line of (body || "").split("\n")) {
      if (!line.startsWith('[["wrb.fr"')) continue;
      const item = JSON.parse(line).find((x) => x[0] === "wrb.fr" && x[1] === rpc);
      if (item) return Array.from({ ...item, 6: id, length: 7 }, (v) => v ?? null);
    }
    return ["wrb.fr", rpc, null, null, null, [13], id];
  });
  const lines = items.map((item, i) => JSON.stringify([item, ...(i === items.length - 1 ? [["di", 40], ["af.httprm", 40, "0", 1]] : [])]));
  lines.push(JSON.stringify([["e", lines.length + 3, null, null, lines.reduce((n, l) => n + u16(l) + 2, 40)]]));
  return `)]}'\n\n${lines.map((l) => `${u16(l) + 2}\n${l}\n`).join("")}`;
}

// ---- the model list ---------------------------------------------------------------------------------------------

export function addFamilies(inner, families = videoFamilies()) {
  const fams = inner?.[0]?.[4];
  if (!Array.isArray(fams)) return inner;
  // Omni's id changes with each version ("abra", then "macaron_cookie"), its name does not.
  const omni = fams.findLastIndex((x) => /^omni\b(?!.*upsampler)/i.test(x[0] ?? ""));
  let at = omni + 1; // right after Omni, in Flow Plus's own order (first when Omni is gone)
  for (const f of families) {
    if (fams.some((x) => x[3] === f.id)) continue;
    fams.splice(at++, 0, familyEntry(f));
  }
  return inner;
}

// The models Flow starts a new prompt box or a new project on, one line per plan: inner[0][2] = [[plan, [null, null,
// picture family, video family, ...]], ...]. A family that is not in the list is left out, so Flow never lands on nothing.
export function setDefaults(inner, { video, image } = {}) {
  const has = (list, id) => id && Array.isArray(list) && list.some((x) => x[3] === id);
  for (const plan of inner?.[0]?.[2] ?? []) {
    if (!Array.isArray(plan?.[1])) continue;
    if (has(inner[0][5], image)) plan[1][2] = image;
    if (has(inner[0][4], video)) plan[1][3] = video;
  }
  return inner;
}

// The video models that can change a clip, Google's own too: { family id: its name in Flow's menu }.
export const clipFamilies = (inner) =>
  Object.fromEntries((inner?.[0]?.[4] ?? []).filter((f) => f[1]?.some((m) => m[7]?.flat(3).includes(VIDEO_INPUT))).map((f) => [f[3], f[0]]));

export function addStatuses(inner, ids = videoFamilies().map((f) => f.id)) {
  if (Array.isArray(inner?.[0])) for (const id of ids) if (!inner[0].some((x) => x[0] === id)) inner[0].push([id, 1]);
  return inner;
}

// ---- picture models ---------------------------------------------------------------------------------------------
// Flow's picture families sit in GetModels inner[0][5], next to Nano Banana. One entry (copied from Nano Banana 2 Lite):
//  [0] key  [4] credits  [8] accepted inputs  [9] max pictures in  [13] shapes  [14] expected seconds  [21] limits
// Picture shapes in Flow's requests (field 5 of a BatchGenerateImages item).
export const IMAGE_ASPECT = { 1: "1:1", 2: "9:16", 3: "16:9", 4: "3:4", 5: "4:3" };
const SHAPE = Object.fromEntries(Object.entries(IMAGE_ASPECT).map(([n, a]) => [a, Number(n)]));
export const imageKey = (familyId) => `${familyId}_img`;
export const imageFamilyOf = (key) => {
  if (typeof key !== "string" || !key.endsWith("_img")) return null;
  return (catalog().image ?? []).find((f) => imageKey(f.id) === key) ?? null;
};

function imageFamilyEntry(f) {
  const free = [[1, [[null, 0]]], [2, [[null, 0]]], [3, [[null, 0]]]];
  const pictures = f.tiers.some((t) => t.inputImages);
  const inputs = pictures ? [[[[1]], [[1, 4]], [[1, 3]], [[1, 3, 4]], [[1, 3, 7]], [[1, 3, 7, 4]]]] : [[[[1]]]];
  const model = [imageKey(f.id), null, null, null, free, null, null, null, inputs, pictures ? 10 : null, null, null, null, [[1, 2, 3, 4, 5]], 40,
    null, null, true, null, null, null, [null, 10, 10]];
  return [f.name, [model], true, f.id];
}

export function addImageFamilies(inner, families = catalog().image ?? []) {
  const fams = inner?.[0]?.[5];
  if (!Array.isArray(fams)) return inner;
  for (const f of families) {
    if (fams.some((x) => x[3] === f.id)) continue;
    // After Google's own picture models, before the 2K / 4K upscalers.
    const up = fams.findIndex((x) => typeof x[3] === "string" && x[3].startsWith("upsample"));
    fams.splice(up >= 0 ? up : fams.length, 0, imageFamilyEntry(f));
  }
  return inner;
}

// One BatchGenerateImages (ogiZ0b) call -> picture jobs. Item layout seen live (2026-10-21):
// [null, null, [[inputMediaId, null, null, null, 2]] | null, seed, shape, modelKey, null, context, [[[prompt]]], ..., clientId]
// context = [null, 22, null, null, workflowId (when editing a picture), projectId, ..., [recaptcha, 1]]
// clientId (the item's last value) is where Flow's picture id comes from: Google names a new picture after the client id
// it was sent with, and Flow already knows that name. Uploading the made picture with the same client id gives it the
// exact id Flow waits for, so an edit becomes the tile's cover like Flow's own edits do (found 2026-10-21).
export function readImageGenerate(inner) {
  const items = inner?.[1] ?? [];
  const batchId = inner?.[3]?.[0];
  return items.map((item) => {
    const family = imageFamilyOf(item?.[5]);
    const ctx = item?.[7] ?? inner?.[2] ?? [];
    const idsIn = (list) => (Array.isArray(list) ? list : []).map((x) => (Array.isArray(x) ? x[0] : null)).filter((id) => typeof id === "string");
    const characters = idsIn(item?.[10]); // apart from the pictures, each by its own id (seen live 2026-12-21)
    const inputs = [...idsIn(item?.[2]), ...characters];
    return {
      family,
      key: item?.[5],
      seed: typeof item?.[3] === "number" ? item[3] : null,
      aspect: IMAGE_ASPECT[item?.[4]] ?? "1:1",
      shape: item?.[4] ?? 1,
      ...readPrompt(item?.[8], inputs),
      inputs,
      characters,
      workflowId: typeof ctx[4] === "string" ? ctx[4] : null,
      clientId: /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(item?.at?.(-1) ?? "") ? item.at(-1) : null,
      projectId: ctx[5] ?? inner?.[2]?.[5],
      batchId,
    };
  });
}

// The reply Flow expects once the pictures exist. pics: [{ mediaId, workflowId, url, width, height, prompt, seed, title,
// projectId, batchId, inputs, aspect }]
// Field 8 of a picture is Google's own model number (it was 31, Nano Banana 2 Lite, so Reuse prompt on a new Flow Plus
// picture switched to that model). Empty, Flow keeps the model that is picked (see fixPictures). Field 14 is the shape.
// Input pictures are listed the way Flow's own saved pictures list them ([null, 1, id]): as [null, 2, id] Reuse prompt on
// a new picture left them out (both tested in a hidden Flow page, 2026-11-27).
export function imageReply(pics) {
  const t = ts();
  const media = pics.map((p) => [p.mediaId, null, p.workflowId, null, null, null,
    [[null, p.seed ?? 0, null, null, null, null, 1, p.prompt, null, null, null, p.workflowId, null, p.url, SHAPE[p.aspect] ?? 1,
      [null, null, [[p.prompt, null, [[[p.prompt]]]]], p.inputs?.length ? [p.inputs.map((id) => [null, 1, id]), null, null, 4] : []], null, p.mediaId],
    null, [p.width ?? 1024, p.height ?? 1024], null, null, [null, p.url]]]);
  const workflows = pics.map((p) => [p.workflowId, null, null, [p.title, t, null, null, p.mediaId, p.batchId ?? null, t], p.projectId]);
  return [media, workflows];
}

// ---- generation requests ------------------------------------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// The generate rpcs and what their extra media ids mean.
export const GENERATE_RPCS = {
  YhhmEf: "text",
  eb1hJf: "start",
  nprQif: "start_end",
  MZZa6b: "references",
  jIps6: "edit", // a clip in the prompt (seen live 2026-11-22, key seedance_2_5_v2v_4s_1080p)
};

// One generate call -> plain job specs. Item layout seen live:
// [[null, null, [[[prompt]]]], modelKey, aspect, null, [.., clientIds], null, null, [resolution], ...]
export function readGenerate(rpc, inner) {
  const items = inner?.[0] || [];
  const projectId = inner?.[1]?.[5];
  const batchId = inner?.[2]?.[0];
  return items.map((item) => {
    const key = item.find((v) => typeof v === "string" && familyOf(v));
    const parsed = parseModelKey(key);
    // An edit request (jIps6) carries the input clip's real length in item[0][0][6] (item[0][6] in the chat layout) as
    // [seconds, nanos], while the model key Flow picks is always the first v2v entry (4s). Use the clip's real length so
    // price and tile records match it.
    const dur = rpc === "jIps6" ? (item?.[0]?.[0]?.[6] ?? item?.[0]?.[6]) : null;
    const clipSecs = Array.isArray(dur) && typeof dur[0] === "number" ? Math.max(1, Math.round(dur[0] + (dur[1] ?? 0) / 1e9)) : null;
    if (parsed && clipSecs) parsed.seconds = clipSecs;
    // Media ids (uploaded frames / references) are lower-case uuids; Flow's own client ids are upper-case.
    // An edit keeps its clip in field 1 (inside item[0]), so scan the whole item there.
    const scan = rpc === "jIps6" ? item : item.filter((v, i) => i !== 0);
    let mediaIds = [...JSON.stringify(scan).matchAll(UUID)].map((m) => m[0]).filter((id) => id !== projectId);
    // Start and end may be the same picture (a loop). Anywhere else a picture named twice is still one picture.
    if (rpc !== "nprQif") mediaIds = [...new Set(mediaIds)];
    // An edit keeps its prompt after the clip's record, which can sit outside field 1, so look through the whole item.
    const { prompt, words } = readPrompt(item, mediaIds);
    // Flow keeps the frame size in field 3 (index 2), but references and edits keep it in field 4 (index 3).
    const aspectEnum = [item[rpc === "MZZa6b" ? 3 : 2], item[3]].find((v) => typeof v === "number") ?? 2;
    // Characters come in a list of their own, [["<character id>"], ...] (seen live 2026-12-21).
    const characters = item.filter(Array.isArray).flat().filter((x) => Array.isArray(x) && x.length === 1 && mediaIds.includes(x[0])).map((x) => x[0]);
    return { item, key, parsed, prompt, words, mediaIds, characters, aspect: ASPECT[aspectEnum] ?? "16:9", aspectEnum, projectId, batchId, kind: GENERATE_RPCS[rpc] };
  });
}

// Flow builds Retry on a failed clip from its tile. The tile of a changed clip and of a phone clip (its pictures were
// files) names no pictures, so Flow asks for plain text there (seen live 2026-12-21): what it was made from comes back
// from the job that failed. lost: that job is gone, so nothing may be made.
const sameWords = (a, b) => tidy(String(a)) === tidy(String(b));
export function withInputs(spec, jobs) {
  if (spec.kind !== "text" || !spec.parsed) return spec;
  const plain = spec.parsed.mode === "t2v";
  const old = [...jobs].findLast((j) => j.key === spec.key && j.projectId === spec.projectId && sameWords(j.prompt, spec.prompt)
    && (plain ? j.inputFiles?.length && j.status === "failed" : j.inputIds?.length || j.inputFiles?.length));
  if (!old) return plain ? spec : { ...spec, lost: true };
  return { ...spec, kind: old.kind, mediaIds: old.inputIds ?? [], inputFiles: old.inputFiles, aspect: old.aspect, aspectEnum: old.aspectEnum,
    parsed: { ...spec.parsed, seconds: old.seconds > 0 ? old.seconds : null } };
}

const UUID_ONE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An id, a link or a model key is never the prompt (an edit request starts with the clip's id, seen live 2026-11-22).
const isText = (v) => typeof v === "string" && !UUID_ONE.test(v) && !/^(https?:|data:)/.test(v) && !familyOf(v) && !imageFamilyOf(v);

// A prompt is a list of pieces: ["some words"], or [null, [["<media id>", "<its name>"]]] for a picture picked with "@"
// (a chip in the prompt box, seen live 2026-12-21). ids: the pictures in the order the model gets them, so a chip reads
// as "Red Porsche (image 1)" and the model knows which one is meant. words: the same without the numbers, for the title.
const isWords = (p) => Array.isArray(p) && isText(p[0]) && p.slice(1).every((x) => x == null);
const isChip = (p) => Array.isArray(p) && p[0] == null && Array.isArray(p[1]) && p[1].length > 0 && p[1].every((c) => UUID_ONE.test(c?.[0] ?? "") && typeof c[1] === "string");
function findPieces(node) {
  if (!Array.isArray(node)) return null;
  if (node.length > 1 && node.every((p) => isWords(p) || isChip(p))) return node;
  if (node.length === 1 && isChip(node[0])) return node;
  for (const n of node) {
    const got = findPieces(n);
    if (got) return got;
  }
  return null;
}
const tidy = (t) => t.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
export function readPrompt(node, ids = []) {
  const pieces = findPieces(node);
  if (!pieces) {
    const prompt = findPrompt(node) ?? "";
    return { prompt, words: prompt };
  }
  const read = (name) => tidy(pieces.map((p) => (isWords(p) ? p[0] : ` ${p[1].map(name).join(", ")} `)).join(""));
  return { prompt: read(([id, label]) => (ids.includes(id) ? `${label} (image ${ids.indexOf(id) + 1})` : label)), words: read((c) => c[1]) };
}
function findPrompt(node) {
  if (typeof node === "string") return isText(node) ? node : null;
  if (!Array.isArray(node)) return null;
  for (const n of node) {
    const p = findPrompt(n);
    if (p) return p;
  }
  return null;
}

export const newId = () => randomUUID();
const ts = (ms = Date.now()) => [Math.floor(ms / 1000), (ms % 1000) * 1e6];

// "a calm lake at sunrise with..." -> "A calm lake at sunrise with", for a chat's name.
export function titleWords(prompt) {
  const words = String(prompt ?? "").replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6).join(" ").slice(0, 60);
  return words ? words[0].toUpperCase() + words.slice(1) : "New clip";
}

export function shortTitle(prompt, family) {
  const words = prompt.replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  return `${family.short} · ${words || "clip"}`.slice(0, 60);
}

// How a clip was asked for, the way Flow keeps it: [[model key, type, flags, null, 1], [its pictures]]. Reuse prompt and
// Retry read it from the tile.
const REQUEST = { text: [1, null], start: [2, [2]], start_end: [2, [2]], references: [3, [5]] };
function asked({ key, kind, inputIds }, ...more) {
  const ids = inputIds ?? [];
  const [type, flags] = (ids.length && REQUEST[kind]) || REQUEST.text;
  const inputs = kind === "references" ? ids.map((id) => [null, 4, id])
    : kind === "start" || kind === "start_end" ? ids.slice(0, 2).map((id, i) => [null, i + 1, id, [null, null, 1, 1]]) : [];
  return [[key, type, flags, null, 1, ...more], ...(inputs.length ? [inputs] : [])];
}

// A media record in the shape Flow's status poll and generate replies use. status: 6 created, 2 running, 3 done, 4 failed.
export function mediaRecord(job, status) {
  const t = ts(job.createdAt);
  return [job.mediaId, job.projectId, job.workflowId, null, null,
    [t, job.prompt, null, null, null, null,
      [null, asked(job, job.seconds), [[null, null, [[[job.prompt]]]]], null, 1],
      null, [status], 1],
    null,
    [[null, job.seed ?? 0, null, null, null, null, null, job.prompt, null, null, null, null, job.key, "", null, false, job.aspectEnum ?? 2],
      [null, null, [job.resolutionEnum]], [job.mediaId]]];
}

export function generateReply(jobs, credits) {
  const workflows = jobs.map((j) => {
    const t = ts(j.createdAt);
    return [j.workflowId, null, null, [j.title, t, null, null, j.mediaId, j.batchId ?? null, t], j.projectId];
  });
  return [null, credits ?? null, workflows, jobs.map((j) => mediaRecord(j, 6))];
}

export const resolutionEnum = (name) => RES_ENUM[name] ?? 1;
export const resolutionName = (e) => RES_NAME[e] ?? "720p";

// ---- id translation (our placeholder ids <-> the real uploaded clip's ids) ---------------------------------------
// Only whole JSON string values are swapped (quoted, or quoted inside an escaped JSON string), never ids inside
// signed media URLs, so the CDN links keep working.
export function swapIds(text, map) {
  if (!text || !map.size) return text;
  return text.replace(/(\\*")([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\\*")/g, (all, a, id, b) =>
    map.has(id) ? a + map.get(id) + b : all,
  );
}

// ---- Flow Plus clips in Flow ----------------------------------------------------------------------------------------
// Flow Plus clips reach Flow as uploads. Two things in their records are changed on the way to the page:
// 1. The size. Flow judges a clip's quality by pixel size (shorter side up to 800 = 720p, up to 1200 = 1080p, more =
//    4K), and the makers send small clips stretched to a big frame (a 480p Wan clip arrived as 1280x2276), so Flow took
//    it for 4K and its Download menu labelled the same file "4K". So each record shows the size the clip was made at.
// 2. The prompt. Flow shows a clip's prompt and its "Reuse prompt" button only for clips it made itself, so each Flow
//    Plus clip is shown the way Flow's own clips look (seen live 2026-10-21): [5][1] prompt, [5][6] the request
//    [null, [[modelKey, type, flags, null, 1], inputs], [[null, null, [[[prompt]]]]], null, 1] (type 1 text, 2 frames,
//    3 references; inputs [null, 1 first frame | 2 last frame | 4 reference, mediaId]), [7][0] [null, seed, ...,
//    [7] prompt, [8] video link (tiles and Download read it; the upload part kept it in [7][4][2]), ..., [12] modelKey, ...],
//    and no upload part [7][4]. Reuse prompt then fills in the prompt,
//    model, length and input pictures like it does for Flow's own clips. The shape field [7][0][16] stays empty, so Flow
//    reads the shape from the pixel size (Flow Plus also makes 1:1, 4:3, 3:4 and 21:9).
//    Seen as made clips, Flow also offers its "Upscaled" downloads, which Google refuses for them (tested 2026-10-21:
//    rpc p0UkFb answered error 3). Flow ties those rows to the same check as Reuse prompt, so ui.js hides them: links
//    gets each clip's picture link token (the part after /asb/, the same in the tile's picture), for ui.js.
// clips: Map of Flow media id -> { resolution: "480p" | "720p" | "1080p", prompt, key, kind, inputIds, seed }.
//    width / height: the size of the clip's full-quality file on the Mac (bridge.mjs keepOriginal), when it is there.
//    Google's copy is always 1280 pixels wide, so a wide 1080p clip came back 1280 x 720 and Flow called it 720p.
// links: optional Set that collects those tokens.
const SHORT_SIDE = { "480p": 480, "720p": 720, "1080p": 1080 };
function showAsMade(rec, clip) {
  const video = rec[7];
  if (!clip.prompt || !clip.key || !Array.isArray(rec[5]) || !video[4]) return 0;
  rec[5][1] = clip.prompt;
  rec[5][6] = [null, asked(clip), [[null, null, [[[clip.prompt]]]]], null, 1];
  rec[7] = [[null, clip.seed ?? 0, null, null, null, null, null, clip.prompt, video[4][2] ?? rec[5][10] ?? null, null, null, null, clip.key, "", null, false],
    video[1], [rec[0]], video[3] ?? null, null, video[5]];
  return 1;
}
export function fixClips(body, clips, links) {
  if (!body || !clips?.size) return body;
  const fix = (node) => {
    if (!Array.isArray(node)) return 0;
    const clip = typeof node[0] === "string" ? clips.get(node[0]) : null;
    const dims = clip && Array.isArray(node[7]) ? node[7][1] : null;
    if (Array.isArray(dims) && dims[0] > 0 && dims[1] > 0) {
      const n = showAsMade(node, clip);
      const token = String(node[7][0]?.[8] ?? "").split("/asb/")[1];
      if (token && links) links.add(token);
      const [w, h] = dims;
      if (clip.width > 0 && clip.height > 0) {
        if (w === clip.width && h === clip.height) return n;
        dims[0] = clip.width;
        dims[1] = clip.height;
        return n + 1;
      }
      const short = SHORT_SIDE[clip.resolution];
      if (!short || Math.min(w, h) <= short) return n;
      dims[0] = Math.round((w * short) / Math.min(w, h));
      dims[1] = Math.round((h * short) / Math.min(w, h));
      return n + 1;
    }
    return node.reduce((n, x) => n + fix(x), 0);
  };
  return fixRecords(body, [...clips.keys()], fix);
}
// Runs fix(inner) on every reply in the body that names one of the ids; fix returns how many things it changed.
function fixRecords(body, ids, fix) {
  const lines = body.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].startsWith('[["wrb.fr"') || !ids.some((id) => lines[i].includes(id))) continue;
    const outer = JSON.parse(lines[i]);
    let hit = 0;
    for (const item of outer) {
      if (item[0] !== "wrb.fr" || !item[2]) continue;
      const inner = JSON.parse(item[2]);
      const n = fix(inner);
      if (n) item[2] = JSON.stringify(inner);
      hit += n;
    }
    if (!hit) continue;
    lines[i] = JSON.stringify(outer);
    lines[i - 1] = String(u16(lines[i]) + 2);
  }
  return lines.join("\n");
}

// ---- Flow Plus pictures in Flow -------------------------------------------------------------------------------------
// Flow Plus pictures reach Flow as uploads too, and Flow shows "Reuse prompt" only on pictures it made itself. So each
// one is shown the way Flow's own pictures look (seen live 2026-11-27, Nano Banana 2.1): [5][6] the request
// [null, null, [[prompt, null, [[[prompt]]]]], [[[null, 1, inputMediaId], ...], null, null, 4], 1], and [6][0]
// [null, seed, ..., [7] prompt, [8] model number, "", null, workflowId, null, [13] picture link, [14] shape, ...,
// [18] file type] in place of the upload part [6][1]. Reuse prompt then brings back the prompt, the shape and the input
// pictures. The model number [6][0][8] is Google's own list (36 = Nano Banana 2.1) and cannot name a Flow Plus model,
// so it stays empty: Flow then keeps the model that is picked, and ui.js picks the picture's own model (tested
// 2026-11-27: a model key, an empty value and an unknown number all kept the picked model).
// pics: Map of Flow media id -> { prompt, seed, aspect, inputs: [mediaId] }.
function showPictureAsMade(rec, pic) {
  const up = rec[6][1];
  if (!pic.prompt || !Array.isArray(up) || !up[3]) return 0;
  const inputs = (pic.inputs ?? []).map((id) => [null, 1, id]);
  rec[5][6] = [null, null, [[pic.prompt, null, [[[pic.prompt]]]]], [inputs, null, null, 4], 1];
  rec[6] = [[null, pic.seed ?? 0, null, null, null, null, null, pic.prompt, null, "", null, rec[2], null, up[3], SHAPE[pic.aspect] ?? null, null, null, null, up[6] ?? "image/jpeg"],
    null, rec[6][2] ?? null, rec[6][3] ?? null, rec[6][4] ?? null, rec[6][5] ?? null];
  return 1;
}
export function fixPictures(body, pics) {
  if (!body || !pics?.size) return body;
  const fix = (node) => {
    if (!Array.isArray(node)) return 0;
    const pic = typeof node[0] === "string" ? pics.get(node[0]) : null;
    if (pic && Array.isArray(node[5]) && Array.isArray(node[6])) return showPictureAsMade(node, pic);
    return node.reduce((n, x) => n + fix(x), 0);
  };
  return fixRecords(body, [...pics.keys()], fix);
}

// Old name, kept so older code keeps working: the video models as they stand when the helper starts.
export const FAMILIES = videoFamilies().map((f) => ({ ...f, provider: { seedance: "byteplus", wan: "alibaba" }[f.id.split("_")[0]] ?? "openrouter" }));

// Asks Flow (ask gives its state number, 3 is ready, 4 is failed) until an uploaded clip is playable. true when it is,
// false after 120 questions without a yes, also when no window is open to ask. Only Flow's own 4 is an error.
export async function uploadReady(ask, pause) {
  for (let i = 0; i <= 120; i++) {
    const code = await ask().catch(() => null);
    if (code === 3) return true;
    if (code === 4) throw new Error("Flow could not process the finished clip.");
    if (i < 120) await new Promise((r) => setTimeout(r, pause));
  }
  return false;
}
