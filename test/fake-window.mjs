// A stand-in for the Flow Plus window, for tests of src/bridge.mjs without Chrome. The test starts the helper with
// `node --import test/fake-window.mjs`, and the helper then gets this file in place of playwright-core. It has one Flow
// page: what the page asks Google goes through the helper's own route, like in the real window, and what gets through is
// told to the test as { google: { rpc, inner } }. An upload into Flow is told as { upload: "clip" | "picture" } and waits
// until the test sends { uploaded: [media id, tile id] }. { page: { rpc, inner } } makes the page ask something.
import { EventEmitter } from "node:events";
import http from "node:http";
import { registerHooks } from "node:module";

registerHooks({ resolve: (name, context, next) => (name === "playwright-core" ? { url: import.meta.url, shortCircuit: true } : next(name, context)) });

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ADDRESS = `https://flow.google.com/project/${PROJECT}`;
const reply = (rpc, inner) => `)]}'\n\n${JSON.stringify([["wrb.fr", rpc, JSON.stringify(inner), null, null, null, "generic"]])}\n`;
const tell = (m) => process.send?.(m);
let onBatch = null;
let uploads = []; // uploads that wait for their ids
const google = (post) => {
  const [[[rpc, inner]]] = JSON.parse(new URLSearchParams(post).get("f.req"));
  tell({ google: { rpc, inner: JSON.parse(inner) } });
  return reply(rpc, rpc === "jwpduf" ? [null, null, [[null, null, null, null, null, [null, null, null, null, null, null, null, null, [Number(process.env.FAKE_STATE ?? 3)]]]]] : []);
};
const frame = { url: () => ADDRESS, page: () => page, parentFrame: () => null };
function ask(rpc, inner) {
  const post = new URLSearchParams({ "f.req": JSON.stringify([[[rpc, JSON.stringify(inner), null, "generic"]]]) }).toString();
  return new Promise((ok, no) => {
    const answer = (postData) => ({ status: () => 200, text: async () => google(postData ?? post) });
    onBatch({
      request: () => ({ url: () => `https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpc}`, postData: () => post, headers: () => ({ origin: "https://flow.google.com" }), frame: () => frame }),
      fetch: async (o) => answer(o?.postData),
      continue: async () => ok(google(post)),
      fulfill: async ({ response, body }) => ok(body ?? (await response.text())),
    }).catch(no);
  });
}
const page = Object.assign(new EventEmitter(), {
  url: () => ADDRESS,
  isClosed: () => false,
  route: async (pattern, handler) => void (String(pattern).includes("batchexecute") && (onBatch = handler)),
  exposeBinding: async () => {},
  addInitScript: async () => {},
  evaluate: async (fn, a) => {
    if (a?.rpc) return ask(a.rpc, a.inner);
    if (!a?.src) return null;
    const [media, tile] = await new Promise((ok) => (uploads.push(ok), tell({ upload: a.uploadPath ? "clip" : "picture" })));
    return a.uploadPath ? { mediaId: media, workflow: { name: tile } } : { text: reply("maseQ", [[media, null, tile]]), ms: {} };
  },
});
const context = Object.assign(new EventEmitter(), { pages: () => [page] });
const browser = Object.assign(new EventEmitter(), { contexts: () => [context], isConnected: () => true, close: async () => {} });
export const chromium = {
  connectOverCDP: async () => (setTimeout(() => context.emit("page", page), 50), browser),
};

if (process.send) {
  http.createServer((_, res) => res.end("{}")).listen(Number(process.env.FLOWPLUS_CDP_PORT), "127.0.0.1").unref();
  process.on("message", async (m) => {
    if (m.uploaded) uploads.splice(0).forEach((ok) => ok(m.uploaded));
    if (m.page) tell({ answered: await ask(m.page.rpc, m.page.inner) });
  });
}
