// Flow Agent, Flow's chat layout (reverse engineered 2026-12-21 from flow.google.com). Everything typed in the prompt box
// goes over one Google "WebChannel" address, the /video, /animate and /image commands included, and never over the
// batchexecute calls of the old layout (flowproto.mjs). One channel per message:
//   1. POST ...channel?VER=8&RID=<n>&CVER=22   body count=0                 -> 51\n[[0,["c","<SID>","",8,15,30000]]]\n
//   2. GET  ...channel?RID=rpc&SID=<SID>&TYPE=xmlhttp                       -> the answer, chunk by chunk
//   3. POST ...channel?SID=<SID>&RID=<n+1>     body count=1&ofs=0&req0___data__=<message JSON>   (2 ms after the GET)
//   4. POST ...channel?SID=<SID>&TYPE=terminate, once the turn is finished
// A chunk is <length>\n<JSON>\n and the length counts that last line break. A message:
//   [["<chatId>", <what the user typed>, null, null, <COMMAND or null>, <1 in Standard mode>], ..., ["projects/<id>", ...]]
// COMMAND holds the same arguments the old layout's calls had, in the slot of its kind (COMMANDS below), so flowproto.mjs
// reads both. A message with no COMMAND is plain chat: Google's agent answers it (clipblock.mjs).

import { randomUUID } from "node:crypto";
import { blocksInAnswer, cardKeys } from "./clipblock.mjs";
import { swapIds } from "./flowproto.mjs";

export const CHANNEL = /^https:\/\/aisandbox-pa-webchannel\.clients6\.google\.com\/v1\/flowCreationAgent\/streamCreationAgentChat\/channel(?:[?#]|$)/;

// slot of the COMMAND -> the old call with the same arguments
const COMMANDS = { 1: "ogiZ0b", 2: "YhhmEf", 3: "eb1hJf", 4: "nprQif", 5: "MZZa6b", 7: "jIps6" };

// Step 2 has to wait for step 3 to know whose message it is. This wait only counts time the helper got to run: on a busy
// Mac one long pause used it up while the message was already here, and a clip was made that its chat never showed.
export const ranFor = async (ms, step = 50) => {
  for (let left = ms; left > 0; left -= step) await new Promise((r) => setTimeout(r, Math.min(step, left)));
};

// "count=1&ofs=0&req0___data__=..." -> the messages in it
export function readMessages(post) {
  const params = new URLSearchParams(post ?? "");
  const out = [];
  for (let i = 0; i < Number(params.get("count") || 0); i++) {
    const text = params.get(`req${i}___data__`);
    try {
      if (text) out.push(JSON.parse(text));
    } catch {}
  }
  return out;
}

// The same post with ids swapped inside its messages (a Flow Plus placeholder id -> the real id Google knows).
export function swapPost(post, map) {
  const params = new URLSearchParams(post ?? "");
  let hit = false;
  for (const [k, v] of params) {
    if (!/^req\d+___data__$/.test(k)) continue;
    const swapped = swapIds(v, map);
    if (swapped !== v) hit = true;
    params.set(k, swapped);
  }
  return hit ? [...params].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&") : post;
}

// Which chat and project a message is for, and which message of that chat it is (1 = the first).
export function readTurn(message) {
  const chatId = message?.[0]?.[0];
  if (typeof chatId !== "string") return null;
  const project = message.find((v) => Array.isArray(v) && String(v[0]).startsWith("projects/"));
  const number = project?.at(-1);
  return { chatId, projectId: String(project?.[0] ?? "").slice(9) || null, typed: message[0][1] ?? null, number: typeof number === "number" ? number : null };
}

// A message that is a /video, /animate or /image command -> { chatId, projectId, typed, number, rpc, inner }, else null.
export function readCommand(message) {
  const turn = readTurn(message);
  const command = message?.[0]?.[4];
  if (!turn || !Array.isArray(command)) return null;
  const slot = Object.keys(COMMANDS).find((i) => Array.isArray(command[i]));
  if (!slot) return null;
  const rpc = COMMANDS[slot];
  const args = command[slot];
  return {
    ...turn,
    rpc,
    // Pictures: [null, items, context, batch] in the old call, [items, null, context, batch] in the chat.
    inner: rpc === "ogiZ0b" ? [null, args[0], args[2], args[3]] : args,
  };
}

// Flow picks an answer back up when the chat it loaded says its last turn is still going -> { chatId, turnId }, else null.
export const readPickUp = (message) => (message?.[0] == null && typeof message?.[6]?.[1] === "string" ? { chatId: message[6][0], turnId: message[6][1] } : null);

// ---- answers --------------------------------------------------------------------------------------------------------
const ascii = (s) => s.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
export const chunk = (value) => {
  const line = `${ascii(JSON.stringify(value))}\n`; // plain ASCII, so characters and bytes count the same
  return `${line.length}\n${line}`;
};
export const HEADERS = {
  "access-control-allow-origin": "https://flow.google.com",
  "access-control-allow-credentials": "true",
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "no-cache, no-store, max-age=0, must-revalidate",
};
// The answer to step 3: message taken.
export const TAKEN = chunk([1, 1, 7]).replace(/^\d+\n/, "8\n");

const at = (ms) => [Math.floor(ms / 1000), (ms % 1000) * 1e6];
const filled = (pairs) => {
  const a = [];
  for (const [i, v] of pairs) a[i] = v;
  return Array.from(a, (v) => v ?? null);
};
// A clip or picture in the chat. state 1: asked for, 6: taken, on its way (Flow then follows it with its own checks),
// 4: failed, with the reason in [7] (13: a plain "failed to generate").
const MEDIA_TYPE = { image: 1, video: 2 };
function mediaEvent(job, state) {
  // Flow looks for a changed clip inside the tile of the clip it came from. A Flow Plus one has a tile of its own, so it
  // goes without that clip (with it the tile said "Video has been deleted", 2026-12-21).
  const inputs = job.mode === "v2v" ? [] : (job.inputIds ?? []);
  return filled([[0, job.mediaId], [1, state], [2, MEDIA_TYPE[job.type ?? "video"]], [3, job.aspect], [7, state === 4 ? 13 : null], [8, job.workflowId], [9, inputs[0] ?? null],
    [13, job.prompt], [14, job.key]]);
}
const event = (ms, index, value, text) => {
  const [s, n] = at(ms);
  return filled([[0, randomUUID()], [1, [text ? String(s) : s, n]], [index, value]]);
};

// The whole answer to a command: each clip or picture shows as a tile, and the turn is over.
export function commandAnswer(turnId, jobs, title) {
  const now = Date.now();
  const first = [...(title ? [event(now, 13, [title], true)] : []), ...jobs.map((j) => event(now, 19, mediaEvent(j, 1), true))];
  const last = jobs.map((j) => event(now, 19, mediaEvent(j, 6), true));
  return [[1, ["noop"]], [2, [[turnId, null, first]]], [3, [[turnId, 1, last]]]].map((c) => chunk([c])).join("");
}
const alone = (jobs) => jobs.map((j) => ({ ...j, inputIds: [] }));
// The rest of a turn that mergeChat handed over as still going.
export const pickUpAnswer = (turnId, jobs) => [[1, ["noop"]], [2, [[turnId, 1, tileEvents(turnId, Date.now(), alone(jobs)).filter((_, i) => i % 2)]]]].map((c) => chunk([c])).join("");

// ---- the same turns after a reload ------------------------------------------------------------------------------------
// Google never sees a Flow Plus command, so its chat has a gap there. Flow Plus keeps those turns (chats.json) and puts
// them back when Flow asks for a chat (GN0Bre), the list of chats (mrlkwd), a rename (TunYMc) or a delete (Dcn2Le).
function tileEvents(id, ms, jobs) {
  const events = jobs.flatMap((j) => [event(ms, 19, mediaEvent(j, 1)), event(ms, 19, mediaEvent(j, j.status === "failed" ? 4 : 6))]);
  // Flow skips an event it has seen, by id, so the ids stay the same on every load.
  events.forEach((e, i) => (e[0] = `${id.slice(0, 24)}${String(i).padStart(12, "0")}`));
  return events;
}
export const savedTurn = (turn, jobs, number) => [turn.typed, null, tileEvents(turn.id, turn.at, jobs), null, 2, turn.id, null, number];
export const chatHead = (chat) => [chat.id, [chat.title, at(chat.createdAt), at(chat.updatedAt), null, 1]];

// When a turn of Google's happened: the time of its first event or thought.
function turnTime(turn) {
  const t = JSON.stringify([turn?.[1] ?? null, turn?.[2] ?? null]).match(/\["?(1[6-9]\d{8}|2\d{9})"?,\d{1,9}\]/);
  return t ? Number(t[1]) * 1000 : 0;
}
// Google's chat (or nothing, for a chat it never saw) with the Flow Plus turns in their place, and what was made from a
// clip block (clipblock.mjs) under the answer that wrote it.
// fresh: clips and pictures this page has not heard of, which it would call deleted. The last turn is handed over as still
// going (4: 1 going, 2 over) and starting on them, so Flow makes room for them and picks the answer back up (pickUpAnswer).
// They go without what they were made from: Flow looks for a changed clip inside the tile of the clip it came from, and
// this one has a tile of its own.
export function mergeChat(inner, chat, jobsOf, fresh = []) {
  const turns = (Array.isArray(inner?.[1]) ? inner[1] : []).map((t, i) => ({ t, ms: turnTime(t), i }));
  const blocks = turns.flatMap(({ t }) => blocksInAnswer(t[1]).map((text) => ({ t, text })));
  const keys = cardKeys(blocks.map((b) => b.text));
  const made = new Map();
  blocks.forEach(({ t }, i) => {
    const card = chat.cards[keys[i]];
    if (card) made.set(t, [...(made.get(t) ?? []), card]);
  });
  for (const [t, cards] of made) t[2] = [...(t[2] ?? []), ...tileEvents(String(t[5] ?? chat.id), cards[0].at, cards.flatMap(jobsOf))];
  let last = 0;
  for (const x of turns) last = x.ms = Math.max(x.ms, last); // a turn with no time of its own stays where it was
  const mine = chat.turns.map((turn) => ({ turn, ms: turn.at }));
  const all = [...turns, ...mine].sort((a, b) => a.ms - b.ms || (a.i ?? 1e6) - (b.i ?? 1e6));
  const list = all.map((x, n) => {
    if (x.turn) return savedTurn(x.turn, jobsOf(x.turn), n + 1);
    if (typeof x.t[7] === "number") x.t[7] = n + 1;
    return x.t;
  });
  const end = list.at(-1);
  if (end && fresh.length) {
    const theirs = (e) => fresh.some((j) => j.mediaId === e?.[19]?.[0]);
    for (const t of list) if (Array.isArray(t[2])) t[2] = t[2].filter((e) => !theirs(e));
    end[2] = [...(end[2] ?? []), ...tileEvents(String(end[5]), Date.now(), alone(fresh)).filter((_, i) => i % 2 === 0)];
    end[4] = 1;
  }
  return [inner?.[0] ?? chatHead(chat), list];
}
// The list of chats, newest first, with the chats Google does not know.
export function mergeChats(inner, chats) {
  const list = Array.isArray(inner?.[0]) ? [...inner[0]] : [];
  for (const c of chats) {
    const known = list.find((x) => x?.[0] === c.id);
    if (!known) list.push(chatHead(c));
    else if (Array.isArray(known[1]) && (known[1][2]?.[0] ?? 0) * 1000 < c.updatedAt) known[1][2] = at(c.updatedAt);
  }
  list.sort((a, b) => (b?.[1]?.[2]?.[0] ?? 0) - (a?.[1]?.[2]?.[0] ?? 0));
  return [list, ...(Array.isArray(inner) ? inner.slice(1) : [])];
}

// ---- tiles that are still being made --------------------------------------------------------------------------------
// Flow asks about them by media id (iFxMud, as29s, jwpduf) or by tile id (bOKtO, vrrFtb).
export const tileRecord = (job) => [job.workflowId, null, null, [job.title, at(job.createdAt), null, null, job.mediaId, job.batchId ?? null, at(job.createdAt)], job.projectId];

// A picture that is still being made, the way Flow lists its own. status: 2 working, 4 failed.
export function pictureRecord(job, status) {
  return [job.mediaId, job.projectId, job.workflowId, null, null,
    [at(job.createdAt), null, null, null, null, null,
      [null, null, [[job.prompt, null, [[[job.prompt]]], job.prompt]], [null, null, null, 4, null, null, 1], 1], null, [status], 1],
    [[null, job.seed ?? 0, null, null, null, null, null, job.prompt, null, "", null, "", null, null, job.aspectEnum ?? 3]]];
}

// A finished picture's record (as29s, already shown as made by flowproto.mjs fixPictures) with the "done" mark and the
// link Flow looks for in its status answers.
export function madePicture(rec) {
  const link = rec?.[6]?.[0]?.[13];
  if (!Array.isArray(rec?.[5]) || !link) return null;
  rec[5][8] = [3];
  rec[5][9] = 1;
  rec[5][10] = link;
  return rec;
}

// The media ids and tile ids in one of those questions, and the same question about other ids.
const ASK = {
  iFxMud: { by: "mediaId", get: (q) => q?.[0], set: (q, ids) => [ids, ...q.slice(1)] },
  bOKtO: { by: "workflowId", get: (q) => q?.[1], set: (q, ids) => [q[0], ids, ...q.slice(2)] },
  vrrFtb: { by: "workflowId", get: (q) => q?.[2], set: (q, ids) => [q[0], q[1], ids, ...q.slice(3)] },
};
export function readAsk(rpc, inner) {
  const a = ASK[rpc];
  const ids = a?.get(inner);
  return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? { by: a.by, ids, with: (other) => a.set(inner, other) } : null;
}
