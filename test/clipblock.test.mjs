// The shots Flow's agent writes for Flow Plus in plain chat, and the Memory note that asks for them (src/clipblock.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { blocksInAnswer, blockKey, blockWork, cardKeys, findBlocks, memoryNote, readBlock } from "../src/clipblock.mjs";

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const CLIP = `[Flow Plus clip]
prompt: A black coupe rolls into a dark garage: water beads on the hood.
seconds: 8
shape: 9:16
start picture: ${ONE}
[end]`;

test("a block written in lines is read, a colon in the prompt included", () => {
  assert.deepEqual(readBlock(CLIP), { type: "video", prompt: "A black coupe rolls into a dark garage: water beads on the hood.", shape: "9:16", seconds: 8, start: ONE, end: null, refs: [], clip: null });
});

test("the same block run together on one line, or dressed up, reads the same", () => {
  assert.deepEqual(readBlock(CLIP.replaceAll("\n", " ")), readBlock(CLIP));
  assert.deepEqual(readBlock(CLIP.replace("prompt:", "**Prompt:**").replace("seconds: 8", "- **Seconds**: 8 seconds").replace("shape: 9:16", "* shape: vertical 9:16")), readBlock(CLIP));
  assert.equal(readBlock('[Flow Plus clip]\nprompt: "a red car"\n[end]').prompt, "a red car");
});

test("a picture block keeps its pictures, and its shape can be missing", () => {
  assert.deepEqual(readBlock(`[Flow Plus picture]\nprompt: the same wheel, cleaner\npictures to use: ${ONE}, ${TWO}, ${ONE.toUpperCase()}\n[end]`),
    { type: "image", prompt: "the same wheel, cleaner", shape: null, seconds: null, start: null, end: null, refs: [ONE, TWO], clip: null });
});

test("half a block, an empty one and plain words make nothing", () => {
  for (const text of ["[Flow Plus clip]\nprompt: a red", "[Flow Plus clip]\nprompt:\n[end]", "[Flow Plus clip]\nseconds: 8\n[end]", "a red car", "", null]) assert.equal(readBlock(text), null, String(text));
  assert.equal(readBlock("[Flow Plus clip]\nprompt: x\nseconds: soon\nshape: tall\n[end]").seconds, null);
});

test("every block in an answer is found, wherever the words sit in it", () => {
  const picture = "[Flow Plus picture]\nprompt: a wheel\n[end]";
  assert.deepEqual(findBlocks(`Two shots.\n${CLIP}\nand\n${picture}\nDone.`), [CLIP, picture]);
  const answer = [["x", [["literalString", [null, null, `Here:\n${CLIP}`]]]], [["literalString", [null, null, picture]], ["other", [null, null, picture]]]];
  assert.deepEqual(blocksInAnswer(answer), [CLIP, picture]);
  assert.deepEqual(blocksInAnswer(null), []);
});

test("a card is known by its words, however the page draws them, and twins are told apart", () => {
  const drawn = CLIP.replaceAll("\n", "").replaceAll(" ", "  ");
  assert.equal(blockKey(drawn), blockKey(CLIP));
  assert.equal(blockKey(CLIP.replace("A black coupe", "**A black** <b>coupe</b>&nbsp;")), blockKey(CLIP));
  assert.notEqual(blockKey(CLIP.replace("seconds: 8", "seconds: 6")), blockKey(CLIP));
  const [a, b, c] = cardKeys([CLIP, "[Flow Plus clip] prompt: x [end]", drawn]);
  assert.equal(new Set([a, b, c]).size, 3);
  assert.deepEqual([a, c].map((k) => k.split("#")), [[blockKey(CLIP), "1"], [blockKey(CLIP), "2"]]);
});

test("each clip goes to the request its pictures call for, and what a model cannot do is said", () => {
  const all = { name: "Wan 3.0", modes: ["t2v", "i2v", "fl", "r2v", "v2v"], maxRefs: 2 };
  const block = { start: null, end: null, refs: [], clip: null };
  const work = (more, family = all) => blockWork({ ...block, ...more }, family);
  assert.deepEqual(work({}), { rpc: "YhhmEf", kind: "text", mode: "t2v", mediaIds: [] });
  assert.equal(work({ start: ONE }).rpc, "eb1hJf");
  assert.deepEqual(work({ start: ONE, end: TWO }).mediaIds, [ONE, TWO]);
  assert.deepEqual(work({ refs: ["a", "b", "c"] }), { rpc: "MZZa6b", kind: "references", mode: "r2v", mediaIds: ["a", "b"] });
  assert.deepEqual(work({ clip: ONE, refs: [TWO] }), { rpc: "jIps6", kind: "edit", mode: "v2v", mediaIds: [ONE, TWO] });
  const plain = { name: "Mischief 2", modes: ["t2v"], maxRefs: 0 };
  for (const more of [{ start: ONE }, { start: ONE, end: TWO }, { refs: [ONE] }, { clip: ONE }]) assert.match(work(more, plain).problem, /^Mischief 2 can't /);
});

test("the Memory note asks only for what the model can do, and what it asks for can be read", () => {
  const wan = { name: "Wan 3.0", modes: ["t2v", "i2v"] };
  const note = memoryNote({ video: wan });
  assert.match(note, /Wan 3\.0/);
  assert.match(note, /start picture/);
  for (const not of [/end picture/, /references/, /clip to change:/, /\[Flow Plus picture\]/]) assert.doesNotMatch(note, not);
  assert.match(note, /can't change a finished clip/);
  const both = memoryNote({ video: { name: "Seedance 2.5", modes: ["t2v", "v2v"] }, image: { name: "FLUX 3" } });
  assert.match(both, /clip to change:/);
  for (const block of findBlocks(both)) assert.ok(readBlock(block)?.prompt, "the form in the note cannot be read back");
  assert.equal(findBlocks(both).length, 2);
  assert.equal(memoryNote({}), "", "with Google's models picked there is no note");
});
