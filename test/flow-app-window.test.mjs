// The agents' window in the Flow Plus app (src/flowapp.mjs), tested for free and far from the real app: a small fake
// Flow site on this Mac, opened in a hidden test browser with a throwaway profile. Nothing here reaches Google, the
// Flow Plus app or its control port. Run: npm test
// Covers: a window that fell out of its project is taken back into the agents' project (or one is made when Flow has
// none), a phone-width window and a stuck menu are put right only while nothing is working, his own window is never
// touched, a Google Flow call on the app's job line does all of that first, and the agents' window stays off his screen
// and closes when nobody needs it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = join(import.meta.dirname, "..");
const CHROME = [
  process.env.FLOWPLUS_TEST_CHROME,
  join(homedir(), ".flow-plus/chrome/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
  join(homedir(), "Applications/Flow Plus.app/Contents/MacOS/Flow Plus Engine"),
  join(homedir(), ".cache/robot-chrome/Robot Chrome.app/Contents/MacOS/Google Chrome for Testing"),
  "/usr/bin/google-chrome",
].find((f) => f && existsSync(f));
const SKIP = existsSync(CHROME) ? false : "the test browser (Robot Chrome) is not on this Mac";
const T = mkdtempSync(join(tmpdir(), "flow-plus-window-test-"));
const HOME = join(T, "home");
const AGENTS = "11111111-1111-4111-8111-111111111111"; // the agents' project in the fake Flow
const OTHER = "22222222-2222-4222-8222-222222222222"; // his newest project
const GONE = "33333333-3333-4333-8333-333333333333"; // a project Flow no longer has
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
async function until(what, check, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) assert.fail(`Timed out waiting for: ${what}`);
    await sleep(100);
  }
}

// ---- the fake Flow site ---------------------------------------------------------------------------------------------
// account: when set (like "/u/1"), Flow's pages and calls live under that Google account's path, and the old paths
// answer 400 for it, the way flow.google.com does since about 2026-12-10 when more than one account is signed in.
// accounts: when set, two or more Google accounts are signed in, each under its own path ("" is the first) with its own
// email and projects, and ?authuser=<email> moves to that account's path (to the first account for one not signed in),
// the way flow.google.com does (checked live 2026-12-16).
const fake = { projects: new Map(), made: [], calls: [], listBroken: false, sheet: false, account: "", accounts: null };
// The account's email sits in WIZ_global_data under "oPEP7c", written with quotes the way Google's pages write it.
const html = (body, email = null) => `<!doctype html><html lang="en"><head><title>Fake Flow</title><script>window.WIZ_global_data={"SNlM0e":"page-pass"${email ? `,"oPEP7c":"${email}"` : ""}}</script></head><body style="margin:0">${body}</body></html>`;
const SHEET = '<flow-mobile-long-press-menu style="position:fixed;inset:0;display:block"><div class="backdrop" style="position:absolute;inset:0"></div><div role="menu" class="menu-sheet">Context menu</div></flow-mobile-long-press-menu>';
const site = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake");
  const send = (code, type, body) => res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body);
  const account = url.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? "";
  const path = url.pathname.slice(account.length) || "/";
  const signedIn = fake.accounts?.[account];
  const projects = fake.accounts ? (signedIn?.projects ?? new Map()) : fake.projects;
  if (fake.accounts && url.searchParams.has("authuser")) {
    const wanted = url.searchParams.get("authuser").toLowerCase();
    const to = Object.keys(fake.accounts).find((a) => fake.accounts[a].email.toLowerCase() === wanted) ?? "";
    return res.writeHead(302, { location: `${to}${path}?hl=en` }).end();
  }
  if (req.method === "POST" && url.pathname.endsWith("/batchexecute")) {
    if (fake.accounts ? !signedIn : account !== fake.account) return send(400, "text/plain", ")]}'\n\n[[\"er\",null,null,null,null,400]]");
    let body = "";
    for await (const c of req) body += c;
    const [[[rpc, inner]]] = JSON.parse(new URLSearchParams(body).get("f.req"));
    fake.calls.push(fake.accounts ? `${rpc}${account}` : rpc);
    let data = null;
    if (rpc === "UpteDb" && !fake.listBroken) data = [[...projects].slice(0, JSON.parse(inner)[1]).map(([id, name]) => [id, [name]])];
    if (rpc === "jHPbke") {
      const id = randomUUID();
      const name = JSON.parse(inner)[1][1][0];
      projects.set(id, name);
      fake.made.push({ id, name, account });
      data = [id, [name]];
    }
    if (rpc === "UpteDb" && fake.listBroken) return send(500, "text/plain", "broken");
    const line = JSON.stringify([["wrb.fr", rpc, JSON.stringify(data), null, null, null, "generic"]]);
    return send(200, "text/plain", `)]}'\n\n${line.length + 2}\n${line}\n`);
  }
  const project = path.match(/^\/project\/([0-9a-f-]{36})/)?.[1];
  const email = signedIn?.email ?? null;
  if (project) {
    // Like Flow: a project that is gone loads first, then the page moves itself to "not found".
    // It draws its page first (seen in a review of this code: the prompt box alone must not count as "open").
    if (!projects.has(project)) return send(200, "text/html", html('<div class="ProseMirror" contenteditable="true"></div><script>setTimeout(() => location.replace((location.pathname.match(/^\\/u\\/\\d+/)?.[0] ?? "") + "/404?reason=project"), 700)</script>', email));
    const sheet = fake.sheet ? SHEET : "";
    fake.sheet = false; // a reload closes it
    return send(200, "text/html", html(`<div class="ProseMirror" contenteditable="true"></div>${sheet}`, email));
  }
  send(200, "text/html", html(`<p>${url.pathname}</p>`, email));
});

// ---- the hidden test browser ----------------------------------------------------------------------------------------
function cdp(url) {
  return new Promise((ok, no) => {
    const ws = new WebSocket(url);
    const waits = new Map();
    let n = 0;
    ws.onerror = () => no(new Error("no control link"));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      const w = waits.get(d.id);
      if (!w) return;
      waits.delete(d.id);
      if (d.error) w.no(new Error(d.error.message));
      else w.ok(d.result);
    };
    ws.onopen = () =>
      ok({
        send: (method, params = {}) =>
          new Promise((ok, no) => {
            const id = ++n;
            waits.set(id, { ok, no });
            ws.send(JSON.stringify({ id, method, params }));
          }),
        close: () => ws.close(),
      });
  });
}
let ORIGIN, PORT, chrome, browser;
const windows = [];
// Opens a window on the fake Flow. mark: tagged as the agents' own, the way flow-mcp tags it.
async function openWindow(path, { mark = true, width = 1300 } = {}) {
  const { targetId } = await browser.send("Target.createTarget", { url: ORIGIN + path, newWindow: true, background: true });
  const { windowId } = await browser.send("Browser.getWindowForTarget", { targetId });
  await browser.send("Browser.setWindowBounds", { windowId, bounds: { width, height: 900 } });
  const target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.id === targetId);
  const page = await cdp(target.webSocketDebuggerUrl);
  const win = {
    targetId,
    page,
    see: async (expr) => (await page.send("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.value,
    path: () => win.see("location.pathname + location.search").catch(() => ""),
    width: () => win.see("innerWidth"),
    blocked: () => win.see('Boolean(document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest("flow-mobile-long-press-menu"))'),
  };
  windows.push(win);
  await until("the window to load", async () => (await win.see("document.readyState").catch(() => "")) === "complete" && (await win.width()) === width);
  if (mark) await win.see('sessionStorage.setItem("flowMcpRobot", "1")');
  return win;
}
const saved = (list) => writeFileSync(join(HOME, "projects.json"), JSON.stringify(list));
// A fresh copy of the code each time, so what one test taught it is not carried into the next.
let copy = 0;
const ready = async (opts = {}) => (await import(`../src/flowapp.mjs?copy=${++copy}`)).readyAppWindow({ port: PORT, home: HOME, origin: ORIGIN, ms: 20_000, ...opts });

before(async () => {
  if (SKIP) return;
  mkdirSync(HOME, { recursive: true });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  ORIGIN = `http://127.0.0.1:${site.address().port}`;
  PORT = await freePort();
  chrome = spawn(CHROME, ["--headless=new", `--user-data-dir=${join(T, "profile")}`, `--remote-debugging-port=${PORT}`, "--use-mock-keychain", "--password-store=basic", "--no-first-run", "--no-default-browser-check", "--window-size=1300,900", "about:blank"], { stdio: "ignore" });
  const version = await until("the test browser", () => fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json(), () => null));
  browser = await cdp(version.webSocketDebuggerUrl);
});
beforeEach(async () => {
  if (SKIP) return;
  for (const w of windows.splice(0)) {
    w.page.close();
    await browser.send("Target.closeTarget", { targetId: w.targetId }).catch(() => {});
  }
  Object.assign(fake, { projects: new Map([[OTHER, "Nov 27 - 13:55"], [AGENTS, "AI agents"]]), made: [], calls: [], listBroken: false, sheet: false, account: "", accounts: null });
  delete process.env.FLOWPLUS_GOOGLE_ACCOUNT;
  saved([{ id: OTHER, name: "Nov 27 - 13:55" }, { id: AGENTS, name: "AI agents" }]);
  rmSync(join(HOME, "agent-project.lock"), { force: true });
});
after(async () => {
  browser?.close();
  chrome?.kill();
  site.close();
  site.closeAllConnections?.();
  await sleep(300);
  rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("a window on Flow's project-not-found page goes back into the agents' project", { skip: SKIP }, async () => {
  const win = await openWindow("/404?reason=project");
  const did = await ready({ idle: async () => false }); // even with a job in line: outside a project it can only fail
  assert.match(did.join(), /opened the project "AI agents" \(the window was on Flow's project-not-found page\)/);
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  assert.equal(fake.made.length, 0, "a project was made although Flow already had one");
  assert.deepEqual(await ready(), [], "a window that is ready was changed again");
});

test("Flow's home page (no project open) counts the same", { skip: SKIP }, async () => {
  const win = await openWindow("/");
  assert.match((await ready()).join(), /opened the project "AI agents" \(the window was on a page with no project\)/);
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
});

test("when the project saved on this Mac is gone, the one Flow lists under that name is opened", { skip: SKIP }, async () => {
  saved([{ id: GONE, name: "AI agents" }]);
  const win = await openWindow("/404?reason=project");
  await ready();
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  assert.equal(fake.made.length, 0);
});

test("when Flow has no project by that name, one is made, and only one", { skip: SKIP }, async () => {
  fake.projects.delete(AGENTS);
  const win = await openWindow("/404?reason=project");
  const log = [];
  const did = await ready({ log: (m) => log.push(m) });
  assert.equal(fake.made.length, 1);
  assert.equal(fake.made[0].name, "AI agents");
  assert.equal(await win.path(), `/project/${fake.made[0].id}?hl=en`);
  assert.match(did.join(), /opened the project "AI agents"/);
  assert.match(log.join("\n"), /Flow had no project called "AI agents", so it was made/);
  // The next looks (a new tool process, the saved list on this Mac still out of date) find it in Flow's own list.
  assert.deepEqual(await ready(), []);
  await win.page.send("Page.navigate", { url: `${ORIGIN}/404?reason=project` });
  await until("the window to leave the project", async () => (await win.path()).startsWith("/404"));
  await ready();
  assert.equal(await win.path(), `/project/${fake.made[0].id}?hl=en`);
  assert.equal(fake.made.length, 1, "a second project was made");
});

test("a custom project name is used when one is set", { skip: SKIP }, async () => {
  const win = await openWindow("/404?reason=project");
  await ready({ name: "nov 27 - 13:55" }); // capital letters do not matter
  assert.equal(await win.path(), `/project/${OTHER}?hl=en`);
  assert.equal(fake.made.length, 0);
});

test("when Flow's project list cannot be read, nothing is made: the saved project is opened, or the window is left", { skip: SKIP }, async () => {
  fake.listBroken = true;
  const win = await openWindow("/404?reason=project");
  await ready();
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  saved([]);
  const lost = await openWindow("/404?reason=project");
  await assert.rejects(ready(), /project list could not be read/);
  assert.equal(await lost.path(), "/404?reason=project");
  assert.equal(fake.made.length, 0);
  assert.ok(!fake.calls.includes("jHPbke"));
});

test("his own Flow window and a signed-out window are never touched", { skip: SKIP }, async () => {
  const his = await openWindow("/404?reason=project", { mark: false, width: 500 });
  assert.equal(await ready(), "closed", "a window that is not the agents' was taken for theirs");
  const out = await openWindow("/about");
  assert.deepEqual(await ready(), []);
  assert.equal(await his.path(), "/404?reason=project");
  assert.equal(await his.width(), 500);
  assert.equal(await out.path(), "/about");
  assert.deepEqual(fake.calls, [], "Flow was called for a window that must be left alone");
});

test("a phone-width window with a stuck menu is put right, but never while something is working in it", { skip: SKIP }, async () => {
  fake.sheet = true;
  const win = await openWindow(`/project/${AGENTS}`, { width: 500 });
  assert.equal(await win.blocked(), true, "the fake stuck menu is not over the page");
  assert.deepEqual(await ready({ idle: async () => false }), []);
  assert.equal(await win.width(), 500);
  assert.equal(await win.blocked(), true);
  const did = (await ready({ idle: async () => true })).join();
  assert.match(did, /wide enough for Flow's computer layout/);
  assert.match(did, /reloaded the page to close a menu that was stuck open/);
  assert.ok((await win.width()) >= 1100, `the window is still ${await win.width()} wide`);
  assert.equal(await win.blocked(), false);
  assert.equal(await win.path(), `/project/${AGENTS}`);
  assert.deepEqual(await ready(), []);
});

test("a window in another project goes back to the agents' project once nothing is working there", { skip: SKIP }, async () => {
  const win = await openWindow(`/project/${OTHER}`);
  assert.deepEqual(await ready({ idle: async () => false }), []);
  assert.equal(await win.path(), `/project/${OTHER}`);
  assert.match((await ready({ idle: async () => true })).join(), /went back to the project "AI agents"/);
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  // With a list that cannot be read, "another project" is a guess, so nothing moves.
  fake.listBroken = true;
  saved([]);
  const kept = await openWindow(`/project/${OTHER}`);
  assert.deepEqual(await ready({ idle: async () => true }), []);
  assert.equal(await kept.path(), `/project/${OTHER}`);
});

test("with more projects than one read shows, nothing is made and nothing moves on a guess", { skip: SKIP }, async () => {
  const many = Array.from({ length: 130 }, (_, i) => [`44444444-4444-4444-8444-${String(i).padStart(12, "0")}`, `Project ${i}`]);
  fake.projects = new Map([...many, [OTHER, "Nov 27 - 13:55"]]); // none called "AI agents" among the newest 100
  saved([]);
  const lost = await openWindow("/404?reason=project");
  await assert.rejects(ready(), /more than 100 projects/);
  assert.equal(await lost.path(), "/404?reason=project");
  assert.equal(fake.made.length, 0);
  // A window in a project the cut list does not show stays where it is.
  lost.page.close();
  await browser.send("Target.closeTarget", { targetId: lost.targetId });
  windows.splice(windows.indexOf(lost), 1);
  const kept = await openWindow(`/project/${OTHER}`);
  assert.deepEqual(await ready({ idle: async () => true }), []);
  assert.equal(await kept.path(), `/project/${OTHER}`);
  assert.equal(fake.made.length, 0);
});

test("a project he renamed is his now: the agents do not open it", { skip: SKIP }, async () => {
  fake.projects = new Map([[OTHER, "Nov 27 - 13:55"], [AGENTS, "Winter promo ad"]]); // was "AI agents" when this Mac saved it
  const win = await openWindow("/404?reason=project");
  await ready();
  assert.equal(fake.made.length, 1, "no project of their own was made for the agents");
  assert.equal(await win.path(), `/project/${fake.made[0].id}?hl=en`);
  assert.notEqual(fake.made[0].id, AGENTS);
});

test("while another call is being answered in the window, nothing is touched", { skip: SKIP }, async () => {
  const win = await openWindow("/404?reason=project", { width: 500 });
  assert.deepEqual(await ready({ answering: () => true }), []);
  assert.equal(await win.path(), "/404?reason=project");
  assert.equal(await win.width(), 500);
  assert.deepEqual(fake.calls, []);
});

test("two tools never make the project at the same moment", { skip: SKIP }, async () => {
  fake.projects.delete(AGENTS);
  saved([]);
  const win = await openWindow("/404?reason=project");
  const lock = join(HOME, "agent-project.lock");
  writeFileSync(lock, ""); // another tool is making it right now
  await assert.rejects(ready(), /Another tool is making the project/);
  assert.equal(fake.made.length, 0);
  // That tool finished in the meantime: the project it made is opened, and no second one is made.
  fake.projects.set(AGENTS, "AI agents");
  await ready();
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  assert.equal(fake.made.length, 0);
  // A note left behind by a tool that stopped does not block for good.
  fake.projects.delete(AGENTS);
  await win.page.send("Page.navigate", { url: `${ORIGIN}/404?reason=project` });
  await until("the window to leave the project", async () => (await win.path()).startsWith("/404"));
  const old = new Date(Date.now() - 5 * 60_000);
  utimesSync(lock, old, old);
  await ready();
  assert.equal(fake.made.length, 1);
  assert.equal(existsSync(lock), false, "the note was left behind");
});

test("a window whose page failed to load is still known as the agents' and is brought back", { skip: SKIP }, async () => {
  const win = await openWindow(`/project/${AGENTS}`);
  const mod = await import(`../src/flowapp.mjs?copy=${++copy}`); // one copy for both looks: it remembers the window
  const look = () => mod.readyAppWindow({ port: PORT, home: HOME, origin: ORIGIN, ms: 20_000 });
  assert.deepEqual(await look(), []);
  await win.page.send("Page.navigate", { url: "http://127.0.0.1:1/" }); // nothing answers there: Chrome's error page
  await until("Chrome's error page", async () => (await win.see("location.protocol").catch(() => "")) === "chrome-error:");
  assert.match((await look()).join(), /opened the project "AI agents" \(the window was on a page that did not load\)/);
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
  assert.equal(await win.see('sessionStorage.getItem("flowMcpRobot")'), "1", "the window lost its tag");
});

test("while the Mac is offline the window is left alone", { skip: SKIP }, async () => {
  const win = await openWindow("/404?reason=project");
  await win.page.send("Network.enable");
  await win.page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await until("the page to see it is offline", async () => (await win.see("navigator.onLine")) === false);
  assert.deepEqual(await ready(), []);
  assert.equal(await win.path(), "/404?reason=project");
  await win.page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await until("the page to see it is online", async () => (await win.see("navigator.onLine")) === true);
  await ready();
  assert.equal(await win.path(), `/project/${AGENTS}?hl=en`);
});

test("with the app closed it says so and does nothing", { skip: SKIP }, async () => {
  assert.equal(await ready({ port: await freePort() }), "closed");
});

// ---- his screen -------------------------------------------------------------------------------------------------------
const boundsOf = async (win) => (await browser.send("Browser.getWindowForTarget", { targetId: win.targetId })).bounds;
const isOpen = async (win) => (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).some((t) => t.id === win.targetId);
const closeWindow = async (free) => (await import(`../src/flowapp.mjs?copy=${++copy}`)).closeAppWindow({ port: PORT, origin: ORIGIN, ...(free ? { free } : {}) });

test("the agents' window is moved off his screen, also under a running job, and his own stays where it is", { skip: SKIP }, async () => {
  const [agents, his] = [await openWindow(`/project/${AGENTS}`), await openWindow(`/project/${OTHER}`, { mark: false })];
  const before = await boundsOf(his);
  assert.deepEqual(await ready({ idle: async () => false }), []);
  const now = await boundsOf(agents);
  assert.ok(now.left + now.width <= 80, `the agents' window still shows on the screen: ${JSON.stringify(now)}`);
  assert.equal(now.width, 1300, "its size changed under a running job");
  assert.deepEqual(await boundsOf(his), before);
});

test("the agents' window closes when it is not needed, and only that one", { skip: SKIP }, async () => {
  const [agents, his] = [await openWindow(`/project/${AGENTS}`), await openWindow(`/project/${AGENTS}`, { mark: false })];
  assert.equal(await closeWindow(async () => false), "busy");
  assert.ok(await isOpen(agents), "the window was closed while a job was running in it");
  assert.equal(await closeWindow(), "closed");
  await until("the agents' window to close", async () => !(await isOpen(agents)));
  assert.ok(await isOpen(his), "his own window was closed");
  assert.equal(await closeWindow(() => assert.fail("asked although there is no window")), "none");
});

// ---- through the agent tools ----------------------------------------------------------------------------------------
// A stand-in for flow-mcp: same tool names and reply shapes, no browser of its own. It says where the agents' window
// was at the moment the call reached it.
const STAND_IN = `
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { existsSync } from "node:fs";
const BUSY = new URL("./busy", import.meta.url).pathname; // while this file exists, a job is running on the line
const SLOW = new URL("./slow", import.meta.url).pathname; // while this file exists, flow_wait takes a few seconds
const APP = Boolean(process.env.FLOW_MCP_SHARED_APP);
const names = ["flow_status", "flow_wait", "flow_generate", "flow_assets", "flow_techniques"];
const where = async () => {
  const pages = await fetch("http://127.0.0.1:" + process.env.FLOW_MCP_CDP_PORT + "/json/list").then((r) => r.json(), () => []);
  return pages.filter((p) => p.type === "page" && p.url.startsWith(process.env.FLOWPLUS_FLOW_ORIGIN)).map((p) => new URL(p.url).pathname).join();
};
const server = new Server({ name: "stand-in", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: name !== "flow_generate" } })) }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "flow_wait" && existsSync(SLOW)) await new Promise((r) => setTimeout(r, 4000));
  const jobs = existsSync(BUSY) ? [{ id: "a", status: "running" }] : [];
  const body = req.params.name === "flow_wait" ? { finished: !jobs.length, jobs } : { flow: { signedIn: APP }, jobs };
  return { content: [{ type: "text", text: JSON.stringify({ ...body, tool: req.params.name, window: APP ? await where() : "" }) }] };
});
await server.connect(new StdioServerTransport());
`;

test("a Google Flow call on the app's job line gets the window ready first", { skip: SKIP }, async () => {
  mkdirSync(join(T, "flow"), { recursive: true });
  writeFileSync(join(T, "flow", "index.js"), STAND_IN);
  if (!existsSync(join(T, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(T, "node_modules"));
  const win = await openWindow("/404?reason=project", { width: 500 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(REPO, "src", "mcp.mjs")],
    env: { ...process.env, FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: join(T, "out"), FLOWPLUS_SOUNDS: join(T, "out", "Sounds"), FLOWPLUS_DUMMY: "1", FLOWPLUS_PORT: "1",
      FLOWPLUS_FLOW_MCP: join(T, "flow", "index.js"), FLOWPLUS_APP_CDP_PORT: String(PORT), FLOWPLUS_FLOW_ORIGIN: ORIGIN, FLOWPLUS_ROUTE_MS: "600000" },
    stderr: "inherit",
  });
  const client = new Client({ name: "test", version: "1" });
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })).content[0].text);
  try {
    await client.connect(transport);
    // A call that needs no Flow page leaves the window alone.
    assert.equal((await call("flow_techniques")).window, "/404");
    assert.equal(await win.width(), 500);
    // The call that failed live on 2026-11-27: by the time it reaches flow-mcp, the project is open.
    const made = await call("flow_generate", { project: "AI agents", scenes: [{ prompt: "a", type: "image" }] });
    assert.equal(made.window, `/project/${AGENTS}`);
    assert.ok((await win.width()) >= 1100);
    const log = readFileSync(join(HOME, "mcp.log"), "utf8");
    assert.match(log, /The agents' window in the Flow Plus app: .*opened the project "AI agents"/);
    // While a job runs, a stuck menu and another project wait...
    writeFileSync(join(T, "flow", "busy"), "");
    await win.page.send("Page.navigate", { url: `${ORIGIN}/project/${OTHER}` });
    await until("the window to move", async () => (await win.path()) === `/project/${OTHER}`);
    assert.equal((await call("flow_status")).window, `/project/${OTHER}`);
    // ...and nothing new runs there: it would land among his own things...
    for (const name of ["flow_generate", "flow_assets"]) {
      const res = await client.callTool({ name, arguments: {} }, undefined, { timeout: 60_000 });
      assert.ok(res.isError, `${name} ran in another project`);
      assert.match(res.content[0].text, /not in the agents' project "AI agents" yet/);
    }
    // ...but a window that fell out of its project is brought back at once, even by flow_wait, so the jobs still in
    // line do not all fail.
    await win.page.send("Page.navigate", { url: `${ORIGIN}/404?reason=project` });
    await until("the window to fall out", async () => (await win.path()).startsWith("/404"));
    assert.equal((await call("flow_wait")).window, `/project/${AGENTS}`);
    // Once the job is done the other project is left for the agents' own.
    await win.page.send("Page.navigate", { url: `${ORIGIN}/project/${OTHER}` });
    await until("the window to move", async () => (await win.path()) === `/project/${OTHER}`);
    rmSync(join(T, "flow", "busy"));
    assert.equal((await call("flow_assets")).window, `/project/${AGENTS}`);
    // Another agent's flow_wait still in the air does not hold the next look back.
    writeFileSync(join(T, "flow", "slow"), "");
    const waiting = call("flow_wait");
    await sleep(600);
    await win.page.send("Page.navigate", { url: `${ORIGIN}/404?reason=project` });
    await until("the window to fall out", async () => (await win.path()).startsWith("/404"));
    assert.equal((await call("flow_status")).window, `/project/${AGENTS}`);
    rmSync(join(T, "flow", "slow"));
    await waiting;
    assert.equal(fake.made.length, 0);
  } finally {
    await client.close().catch(() => {});
  }
});

test("with Flow's account addresses (/u/1/...), the window goes back into the agents' project under the same account", { skip: SKIP }, async () => {
  fake.account = "/u/1";
  const win = await openWindow("/u/1/404?reason=project");
  const did = await ready();
  assert.equal(await win.path(), `/u/1/project/${AGENTS}?hl=en`);
  assert.ok(did.some((d) => d.includes("opened the project")), JSON.stringify(did));
  assert.ok(fake.calls.includes("UpteDb"), "Flow's project list was read through the account's own path");
  // Already in the agents' project under the account: left alone.
  assert.deepEqual(await ready(), []);
  assert.equal(await win.path(), `/u/1/project/${AGENTS}?hl=en`);
});

// Two Google accounts signed in: the first holds the old agents' project, the second (the one Flow Plus is set to, like
// a Google AI Ultra account) has only the user's own project.
const MINE = "44444444-4444-4444-8444-444444444444";
const twoAccounts = () => {
  fake.accounts = {
    "": { email: "first@example.com", projects: new Map([[AGENTS, "AI agents"]]) },
    "/u/1": { email: "ultra@example.com", projects: new Map([[MINE, "Dec 12 - 10:07"]]) },
  };
};

test("a window on another Google account moves to the account Flow Plus is set to, into an agents' project there", { skip: SKIP }, async () => {
  twoAccounts();
  process.env.FLOWPLUS_GOOGLE_ACCOUNT = "Ultra@Example.com"; // any capitals
  const win = await openWindow(`/project/${AGENTS}`);
  const did = await ready();
  assert.match(did.join(), /moved from the Google account first@example.com to Ultra@Example.com/);
  assert.equal(fake.made.length, 1, "the set account had no agents' project, so one is made there");
  assert.deepEqual([fake.made[0].name, fake.made[0].account], ["AI agents", "/u/1"]);
  assert.equal(await win.path(), `/u/1/project/${fake.made[0].id}?hl=en`);
  assert.ok(!fake.accounts["/u/1"].projects.has(AGENTS) && fake.accounts["/u/1"].projects.has(MINE), "his own project there is untouched");
  // On the right account and in its agents' project: left alone.
  assert.deepEqual(await ready(), []);
  assert.equal(await win.path(), `/u/1/project/${fake.made[0].id}?hl=en`);
});

test("when the account Flow Plus is set to is not signed in, the window stays where it is", { skip: SKIP }, async () => {
  twoAccounts();
  process.env.FLOWPLUS_GOOGLE_ACCOUNT = "missing@example.com";
  const win = await openWindow(`/project/${AGENTS}`);
  const log = [];
  assert.deepEqual(await ready({ log: (m) => log.push(m) }), []);
  assert.equal(await win.path(), `/project/${AGENTS}`);
  assert.match(log.join(), /stays on first@example.com: missing@example.com is not signed in/);
  assert.equal(fake.made.length, 0);
});

test("a window on another account is never moved while something is working in it", { skip: SKIP }, async () => {
  twoAccounts();
  process.env.FLOWPLUS_GOOGLE_ACCOUNT = "ultra@example.com";
  const win = await openWindow(`/project/${AGENTS}`);
  assert.deepEqual(await ready({ idle: async () => false }), []);
  assert.equal(await win.path(), `/project/${AGENTS}`);
  assert.equal(fake.made.length, 0);
});

test("the tools close the agents' window once nobody has called for a while, and never while a job runs", { skip: SKIP }, async () => {
  const win = await openWindow(`/project/${AGENTS}`);
  const his = await openWindow(`/project/${OTHER}`, { mark: false });
  writeFileSync(join(T, "flow", "busy"), "");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(REPO, "src", "mcp.mjs")],
    env: { ...process.env, FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: join(T, "out"), FLOWPLUS_DUMMY: "1", FLOWPLUS_PORT: "1", FLOWPLUS_FLOW_MCP: join(T, "flow", "index.js"), FLOWPLUS_APP_CDP_PORT: String(PORT),
      FLOWPLUS_FLOW_ORIGIN: ORIGIN, FLOWPLUS_ROUTE_MS: "600000", FLOWPLUS_APP_IDLE_MS: "1500", FLOWPLUS_WATCH_MS: "150" },
    stderr: "inherit",
  });
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(transport);
    const status = await client.callTool({ name: "flow_status", arguments: {} }, undefined, { timeout: 60_000 });
    assert.match(status.content[0].text, /Flow Plus app/);
    await sleep(4000);
    assert.ok(await isOpen(win), "the window was closed under a running job");
    rmSync(join(T, "flow", "busy"));
    // While it was busy it is looked at again in a minute; a call and then quiet starts the wait over.
    await client.callTool({ name: "flow_status", arguments: {} }, undefined, { timeout: 60_000 });
    await until("the agents' window to close", async () => !(await isOpen(win)));
    assert.ok(await isOpen(his));
  } finally {
    rmSync(join(T, "flow", "busy"), { force: true });
    await client.close().catch(() => {});
  }
});
