// Plain chat in Flow Agent, with a Flow Plus model picked in Settings > Agent. Flow's own agent answers a normal message,
// and its tools only know Google's models: with Wan 3.0 as the video default it made the clip with Omni and asked for
// credits. So the project gets a note in Flow's Memory (Settings > Memory, where you can read
// it, change it, switch it off or delete it): write each finished shot as a block. The page shows a card with the price in
// place of the block (ui.js) and Flow Plus makes the clip once Make is pressed. Sending the same words along with a message
// does not work: Flow's agent takes anything added to a message for a trick and ignores it (tested 2026-12-21).

import { createHash } from "node:crypto";

export const MEMORY_TITLE = "Flow Plus";
const CLIP_FIELDS = {
  t2v: ["prompt: the full prompt for the clip", "seconds: how long, only if I said", "shape: 16:9, 9:16 or 1:1, only if I said"],
  i2v: ["start picture: the media id, only if the clip starts from a picture"],
  fl: ["end picture: the media id, only if it ends on a picture"],
  r2v: ["references: media ids of pictures to follow, only if I gave some"],
  v2v: ["clip to change: the media id, only if I asked to change a clip"],
};
// video: { name, modes } and image: { name }, each only when a Flow Plus model is the default. "": no note needed.
export function memoryNote({ video, image }) {
  const parts = [];
  if (video) {
    const can = (mode) => video.modes.includes(mode);
    const asks = ["a clip", ...(can("i2v") ? ["a picture brought to life"] : []), ...(can("v2v") ? ["a change to a clip"] : [])];
    const fields = Object.entries(CLIP_FIELDS).filter(([mode]) => mode === "t2v" || can(mode)).flatMap(([, lines]) => lines);
    parts.push(
      `I make my video clips with ${video.name} in Flow Plus, the app I run Flow in. In this project, please don't use the video generation tool for my clips unless I name Omni or Veo. ` +
      `When I ask for ${asks.length > 1 ? `${asks.slice(0, -1).join(", ")} or ${asks.at(-1)}` : asks[0]}, write each finished shot for Flow Plus in this form, one block per clip:`,
      `[Flow Plus clip]\n${fields.join("\n")}\n[end]`,
      ...(can("v2v") ? [] : [`${video.name} can't change a finished clip, so use your own tool for that.`]),
    );
  }
  if (image) {
    parts.push(
      `I make my pictures with ${image.name} in Flow Plus${video ? " too" : ", the app I run Flow in"}. Please don't use the image generation tool for them unless I name Nano Banana. When I ask for a picture or a change to a picture, write each one in this form, one block per picture:`,
      "[Flow Plus picture]\nprompt: the full prompt for the picture\nshape: 16:9, 9:16, 1:1, 4:3 or 3:4, only if I said\npictures to use: media ids of pictures to change or follow, only if I gave some\n[end]",
    );
  }
  if (!parts.length) return "";
  parts.push("Flow Plus reads the block, shows me the price and makes it. Before the block, one short sentence about the shot is enough. Questions and everything else work as usual.");
  return parts.join("\n\n");
}

// ---- the blocks -------------------------------------------------------------------------------------------------------
const FIELDS = ["prompt", "seconds", "shape", "start picture", "end picture", "references", "clip to change", "pictures to use"];
const FIELD = new RegExp(`(?:^|\\s)[*_\\s-]*(${FIELDS.join("|")})[*_]*\\s*:[*_]*\\s*`, "gi"); // also as a list, in bold
const LINE_FIELD = new RegExp(FIELD.source.replace("(?:^|\\s)", "(?:^|\\n)"), "gi");
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ids = (text) => [...new Set((text ?? "").match(ID) ?? [])].map((id) => id.toLowerCase());

// Letters and digits only, so the block on the page (line breaks gone, markdown drawn) and the one in Google's saved
// chat give the same key. Link addresses, tags and "&amp;" are not on the page either.
export const blockKey = (text) => createHash("sha1")
  .update(text.toLowerCase().replace(/\]\([^)\s]*\)|<\/?[a-z][^>]*>|&(?:#\d+|[a-z]+);/g, "").replace(/[^\p{L}\p{N}]+/gu, "")).digest("hex").slice(0, 16);

// "[Flow Plus clip] prompt: ... [end]", in lines or run together -> what to make. null: no prompt in it.
export function readBlock(text) {
  const m = String(text).match(/\[Flow Plus (clip|picture)\]([\s\S]*?)\[end\]/i);
  if (!m) return null;
  const body = m[2].replace(/\r/g, "");
  const lines = [...body.matchAll(LINE_FIELD)].length > 1; // one field per line; run together, any known name starts one
  const marks = [...body.matchAll(lines ? LINE_FIELD : FIELD)];
  const f = {};
  marks.forEach((x, i) => {
    const name = x[1].toLowerCase();
    f[name] ??= body.slice(x.index + x[0].length, marks[i + 1]?.index).trim();
  });
  const prompt = (f.prompt ?? "").replace(/^["“]([\s\S]*)["”]$/, "$1").trim();
  if (!prompt) return null;
  const seconds = parseFloat(f.seconds);
  const shape = f.shape?.match(/\b(\d{1,2}):(\d{1,2})\b/)?.[0] ?? null;
  return {
    type: m[1].toLowerCase() === "picture" ? "image" : "video",
    prompt, shape,
    seconds: seconds > 0 ? Math.round(seconds) : null,
    start: ids(f["start picture"])[0] ?? null,
    end: ids(f["end picture"])[0] ?? null,
    refs: ids(m[1].toLowerCase() === "picture" ? f["pictures to use"] ?? f.references : f.references),
    clip: ids(f["clip to change"])[0] ?? null,
  };
}
// Every block in a text, as written.
export const findBlocks = (text) => String(text).match(/\[Flow Plus (?:clip|picture)\][\s\S]*?\[end\]/gi) ?? [];

// The same block can be written twice in one chat, so a card is known by its key and which one of them it is.
export function cardKeys(texts) {
  const seen = new Map();
  return texts.map((t) => {
    const key = blockKey(t);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return `${key}#${n}`;
  });
}

// The blocks in one saved answer of Google's agent (a turn's [1]): its words sit in ["literalString", [null, null, "..."]].
export function blocksInAnswer(answer) {
  const out = [];
  const walk = (node) => {
    if (!Array.isArray(node)) return;
    if (node[0] === "literalString" && typeof node[1]?.[2] === "string") out.push(...findBlocks(node[1][2]));
    else node.forEach(walk);
  };
  walk(answer);
  return out;
}

// How a clip block is made with a model: its kind of request (flowproto.mjs GENERATE_RPCS) and the pictures it takes, or
// what is wrong with it.
export function blockWork(block, family) {
  const can = (mode) => family.modes.includes(mode);
  const no = (what) => ({ problem: `${family.name} can't ${what}.` });
  if (block.clip) return can("v2v") ? { rpc: "jIps6", kind: "edit", mode: "v2v", mediaIds: [block.clip, ...block.refs] } : no("change a finished clip");
  if (block.start && block.end) return can("fl") ? { rpc: "nprQif", kind: "start_end", mode: "fl", mediaIds: [block.start, block.end] } : no("start and end on a picture");
  if (block.start) return can("i2v") ? { rpc: "eb1hJf", kind: "start", mode: "i2v", mediaIds: [block.start] } : no("start from a picture");
  if (block.refs.length) return can("r2v") ? { rpc: "MZZa6b", kind: "references", mode: "r2v", mediaIds: block.refs.slice(0, family.maxRefs) } : no("follow pictures");
  return { rpc: "YhhmEf", kind: "text", mode: "t2v", mediaIds: [] };
}
