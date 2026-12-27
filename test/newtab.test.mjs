// The "New Tab" window Chrome opens on a Dock click is closed at once, and a link never gets a window with Chrome tabs
// (src/newtab.mjs), with a stand-in for Chrome.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { closeNewTabs, isNewTab } from "../src/newtab.mjs";

const tick = () => new Promise((r) => setTimeout(r, 0));

// A browser-wide DevTools session: records what was sent and lets the test report pages the way Chrome does.
function fakeChrome(open = []) {
  const cdp = new EventEmitter();
  cdp.sent = [];
  cdp.send = async (method, params) => {
    cdp.sent.push({ method, params });
    if (method === "Target.setDiscoverTargets") for (const t of open) cdp.page(t.id, t.url);
    return {};
  };
  cdp.page = (targetId, url, event = "Target.targetCreated", more = {}) => cdp.emit(event, { targetInfo: { targetId, type: "page", url, ...more } });
  cdp.closed = () => cdp.sent.filter((s) => s.method === "Target.closeTarget").map((s) => s.params.targetId);
  return cdp;
}

test("New Tab pages are told apart from Flow and blank pages", () => {
  for (const u of ["chrome://newtab/", "chrome://new-tab-page/", "chrome-search://local-ntp/local-ntp.html"]) assert.ok(isNewTab(u), u);
  for (const u of ["https://flow.google.com/u/1/project/x", "about:blank", "", undefined, "chrome://webui-toolbar.top-chrome/"]) assert.ok(!isNewTab(u), String(u));
});

test("a Dock click's New Tab closes right away and the Flow Plus window comes forward", async () => {
  const cdp = fakeChrome([{ id: "flow", url: "https://flow.google.com/u/1/project/abc" }]);
  let shown = 0;
  await closeNewTabs(cdp, { show: () => shown++ });
  cdp.page("ntp", "chrome://newtab/");
  assert.deepEqual(cdp.closed(), ["ntp"], "closed in the same moment Chrome reported it");
  await tick();
  assert.equal(shown, 1);
  // Chrome reports the same page again while it closes: it is not closed twice.
  cdp.page("ntp", "chrome://newtab/", "Target.targetInfoChanged");
  assert.deepEqual(cdp.closed(), ["ntp"]);
});

test("a page that becomes a New Tab after it opens is closed too", async () => {
  const cdp = fakeChrome([{ id: "flow", url: "https://flow.google.com/" }]);
  await closeNewTabs(cdp);
  cdp.page("tab", "");
  assert.deepEqual(cdp.closed(), []);
  cdp.page("tab", "chrome://newtab/", "Target.targetInfoChanged");
  assert.deepEqual(cdp.closed(), ["tab"]);
});

test("Flow, blank and phone windows are never closed", async () => {
  const cdp = fakeChrome([{ id: "flow", url: "https://flow.google.com/" }]);
  await closeNewTabs(cdp);
  cdp.page("phone", "about:blank#flowplus-phone-1");
  cdp.page("agents", "https://flow.google.com/u/1/project/agents");
  cdp.emit("Target.targetCreated", { targetInfo: { targetId: "ui", type: "browser_ui", url: "chrome://newtab/" } });
  assert.deepEqual(cdp.closed(), []);
});

test("a New Tab left open before Flow Plus took over is closed when watching starts", async () => {
  const cdp = fakeChrome([
    { id: "flow", url: "https://flow.google.com/" },
    { id: "old", url: "chrome://newtab/" },
  ]);
  await closeNewTabs(cdp);
  assert.deepEqual(cdp.closed(), ["old"]);
});

test("a New Tab that is the only window waits for the Flow Plus window, so the app does not quit", async () => {
  const cdp = fakeChrome();
  let shown = 0;
  await closeNewTabs(cdp, { show: () => shown++ });
  cdp.page("ntp", "chrome://newtab/");
  await tick();
  assert.equal(shown, 1, "asked to open the Flow Plus window");
  assert.deepEqual(cdp.closed(), [], "kept until that window is there");
  cdp.page("flow", "https://flow.google.com/?hl=en");
  await tick();
  assert.deepEqual(cdp.closed(), ["ntp"]);
});

test("the only New Tab still closes if no Flow Plus window ever opens", async () => {
  const cdp = fakeChrome();
  await closeNewTabs(cdp, { waitMs: 20 });
  cdp.page("ntp", "chrome://newtab/");
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(cdp.closed(), ["ntp"]);
});

test("a closed Flow window no longer counts as another window", async () => {
  const cdp = fakeChrome([{ id: "flow", url: "https://flow.google.com/" }]);
  await closeNewTabs(cdp, { waitMs: 50 });
  cdp.emit("Target.targetDestroyed", { targetId: "flow" });
  cdp.page("ntp", "chrome://newtab/");
  assert.deepEqual(cdp.closed(), [], "not closed at once: it is the only window now");
});

// ---- links ----
const FLOW = { id: "flow", url: "https://flow.google.com/u/1/project/abc" };
// Watches with a link opener that takes everything but what the phone's window opened.
async function watched(open = [FLOW]) {
  const cdp = fakeChrome(open);
  const links = [];
  let shown = 0;
  await closeNewTabs(cdp, { show: () => shown++, link: (url, opener) => (opener === "phone" ? false : void links.push(url)) });
  return { cdp, links, shown: () => shown };
}

test("a link that got its own window is closed and handed to his browser, once", async () => {
  const { cdp, links, shown } = await watched();
  cdp.page("tab", "https://policies.google.com/terms", undefined, { openerId: "flow" });
  assert.deepEqual([links, cdp.closed()], [["https://policies.google.com/terms"], ["tab"]]);
  cdp.page("tab", "https://policies.google.com/terms?hl=en", "Target.targetInfoChanged", { openerId: "flow" });
  assert.deepEqual([links.length, cdp.closed().length], [1, 1], "the same window counted twice while it closed");
  await tick();
  assert.equal(shown(), 0, "a link has nothing to do with the Flow Plus window");
  // "Open link in new tab" on a Flow link, and a window that starts blank and then goes to a site.
  cdp.page("own", "https://flow.google.com/flow", undefined, { openerId: "flow" });
  cdp.page("late", "about:blank", undefined, { openerId: "flow" });
  assert.equal(links.length, 2);
  cdp.page("late", "https://example.com/", "Target.targetInfoChanged", { openerId: "flow" });
  assert.deepEqual(links.slice(1), ["https://flow.google.com/flow", "https://example.com/"]);
  assert.deepEqual(cdp.closed(), ["tab", "own", "late"]);
});

test("Google's sign-in, the phone's links, new Flow Plus windows and pages open from before are left alone", async () => {
  const { cdp, links } = await watched([FLOW, { id: "old", url: "https://example.com/" }]);
  cdp.page("signin", "https://accounts.google.com/v3/signin", undefined, { openerId: "flow" });
  cdp.page("signin", "https://myaccount.google.com/", "Target.targetInfoChanged", { openerId: "flow" }); // where a sign-in can end
  cdp.page("phonelink", "https://example.com/", undefined, { openerId: "phone" });
  cdp.page("window", "https://flow.google.com/?hl=en");
  cdp.page("window", "https://accounts.google.com/", "Target.targetInfoChanged"); // signed out: the app's own window goes there
  cdp.page("old", "https://example.com/next", "Target.targetInfoChanged");
  cdp.page("flow", "https://labs.google/", "Target.targetInfoChanged");
  assert.deepEqual([links, cdp.closed()], [[], []]);
});
