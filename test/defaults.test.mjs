// The default models stay picked in every project (src/defaults.mjs), and the chats Flow Plus keeps (src/chats.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { openChats } from "../src/chats.mjs";
import { addMemory, openDefaults, readPicks, saveCall, savesMemory, withPicks } from "../src/defaults.mjs";

const T = mkdtempSync(join(tmpdir(), "flow-plus-defaults-test-"));
const file = join(T, "defaults.json");
const chatsFile = join(T, "chats.json");
beforeEach(() => [file, chatsFile].forEach((f) => rmSync(f, { force: true })));
after(() => rmSync(T, { recursive: true, force: true }));

const GOOGLE = { image: [null, 3, 1, "paper_volcano"], video: ["macaron_cookie", 1, 2] };
const settings = ({ image = GOOGLE.image, video = GOOGLE.video, memory = null } = {}) => [null, memory, [image, video], 2, 1];
const save = (picks) => saveCall("p", picks);
const ours = (kind, model) => ["wan_3_0", "seedance_2_5", "flux_3_image"].includes(model);

test("a picked default is carried into the next project, with that project's own shape and count", () => {
  const d = openDefaults(file);
  d.learn(save({ video: ["wan_3_0", 2, 1] }), ours);
  assert.deepEqual(d.missing(settings()), { video: ["wan_3_0", 1, 2] });
  assert.equal(d.missing(settings({ video: ["wan_3_0", 1, 4] })), null, "a project that already has it is left alone");
  assert.deepEqual(d.missing([null, null, [GOOGLE.image, null]]), { video: ["wan_3_0", 2, 1] }, "a project with no default gets the whole pick");
});

test("the pick is still there after the app was closed and opened again", () => {
  openDefaults(file).learn(save({ video: ["wan_3_0", 2, 1], image: [null, 1, 1, "flux_3_image"] }), ours);
  const again = openDefaults(file);
  assert.deepEqual(again.models(), { image: "flux_3_image", video: "wan_3_0" });
  assert.deepEqual(again.missing(settings()), { image: [null, 3, 1, "flux_3_image"], video: ["wan_3_0", 1, 2] });
});

test("a model that is gone from Flow's list is not carried over", () => {
  const d = openDefaults(file);
  d.learn(save({ video: ["wan_3_0", 2, 1] }), ours);
  assert.equal(d.missing(settings(), (kind, model) => model !== "wan_3_0"), null);
});

test("saving something else in Settings changes no pick", () => {
  const d = openDefaults(file);
  d.learn(save({ video: ["wan_3_0", 2, 1] }), ours);
  assert.deepEqual(d.learn(["projects/p", settings(), [["require_confirmation"]]], ours), { all: {}, fresh: {} });
  // Only the picture default is saved here, though Flow sends the video one along.
  assert.deepEqual(d.learn(["projects/p", settings(), [["default_generation_settings.image_defaults"]]], ours).fresh, { image: "paper_volcano" });
  assert.deepEqual(d.models(), { image: "paper_volcano", video: "wan_3_0" });
});

test("going to a Google model remembers which Flow Plus model was picked before it", () => {
  const d = openDefaults(file);
  d.learn(save({ video: ["wan_3_0", 2, 1] }), ours);
  assert.equal(d.before("video"), null);
  assert.deepEqual(d.learn(save({ video: ["macaron_cookie", 2, 1] }), ours).fresh, { video: "macaron_cookie" });
  assert.equal(d.before("video"), "wan_3_0");
  d.learn(save({ video: ["veo_3_1", 2, 1] }), ours);
  assert.equal(d.before("video"), "wan_3_0");
});

test("a broken file starts fresh instead of stopping Flow Plus", () => {
  writeFileSync(file, "{ broken");
  const d = openDefaults(file);
  assert.equal(d.missing(settings()), null);
  d.learn(save({ video: ["wan_3_0", 2, 1] }), ours);
  assert.equal(openDefaults(file).models().video, "wan_3_0");
});

test("defaults are read out of a project's settings and put back in without losing the rest", () => {
  assert.deepEqual(readPicks(settings()), { image: { model: "paper_volcano", shape: 3, count: 1 }, video: { model: "macaron_cookie", shape: 1, count: 2 } });
  assert.deepEqual(readPicks(null), { image: null, video: null });
  assert.equal(readPicks(settings({ video: ["wan_3_0", 1, 9] })).video.count, 4);
  const memory = [1, [["n", "his note", "words", 1]]];
  assert.deepEqual(withPicks(settings({ memory }), { video: ["wan_3_0", 1, 2] }), settings({ memory, video: ["wan_3_0", 1, 2] }));
});

test("the save call names exactly what it saves", () => {
  assert.deepEqual(saveCall("p", { video: ["wan_3_0", 1, 1] }), ["projects/p", [null, null, [null, ["wan_3_0", 1, 1]]], [["default_generation_settings.video_defaults"]]]);
  const call = saveCall("p", { image: GOOGLE.image });
  assert.equal(savesMemory(call), false);
  addMemory(call, [1, []]);
  addMemory(call, [1, []]);
  assert.equal(savesMemory(call), true);
  assert.deepEqual(call[2][0], ["default_generation_settings.image_defaults", "project_brief"]);
});

const NOTE = "Write shots for Wan 3.0.";
const his = ["his", "My brand", "Always black and silver.", true];
const noteIn = (memory) => memory[1].find((n) => n[1] === "Flow Plus");

test("the Memory note joins his own notes, changes with the model, and goes when Google's model is picked", () => {
  const d = openDefaults(file);
  const first = d.memory("p", [1, [his]], NOTE);
  assert.equal(first[0], 1);
  assert.deepEqual(first[1][0], ["his", "My brand", "Always black and silver.", 1], "his own note was changed");
  assert.equal(noteIn(first)[2], NOTE);
  d.memorySaved("p", NOTE);
  assert.equal(d.memory("p", first, NOTE), null, "saved again although nothing changed");
  const second = d.memory("p", first, "Write shots for Seedance 2.5.");
  assert.equal(noteIn(second)[2], "Write shots for Seedance 2.5.");
  assert.equal(noteIn(second)[0], noteIn(first)[0], "the same note, with new words");
  assert.deepEqual(d.memory("p", first, "")[1].map((n) => n[1]), ["My brand"]);
  assert.equal(d.memory("other", null, ""), null);
});

test("what he did to the Memory note wins", () => {
  const d = openDefaults(file);
  const memory = d.memory("p", null, NOTE);
  d.memorySaved("p", NOTE);
  assert.equal(d.memory("p", [1, []], NOTE), null, "a note he deleted came back");
  assert.ok(d.memory("p", [1, []], "Write shots for Seedance 2.5."), "a new model may ask again");
  const own = structuredClone(memory);
  noteIn(own)[2] = "My own words.";
  assert.equal(d.memory("p", own, "Write shots for Seedance 2.5."), null, "a note he rewrote was changed");
  assert.equal(d.memory("p", own, ""), null, "a note he rewrote was deleted");
  assert.equal(d.memory("q", [0, [his]], NOTE), null, "Memory he switched off was switched on");
});

test("chats: a turn, a try again and a card are kept, and survive closing the app", () => {
  const chats = openChats(chatsFile);
  chats.addTurn({ chatId: "c", projectId: "p", title: "Red car", turn: { id: "t", at: 5, typed: null, jobs: ["one", "two"] } });
  chats.addTurn({ chatId: "c", projectId: "p", title: "Another title", turn: { id: "u", at: 9, typed: null, jobs: ["three"] } });
  chats.setCard("c", "p", "key#1", { at: 7, jobs: ["four"] });
  chats.setCard("plain", "p", "key#1", { at: 7, jobs: ["five"] });
  chats.swapJob("c", "two", "two again");
  chats.swapJob("c", "four", "four again");
  chats.swapJob("no such chat", "x", "y");
  const again = openChats(chatsFile);
  assert.deepEqual(again.jobsIn("c"), ["one", "two again", "three", "four again"]);
  assert.deepEqual([again.get("c").title, again.get("c").updatedAt], ["Red car", 9]);
  assert.deepEqual(again.withTurns("p").map((c) => c.id), ["c"], "a chat of Google's with only a card is already in Flow's list");
  again.rename("c", "Black car");
  again.rename("c", "");
  assert.equal(openChats(chatsFile).get("c").title, "Black car");
  again.setCard("c", "p", "key#1", null);
  assert.equal(again.card("c", "key#1"), null);
  again.remove("c");
  assert.equal(openChats(chatsFile).get("c"), null);
  assert.deepEqual(openChats(chatsFile).jobsIn("c"), []);
});
