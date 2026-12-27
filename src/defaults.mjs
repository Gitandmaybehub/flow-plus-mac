// The models picked in Flow's Settings > Agent ("Video defaults", "Image defaults") stay picked everywhere. Flow keeps
// them per project and starts every new project on Google's own, so the last picks are kept on the Mac too
// (defaults.json) and carried into each project the user opens. Flow's calls:
//   ngNC2 reads a project's settings, in [5] of the answer: [null, [1, notes], [picture, video], ask, agent]
//     picture: [null, shape, count, model]    video: [model, shape, count]    ask: 2 = never ask before generating
//   Kcr7Ub saves some of them: ["projects/<id>", <settings>, [[<names of what is saved>]]]; answers [<all settings>]

// The project's Memory sits in the same settings, as [on, [[id, title, words, on], ...]], saved under "project_brief". It
// gets a note while a Flow Plus model is picked, so Flow's agent hands clips and pictures to Flow Plus (clipblock.mjs).

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { MEMORY_TITLE } from "./clipblock.mjs";

const KINDS = {
  image: { name: "default_generation_settings.image_defaults", at: 0, model: 3 },
  video: { name: "default_generation_settings.video_defaults", at: 1, model: 0 },
};
const kinds = Object.entries(KINDS);
const MEMORY = "project_brief";
// The defaults in a project's settings: { image, video }, each { model, shape, count } (Flow's own numbers) or null.
export const readPicks = (settings) => Object.fromEntries(kinds.map(([kind, k]) => {
  const pick = settings?.[2]?.[k.at];
  return [kind, typeof pick?.[k.model] === "string" ? { model: pick[k.model], shape: pick[1] ?? null, count: Math.min(4, Math.max(1, pick[2] ?? 1)) } : null];
}));
// The same settings with some defaults changed. changed: { image, video }, as Flow keeps them.
export const withPicks = (settings, changed) => [settings?.[0] ?? null, settings?.[1] ?? null, kinds.map(([kind, k]) => changed[kind] ?? settings?.[2]?.[k.at] ?? null), ...(settings?.slice(3) ?? [])];
// The defaults in one of Flow's saves, only the ones it saves.
const saved = (inner) => Object.fromEntries(kinds.filter(([, k]) => inner?.[2]?.[0]?.includes(k.name) && typeof inner?.[1]?.[2]?.[k.at]?.[k.model] === "string").map(([kind, k]) => [kind, inner[1][2][k.at]]));
const mark = (words) => createHash("sha1").update(String(words)).digest("hex").slice(0, 12);

export function openDefaults(file) {
  let picks = {};
  try {
    picks = JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch {}
  const save = () => {
    writeFileSync(`${file}.part`, JSON.stringify(picks, null, 1));
    renameSync(`${file}.part`, file);
  };
  return {
    // { image, video }: the picked models' ids
    models: () => Object.fromEntries(kinds.map(([kind, k]) => [kind, picks[kind]?.[k.model] ?? null])),
    // the Flow Plus model picked before the current one
    before: (kind) => picks.before?.[kind] ?? null,
    // Flow saves a project's settings: keep the picks in it. -> { all: every default in it, fresh: the models that are new }
    // ours(kind, model): is it a Flow Plus model?
    learn(inner, ours = () => false) {
      const all = saved(inner);
      const fresh = {};
      for (const [kind, pick] of Object.entries(all)) {
        const model = pick[KINDS[kind].model];
        const old = picks[kind]?.[KINDS[kind].model];
        if (model !== old) fresh[kind] = model;
        if (model !== old && ours(kind, old)) picks.before = { ...picks.before, [kind]: old };
        picks[kind] = pick;
      }
      if (Object.keys(all).length) save();
      return { all, fresh };
    },
    // What a project's settings need to match the last picks: the whole pick when it has none, only the model when it
    // has another one (its shape and count stay). known(kind, model): is the model still in Flow's list?
    missing(settings, known = () => true) {
      const out = {};
      for (const [kind, k] of kinds) {
        const pick = picks[kind];
        const now = settings?.[2]?.[k.at];
        if (!pick || now?.[k.model] === pick[k.model] || !known(kind, pick[k.model])) continue;
        out[kind] = now?.[k.model] ? now.map((v, i) => (i === k.model ? pick[k.model] : v)) : pick;
      }
      return Object.keys(out).length ? out : null;
    },
    // A project's Memory with the note in it (words: what it should say, "" for none), or null to leave it as it is.
    // The user's own changes win: Memory switched off stays off, a note rewritten by hand stays as written, and one
    // deleted stays gone until the note would say something new.
    memory(projectId, memory, words) {
      if (memory && !memory[0] && memory[1]?.length) return null;
      const notes = memory?.[1] ?? [];
      const put = picks.memory?.[projectId] ?? null; // the words Flow Plus put there last
      const i = notes.findIndex((n) => n?.[1] === MEMORY_TITLE);
      if (i < 0 ? !words || put === mark(words) : mark(notes[i][2]) !== put || notes[i][2] === words) return null;
      const next = notes.map((n) => n.map((v) => (v === true ? 1 : v)));
      if (i < 0) next.push([randomUUID(), MEMORY_TITLE, words, 1]);
      else if (words) next[i][2] = words;
      else next.splice(i, 1);
      return [1, next];
    },
    // It was saved: remember which words are ours.
    memorySaved(projectId, words) {
      picks.memory = { ...picks.memory, [projectId]: words ? mark(words) : undefined };
      save();
    },
  };
}

// The Kcr7Ub call that saves them.
export const saveCall = (projectId, { image, video, memory }) => [`projects/${projectId}`, [null, memory ?? null, [image ?? null, video ?? null]],
  [[...(image ? [KINDS.image.name] : []), ...(video ? [KINDS.video.name] : []), ...(memory ? [MEMORY] : [])]]];
// Flow's own save of a new default, with the Memory change added to it.
export function addMemory(inner, memory) {
  inner[1][1] = memory;
  if (!inner[2][0].includes(MEMORY)) inner[2][0].push(MEMORY);
}
export const savesMemory = (inner) => Boolean(inner?.[2]?.[0]?.includes(MEMORY));
