// The Flow Agent chats Flow Plus has a part in (~/.flow-plus/chats.json): the /video, /animate and /image turns it
// answered itself, which Google never sees, and what became of the clip cards in plain chat (clipblock.mjs).
// One chat: { id, projectId, title, createdAt, updatedAt, turns: [{ id, at, typed, jobs: [mediaId] }],
//   cards: { key: { at, jobs: [mediaId] } } }

import { readFileSync, renameSync, writeFileSync } from "node:fs";

export function openChats(file) {
  const chats = new Map();
  try {
    for (const c of JSON.parse(readFileSync(file, "utf8"))) if (typeof c?.id === "string") chats.set(c.id, { turns: [], cards: {}, ...c });
  } catch {}
  const save = () => {
    writeFileSync(`${file}.part`, JSON.stringify([...chats.values()], null, 1));
    renameSync(`${file}.part`, file);
  };
  const chatFor = (id, projectId) => {
    if (!chats.has(id)) chats.set(id, { id, projectId: projectId ?? null, title: null, createdAt: Date.now(), updatedAt: Date.now(), turns: [], cards: {} });
    return chats.get(id);
  };
  return {
    get: (id) => chats.get(id) ?? null,
    // The chats of a project that have turns of ours, for Flow's chat list.
    withTurns: (projectId) => [...chats.values()].filter((c) => c.projectId === projectId && c.turns.length),
    addTurn({ chatId, projectId, title, turn }) {
      const chat = chatFor(chatId, projectId);
      chat.title ??= title ?? null;
      chat.turns.push(turn);
      chat.updatedAt = turn.at;
      save();
      return chat;
    },
    // A clip that was tried again: the new one takes the failed one's place.
    swapJob(id, from, to) {
      for (const t of [...(chats.get(id)?.turns ?? []), ...Object.values(chats.get(id)?.cards ?? {})]) t.jobs = t.jobs.map((j) => (j === from ? to : j));
      save();
    },
    // Every clip and picture Flow Plus made in a chat.
    jobsIn: (id) => [...(chats.get(id)?.turns ?? []), ...Object.values(chats.get(id)?.cards ?? {})].flatMap((t) => t.jobs),
    rename(id, title) {
      const chat = chats.get(id);
      if (!chat || !title) return;
      chat.title = title;
      save();
    },
    remove(id) {
      if (chats.delete(id)) save();
    },
    card: (chatId, key) => chats.get(chatId)?.cards[key] ?? null,
    setCard(chatId, projectId, key, card) {
      const { cards } = chatFor(chatId, projectId);
      if (card) cards[key] = card;
      else delete cards[key];
      save();
      return card;
    },
  };
}
