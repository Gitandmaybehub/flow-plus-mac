// Flow's chat layout (src/chatproto.mjs) and calls Flow sends in one request (src/flowproto.mjs), checked on messages
// shaped like the ones Flow sends. No internet, no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../src/chatproto.mjs";
import { cardKeys } from "../src/clipblock.mjs";
import * as P from "../src/flowproto.mjs";

const CHAT = "aaaaaaaa-0000-4000-8000-000000000001";
const PROJECT = "bbbbbbbb-0000-4000-8000-000000000001";
const TURN = "cccccccc-0000-4000-8000-000000000001";
const id = (n) => `dddddddd-0000-4000-8000-${String(n).padStart(12, "0")}`;
const post = (...messages) => new URLSearchParams([["count", messages.length], ["ofs", 0], ...messages.map((m, i) => [`req${i}___data__`, JSON.stringify(m)])].map(([k, v]) => [k, String(v)])).toString();
const typed = (text) => [[[[text]]]];
const message = (words, command = null, number = 1) => [[CHAT, typed(words), null, null, command, 1], null, null, null, null, [`projects/${PROJECT}`, null, ["captcha", 1], null, null, number]];
const slot = (n, args) => Object.assign(Array(n + 1).fill(null), { [n]: args });
// The answer to a message or a pick-up, back into its events: [{ id, kind, value }]
const events = (answer) => {
  const out = [];
  let rest = answer;
  while (rest) {
    const [, length] = rest.match(/^(\d+)\n/);
    const from = length.length + 1;
    const line = rest.slice(from, from + Number(length));
    assert.equal(line.length, Number(length), "a chunk is shorter than it says, so Flow would wait for the rest");
    for (const [, body] of JSON.parse(line)) if (Array.isArray(body?.[0])) for (const e of body[0][2] ?? []) out.push({ id: e[0], turn: body[0][0], over: body[0][1] === 1, kind: e.findIndex((v, i) => i > 1 && v), value: e.find((v, i) => i > 1 && v) });
    rest = rest.slice(from + Number(length));
  }
  return out;
};
const job = (n, more = {}) => ({ mediaId: id(n), workflowId: id(n + 100), type: "video", aspect: 2, prompt: `clip ${n}`, key: "wan_3_0_t2v", status: "working", inputIds: [], ...more });

test("only Flow's own chat address counts as the chat", () => {
  const url = "https://aisandbox-pa-webchannel.clients6.google.com/v1/flowCreationAgent/streamCreationAgentChat/channel";
  for (const u of [url, `${url}?VER=8&RID=1`]) assert.ok(C.CHANNEL.test(u), u);
  for (const u of [`${url}s`, url.replace("google.com", "google.com.example.com"), "https://flow.google.com/"]) assert.ok(!C.CHANNEL.test(u), u);
});

test("each command goes to the kind of request it is, with the arguments the old layout used", () => {
  for (const [n, rpc] of [[2, "YhhmEf"], [3, "eb1hJf"], [4, "nprQif"], [5, "MZZa6b"], [7, "jIps6"]]) {
    const read = C.readCommand(message("/video a red car", slot(n, ["args", n]), 3));
    assert.deepEqual(read, { chatId: CHAT, projectId: PROJECT, typed: typed("/video a red car"), number: 3, rpc, inner: ["args", n] });
  }
  // Pictures come in another order: [items, null, context, batch] here, [null, items, context, batch] in the old call.
  const picture = C.readCommand(message("/image a wheel", slot(1, [["items"], null, "context", "batch"])));
  assert.equal(picture.rpc, "ogiZ0b");
  assert.deepEqual(picture.inner, [null, ["items"], "context", "batch"]);
});

test("the wait for the message counts only time the helper got to run", async () => {
  // The message is in the box when the Mac stops the helper for longer than the whole wait.
  const first = async (wait) => {
    let arrive;
    const message = new Promise((r) => (arrive = r));
    const said = Promise.race([message, wait(300).then(() => "nothing")]);
    setTimeout(() => setTimeout(() => arrive("the message"), 20), 0);
    for (const until = Date.now() + 700; Date.now() < until; ); // nothing else runs meanwhile
    return said;
  };
  assert.equal(await first((ms) => new Promise((r) => setTimeout(r, ms))), "nothing", "a plain wait is used up by the pause");
  assert.equal(await first(C.ranFor), "the message");
  // And it does end by itself when no message comes, after about the time asked for.
  const from = Date.now();
  await C.ranFor(200);
  assert.ok(Date.now() - from >= 190, `ended after ${Date.now() - from} ms`);
});

test("plain chat, an approval and a pick-up are no command", () => {
  for (const m of [message("what is a good foam shot?"), [[CHAT, [null, null, ["credit_perm_batch_1"]], null, null, null, 1]], [null, null, null, null, null, [`projects/${PROJECT}`], [CHAT, TURN]], [], null])
    assert.equal(C.readCommand(m), null);
  assert.deepEqual(C.readPickUp([null, null, null, null, null, [`projects/${PROJECT}`, null, null, null, null, 1], [CHAT, TURN]]), { chatId: CHAT, turnId: TURN });
  assert.equal(C.readPickUp(message("hello")), null);
});

test("messages are read out of a post, a broken one is skipped, and ids are swapped inside", () => {
  assert.deepEqual(C.readMessages(post(message("one"), message("two"))).map((m) => m[0][1]), [typed("one"), typed("two")]);
  assert.deepEqual(C.readMessages("count=1&req0___data__={broken"), []);
  assert.deepEqual(C.readMessages(""), []);
  const body = post(message("change this", slot(7, [id(1)])));
  const swapped = C.swapPost(body, new Map([[id(1), id(2)]]));
  assert.equal(C.readCommand(C.readMessages(swapped)[0]).inner[0], id(2));
  assert.equal(new URLSearchParams(swapped).get("count"), "1");
  assert.equal(C.swapPost(body, new Map([[id(9), id(2)]])), body, "a post with nothing to swap was rewritten");
});

test("the answer to a command shows each clip as asked for, then on its way, and ends the turn", () => {
  const all = events(C.commandAnswer(TURN, [job(1), job(2, { type: "image", inputIds: [id(7)] })], "Café clip 🚗"));
  assert.deepEqual(all.map((e) => e.kind), [13, 19, 19, 19, 19]);
  assert.deepEqual(all[0].value, ["Café clip 🚗"]);
  assert.deepEqual(all.slice(1).map((e) => [e.value[0], e.value[1], e.value[2]]), [[id(1), 1, 2], [id(2), 1, 1], [id(1), 6, 2], [id(2), 6, 1]]);
  assert.equal(all[2].value[9], id(7), "what a picture was made from is missing");
  assert.deepEqual(all.map((e) => e.over), [false, false, false, true, true]);
  assert.ok(all.every((e) => e.turn === TURN));
  const changed = events(C.commandAnswer(TURN, [job(3, { mode: "v2v", inputIds: [id(8)] })]));
  assert.deepEqual(changed.map((e) => e.value[9]), [null, null], "with the clip it was made from, the tile of a changed clip says that clip was deleted");
});

test("picking an answer back up only sends the 'on its way' half, under the ids the chat already gave", () => {
  const jobs = [job(1, { inputIds: [id(7)] }), job(2)];
  const inner = C.mergeChat([[CHAT], [[typed("hi"), null, null, null, 2, TURN, null, 1]]], { id: CHAT, turns: [], cards: {} }, () => [], jobs);
  const shown = inner[1][0][2];
  const picked = events(C.pickUpAnswer(TURN, jobs));
  assert.deepEqual(shown.map((e) => e[19][1]), [1, 1]);
  assert.deepEqual(picked.map((e) => [e.value[0], e.value[1], e.value[9]]), [[id(1), 6, null], [id(2), 6, null]], "Flow looks for a clip inside the one it was made from when that is named");
  assert.equal(new Set([...shown.map((e) => e[0]), ...picked.map((e) => e.id)]).size, 4, "Flow skips an event whose id it has seen");
});

// A turn of Google's own, the way it is saved: what was typed, the agent's words, one event with its time.
const google = (n, words, seconds) => [typed(`question ${n}`), [["literalString", [null, null, words]]], [[`event-${n}`, [String(seconds), 5]]], null, 2, id(n + 500), null, n];

test("after a reload Flow Plus turns sit between Google's, in the order they happened, numbered through", () => {
  const chat = { id: CHAT, title: "t", createdAt: 0, updatedAt: 0, cards: {}, turns: [{ id: TURN, at: 1_800_000_050_000, typed: typed("/video a red car"), jobs: [id(1)] }] };
  const inner = [["head"], [google(1, "first", 1_800_000_000), google(2, "second", 1_800_000_100)]];
  const [head, turns] = C.mergeChat(inner, chat, (t) => t.jobs.map(() => job(1)));
  assert.deepEqual(head, ["head"]);
  assert.deepEqual(turns.map((t) => t[0]), [typed("question 1"), typed("/video a red car"), typed("question 2")]);
  assert.deepEqual(turns.map((t) => t[7]), [1, 2, 3]);
  assert.deepEqual(turns[1][2].map((e) => e[19][1]), [1, 6]);
  assert.equal(turns[1][4], 2, "a turn that is over");
});

test("a chat Google never saw is drawn from what Flow Plus kept, and a failed clip shows as failed", () => {
  const chat = { id: CHAT, title: "Red car", createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000, cards: {}, turns: [{ id: TURN, at: 1_800_000_000_000, typed: typed("/video"), jobs: [id(1)] }] };
  const [head, turns] = C.mergeChat(null, chat, () => [job(1, { status: "failed" })]);
  assert.equal(head[0], CHAT);
  assert.equal(head[1][0], "Red car");
  assert.deepEqual(turns[0][2].map((e) => [e[19][1], e[19][7]]), [[1, null], [4, 13]]);
  const again = C.mergeChat(null, chat, () => [job(1)])[1][0][2];
  assert.deepEqual(again.map((e) => e[0]), turns[0][2].map((e) => e[0]), "the same clip got new event ids, so Flow would show it twice");
});

test("a clip made from a card sits under the answer that wrote the block", () => {
  const block = "[Flow Plus clip]\nprompt: a red car\n[end]";
  const chat = { id: CHAT, title: null, createdAt: 0, updatedAt: 0, turns: [], cards: {} };
  const inner = () => [["head"], [google(1, "no block here", 1_800_000_000), google(2, `Here it is.\n${block}`, 1_800_000_100)]];
  assert.equal(C.mergeChat(inner(), chat, () => [job(1)])[1][1][2].length, 1, "a card that was not made has nothing under it");
  chat.cards[cardKeys([block])[0]] = { at: 1_800_000_200_000, jobs: [id(1)] };
  const turns = C.mergeChat(inner(), chat, (card) => card.jobs.map(() => job(1)))[1];
  assert.equal(turns[0][2].length, 1);
  assert.deepEqual(turns[1][2].slice(1).map((e) => e[19][0]), [id(1), id(1)]);
});

test("a clip the page has not heard of is handed over as just asked for, once, in a turn that is still going", () => {
  const chat = { id: CHAT, title: null, createdAt: 0, updatedAt: 0, cards: {}, turns: [{ id: TURN, at: 1_800_000_200_000, typed: typed("/video"), jobs: [id(1), id(2)] }] };
  const jobs = [job(1), job(2, { inputIds: [id(7)] })];
  const turns = C.mergeChat([["head"], [google(1, "x", 1_800_000_000)]], chat, () => jobs, [jobs[1]])[1];
  const last = turns.at(-1);
  assert.equal(last[4], 1, "the turn has to be still going, or Flow calls the clip deleted");
  assert.deepEqual(last[2].map((e) => [e[19][0], e[19][1], e[19][9]]), [[id(1), 1, null], [id(1), 6, null], [id(2), 1, null]]);
});

test("the list of chats holds the ones only Flow Plus knows, newest first", () => {
  const head = (n, seconds) => [id(n), [`chat ${n}`, [seconds, 0], [seconds, 0], null, 1]];
  const mine = (n, seconds) => ({ id: id(n), title: `mine ${n}`, createdAt: seconds * 1000, updatedAt: seconds * 1000 });
  const [list, more] = C.mergeChats([[head(1, 300), head(2, 100)], "next page"], [mine(3, 200), mine(2, 400)]);
  assert.deepEqual(list.map((c) => c[0]), [id(2), id(1), id(3)], "a chat Google knows moves up when Flow Plus made something in it");
  assert.equal(list[2][1][0], "mine 3");
  assert.equal(more, "next page");
  assert.deepEqual(C.mergeChats(null, [mine(3, 200)]).map((l) => l.length), [1]);
});

test("Flow's three questions about tiles are read, and asked again about other tiles only", () => {
  for (const [rpc, inner, by] of [["iFxMud", [[id(1), id(2)], "x"], "mediaId"], ["bOKtO", ["p", [id(1), id(2)], "x"], "workflowId"], ["vrrFtb", ["p", null, [id(1), id(2)]], "workflowId"]]) {
    const ask = C.readAsk(rpc, inner);
    assert.deepEqual([ask.by, ask.ids], [by, [id(1), id(2)]]);
    assert.deepEqual(C.readAsk(rpc, ask.with([id(2)])).ids, [id(2)]);
    assert.equal(JSON.stringify(ask.with([])).includes('"x"'), JSON.stringify(inner).includes('"x"'), "the rest of the question was lost");
  }
  assert.equal(C.readAsk("nzlxg", [[id(1)]]), null);
  assert.equal(C.readAsk("iFxMud", [[1]]), null);
});

test("several calls in one request are answered in one reply, each under its own number", () => {
  const reply = P.joinReplies([
    { rpc: "mrlkwd", id: "1", body: P.buildReply("mrlkwd", ["chats"]) },
    { rpc: "nzlxg", id: "2", body: P.buildReply("nzlxg", ["credits"]) },
    { rpc: "UpteDb", id: "3", body: "" }, // this one failed
  ]);
  assert.deepEqual(P.parseReply(reply), { mrlkwd: ["chats"], nzlxg: ["credits"], UpteDb: null });
  const lines = reply.split("\n").slice(2);
  const items = lines.filter((l) => l.startsWith('[["wrb.fr"')).map((l) => JSON.parse(l)[0]);
  assert.deepEqual(items.map((x) => [x[1], x[6], x[5]]), [["mrlkwd", "1", null], ["nzlxg", "2", null], ["UpteDb", "3", [13]]]);
  for (let i = 0; i + 1 < lines.length; i += 2) assert.equal(Number(lines[i]), lines[i + 1].length + 2, "a wrong length makes Flow drop the reply");
});

test("Flow hears which Flow Plus models can change a clip, and the page hears that of every model", () => {
  const omni = ["Omni 1.2 Flash", [["macaron_cookie_edit", null, null, null, [], null, null, [[[[1, 6, 18, 19, 20]]]]]], true, "macaron_cookie"];
  const veo = ["Veo 3.1 - Lite", [["veo_3_1_lite", null, null, null, [], null, null, [[[[1, 5]]]]]], true, "veo_3_1_lite"];
  const family = (id, name, modes) => ({ id, name, short: name, durations: [4], resolutions: ["720p"], modes, maxRefs: 4, expectedSeconds: 100 });
  const list = P.addFamilies([[null, null, null, null, [omni, veo]]], [family("wan_3_0", "Wan 3.0", ["t2v", "r2v"]), family("seedance_2_5", "Seedance 2.5", ["t2v", "r2v", "v2v"])]);
  assert.deepEqual(P.clipFamilies(list), { macaron_cookie: "Omni 1.2 Flash", seedance_2_5: "Seedance 2.5" });
  const change = list[0][4].find((f) => f[3] === "seedance_2_5")[1].find((m) => m[0].includes("_v2v_"));
  assert.equal(change[21][3], 15, "Flow says 'up to 0s' without it, and takes the model with the longest clip over Omni by itself");
  assert.equal(P.clipFamilies(null) && Object.keys(P.clipFamilies(null)).length, 0);
});

// The two requests Flow sent with the character "Test Mechanic" picked (seen live 2026-12-21).
const CAST = "eeeeeeee-0000-4000-8000-000000000001";
const context = [null, 22, null, null, null, PROJECT];
const words = "The mechanic waves in front of a clean black pickup truck";
const ours = [null, null, null, null, "DDDDDDDD-0000-4000-8000-000000000001", "DDDDDDDD-0000-4000-8000-000000000002"];
const clipAsk = (rpc, key, pictures, cast) => P.readGenerate(rpc, [[[[null, null, [[[words]]]], pictures, key, 2, null, ours, null, null, null, cast]], context, ["DDDDDDDD-0000-4000-8000-000000000003", 2]])[0];

test("a character picked as a reference is read along with the pictures, and known as one", () => {
  const [pic] = P.readImageGenerate([null, [[null, null, [[id(1), 1]], 7, 3, "flux_3_1_image_img", null, context, [[[words]]], null, [[CAST]], null, ...ours.slice(4)]], context, ["B"]]);
  assert.deepEqual([pic.inputs, pic.characters, pic.prompt], [[id(1), CAST], [CAST], words]);
  const alone = P.readImageGenerate([null, [[null, null, null, 7, 3, "flux_3_1_image_img", null, context, [[[words]]], null, null, null, ...ours.slice(4)]], context, ["B"]])[0];
  assert.deepEqual([alone.inputs, alone.characters], [[], []]);
  const clip = clipAsk("MZZa6b", "wan_3_0_r2v_4s_720p", [[null, 4, id(1)]], [[CAST]]);
  assert.deepEqual([clip.kind, clip.mediaIds, clip.characters, clip.prompt], ["references", [id(1), CAST], [CAST], words]);
  assert.deepEqual(clipAsk("MZZa6b", "wan_3_0_r2v_4s_720p", [[null, 4, id(1)]], null).characters, []);
});

test("Retry on a failed clip gets the pictures or the clip it was made from back, and never pays for one without", () => {
  // Flow asks with the old model and words as plain text (seen live 2026-12-21).
  const retry = (mode) => P.readGenerate("YhhmEf", [[[[null, null, [[[`${words} `]]]], `seedance_2_5_${mode}_4s_720p`, 1, null, ours]], context, ["B"]])[0];
  const failed = (mode, more) => ({ ...job(9), key: `seedance_2_5_${mode}_4s_720p`, prompt: words, projectId: PROJECT, status: "failed", seconds: 6, aspect: "9:16", aspectEnum: 1, ...more });
  const jobs = [failed("r2v", { kind: "references", inputIds: [id(1), id(2)] }), failed("i2v", { kind: "start", inputIds: [id(3)] }), failed("v2v", { kind: "edit", inputIds: [id(4)], seconds: -1 })];
  const back = (mode) => { const s = P.withInputs(retry(mode), jobs); return [s.kind, s.mediaIds, s.parsed.seconds, s.aspect, Boolean(s.lost)]; };
  assert.deepEqual(back("r2v"), ["references", [id(1), id(2)], 6, "9:16", false]);
  assert.deepEqual(back("i2v"), ["start", [id(3)], 6, "9:16", false]);
  assert.deepEqual(back("v2v"), ["edit", [id(4)], null, "9:16", false]);
  // Nothing to take them from (another prompt, another project, a job that is gone): nothing may be made.
  for (const list of [[], [{ ...jobs[0], prompt: "a red car" }], [{ ...jobs[0], projectId: CHAT }], [{ ...jobs[0], inputIds: [] }]]) assert.equal(P.withInputs(retry("r2v"), list).lost, true);
  // A plain text clip stays one, unless it is the Retry of a phone clip that brought its pictures as files.
  const text = retry("t2v");
  assert.equal(P.withInputs(text, [failed("t2v", { kind: "text" })]), text);
  assert.equal(P.withInputs(text, [failed("t2v", { kind: "start", inputFiles: ["a.jpg"], inputIds: undefined, status: "done" })]), text);
  const phone = P.withInputs(text, [failed("t2v", { kind: "start", inputFiles: ["a.jpg"], inputIds: undefined })]);
  assert.deepEqual([phone.kind, phone.inputFiles, phone.mediaIds], ["start", ["a.jpg"], []]);
  // Anything that brings its own pictures is left alone.
  const own = clipAsk("MZZa6b", "seedance_2_5_r2v_4s_720p", [[null, 4, id(5)]], null);
  assert.equal(P.withInputs(own, jobs), own);
});
