// The agents' own window inside the Flow Plus Mac app, kept ready for work. flow-mcp drives that window
// while the hidden robot is signed out, but it only opens a Flow project when it first finds the window. Seen live on
// 2026-11-27: the internet dropped for a moment, Flow moved the window to its "project not found" page
// (/404?reason=project), and from then on every job failed at once with "Signed in, but no project is open". Before
// that, 8 jobs in a row failed on clicks that never landed: the window was 500 points wide, so Flow showed its phone
// layout, where a tile's menu is a sheet that stays open over the whole page.
// readyAppWindow() runs before a Google Flow call on the app's job line (see mcp.mjs) and puts that right:
//  - not in a project: opens the agents' Flow project ("AI agents", the hidden robot's project), and makes it when
//    Flow has no project by that name;
//  - only while nothing is working in the window: widens a phone-width window, reloads a page whose menu sheet is
//    stuck open, and moves the window back from another project.
//  - on another Google account than the one Flow Plus is set to (googleAccount, see account.mjs), and that account is
//    signed in: moves the window to it and opens the agents' project there, only while nothing is working in it;
//  - on the screen: moves it off, where it works just the same. It is a window with Chrome tabs that stays out of
//    the user's way.
// inAgentProject() says whether that window is in the agents' project right now: nothing runs in it anywhere else.
// closeAppWindow() closes that window once the agents are done with it.
// It talks to the app's control port directly and only ever touches the window flow-mcp tagged as the agents' own:
// never the user's Flow window, never the phone page's window, never a sign-in page. Nothing here clicks.
// It never guesses: with the Mac offline, with too little time left, or with a project list it could not read in
// full, it leaves the window as it is and the next call looks again.

import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { googleAccount } from "./account.mjs";

const MARK = "flowMcpRobot"; // flow-mcp's tag on the agents' window (sessionStorage)
const MIN_WIDTH = 1100; // narrower than this and Flow may show its phone layout
const WIDE = 1280;
const OFF_SCREEN = { left: -12000, top: 5000 }; // Chrome stops at the bottom left corner, with 40 points still on the screen
const PEEK = 80; // a window that shows no more than this many points counts as off the screen
const BLOCKED_EVERY_MS = 2 * 60_000; // a page that still looks blocked after a reload is not reloaded on every call
const LIST_SIZE = 100; // projects asked for in one read: a full page may not be the whole list
const STEP_MS = 8_000; // no move to another page, reload or resize is started with less time left than this
const MAKE_MS = 10_000; // and no project is made
const LOOK_MS = 10_000; // the most one look at a window may take: on a busy Mac Flow Plus has needed 7 seconds to answer
const LOCK_OLD_MS = 60_000; // a "making the project" note older than this was left behind by a tool that stopped
const MISSING_EVERY_MS = 5 * 60_000; // an account that is not signed in here is looked for again after this long
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const IN_PROJECT = new RegExp(`^/project/(${UUID.source})`);
// Flow puts the Google account in front of its paths when more than one is signed in (/u/1/project/<id>, since about
// 2026-12-10). Paths are compared without it (look, go); calls and moves keep it, since the old paths answer 400 for that
// account. Code here runs inside the page, so each place spells the rule out: /^\/u\/\d+(?=\/|$)/.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

let agentsId = null; // the agents' project once Flow's own list named it (the saved list on this Mac can be out of date)
let agentsEmail = null; // the Google account agentsId belongs to: each account has its own projects
let unblockedAt = 0;
const mine = new Set(); // the agents' window as last seen, so it is still known when a page in it failed to load
let missingAt = 0; // when the account Flow Plus is set to was last found not signed in

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
// The Flow project agents work in: FLOWPLUS_AGENT_PROJECT, or "agentProject" in ~/.flow-plus/config.json.
export const agentProject = (home) => process.env.FLOWPLUS_AGENT_PROJECT || readJson(join(home, "config.json"))?.agentProject || "AI agents";
// Its id as the Flow Plus helper last saw it (projects.json), so no call to Flow is needed just to look.
function savedId(home, name) {
  const list = readJson(join(home, "projects.json"));
  return (Array.isArray(list) ? list : []).find((p) => same(p?.name, name) && UUID.test(p?.id ?? ""))?.id ?? null;
}
// Only one tool at a time makes the project (multiple MCP tools and tests can both be looking). Returns the
// way to hand the turn back, or null while another tool has it.
function lockMaking(home) {
  const file = join(home, "agent-project.lock");
  const mine = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const old = (f) => Date.now() - statSync(f).mtimeMs >= LOCK_OLD_MS;
  const take = () => {
    writeFileSync(file, mine, { flag: "wx" });
    return () => {
      try {
        if (readFileSync(file, "utf8") === mine) rmSync(file, { force: true }); // never another tool's note
      } catch {}
    };
  };
  try {
    return take();
  } catch {}
  try {
    if (!old(file)) return null;
    // A note left behind by a tool that stopped. Moving it aside is something only one tool can win.
    const aside = `${file}.${mine}`;
    renameSync(file, aside);
    if (!old(aside)) {
      // It was a new note another tool wrote in that same moment: give it back.
      renameSync(aside, file);
      return null;
    }
    rmSync(aside, { force: true });
    return take();
  } catch {
    return null;
  }
}

// One control link to Chrome: a page's, or the whole browser's.
function link(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const waits = new Map();
    let n = 0;
    const late = setTimeout(() => {
      ws.close();
      reject(new Error("Flow Plus did not answer."));
    }, LOOK_MS);
    const send = (method, params = {}, ms = 15_000) =>
      new Promise((ok, fail) => {
        const id = ++n;
        const timer = setTimeout(() => {
          waits.delete(id);
          fail(new Error(`Flow Plus did not answer (${method}).`));
        }, ms);
        waits.set(id, { ok, fail, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    ws.onopen = () => {
      clearTimeout(late);
      resolve({ send, close: () => ws.close() });
    };
    ws.onerror = () => {
      clearTimeout(late);
      reject(new Error("Flow Plus did not answer."));
    };
    ws.onclose = () => {
      for (const w of waits.values()) {
        clearTimeout(w.timer);
        w.fail(new Error("The Flow Plus window closed."));
      }
      waits.clear();
    };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      const w = waits.get(d.id);
      if (!w) return;
      waits.delete(d.id);
      clearTimeout(w.timer);
      if (d.error) w.fail(new Error(d.error.message));
      else w.ok(d.result);
    };
  });
}

// Runs a function inside the page and returns what it returns. ms: the most it may take.
async function run(page, ms, fn, ...args) {
  const r = await page.send("Runtime.evaluate", { expression: `(${fn})(${args.map((a) => JSON.stringify(a)).join(",")})`, awaitPromise: true, returnByValue: true }, Math.max(1000, ms));
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}

// What the page shows now. failed: Chrome's own "this page did not load" page (no internet at that moment).
// blocked: Flow's phone menu sheet lies over the middle of the page and takes every click.
const look = (mark) => {
  let mine = false;
  try {
    mine = Boolean(sessionStorage.getItem(mark));
  } catch {}
  return {
    mine,
    failed: location.protocol === "chrome-error:",
    online: navigator.onLine,
    path: location.pathname.replace(/^\/u\/\d+(?=\/|$)/, "") || "/",
    account: location.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? "",
    email: window.WIZ_global_data?.oPEP7c ?? null, // the Google account the page is on
    width: innerWidth,
    shows: screenX + outerWidth, // how much of the window is on the screen when it sits past the left edge
    screen: screen.availWidth,
    blocked: [0.3, 0.5, 0.7].some((y) => Boolean(document.elementFromPoint(innerWidth / 2, innerHeight * y)?.closest("flow-mobile-long-press-menu"))),
  };
};

// One of Flow's own calls, made by the page itself with its own Google session (the way Flow's page makes it). The
// page's pass for such calls never leaves the page.
const flowCall = async (rpc, inner, needsPass) => {
  for (let i = 0; i < 25 && !window.WIZ_global_data?.SNlM0e; i++) await new Promise((r) => setTimeout(r, 200));
  const pass = window.WIZ_global_data?.SNlM0e;
  if (!pass && needsPass) return null;
  const form = new URLSearchParams({ "f.req": JSON.stringify([[[rpc, JSON.stringify(inner), null, "generic"]]]) });
  if (pass) form.set("at", pass);
  const r = await fetch(`${location.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? ""}/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=${rpc}&source-path=${encodeURIComponent(location.pathname)}&hl=en&rt=c`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", "x-same-domain": "1" },
    body: form.toString(),
  });
  return r.ok ? r.text() : null;
};

// Where Flow keeps a Google account: its own path ("/u/1", or "" for the first account), read from where Flow sends
// ?authuser=<email>. null when that account is not signed in here: Flow then sends it to another account.
const pathOf = async (email) => {
  const r = await fetch(`/?authuser=${encodeURIComponent(email)}&hl=en`, { credentials: "include" });
  if (!r.ok) return undefined;
  const shown = (await r.text()).match(/"oPEP7c":"([^"]+)"/)?.[1] ?? "";
  if (shown.toLowerCase() !== email.toLowerCase()) return null;
  return new URL(r.url).pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? "";
};
// Flow's answer to one call: undefined when there is none, null when Flow refused.
function answer(body, rpc) {
  for (const line of (body ?? "").split("\n")) {
    if (!line.startsWith('[["wrb.fr"')) continue;
    try {
      for (const item of JSON.parse(line)) if (item[0] === "wrb.fr" && item[1] === rpc) return item[2] ? JSON.parse(item[2]) : null;
    } catch {}
  }
  return undefined;
}

// Flow's project list (read only), newest first. Throws when it cannot be read, so "not in the list" is never a guess.
// whole: false when Flow may have more projects than this one read shows.
async function listProjects(page, end) {
  const got = answer(await run(page, end - Date.now(), flowCall, "UpteDb", ["projects/*", LIST_SIZE, null, null, null, null, [1]], false), "UpteDb");
  if (!Array.isArray(got)) throw new Error("Flow's project list could not be read.");
  const rows = Array.isArray(got[0]) ? got[0] : [];
  return { whole: rows.length < LIST_SIZE, list: rows.map((p) => ({ id: p?.[0], name: String(p?.[1]?.[0] ?? "") })).filter((p) => UUID.test(p.id ?? "")) };
}

// Nothing is loaded with too little time left, or while the Mac is offline (that would leave Chrome's error page).
async function mayLoad(page, end, what) {
  if (end - Date.now() < STEP_MS) throw new Error(`There was not enough time left to ${what}.`);
  if (!(await run(page, 3000, () => navigator.onLine).catch(() => true))) throw new Error(`This Mac is offline, so Flow Plus did not ${what}.`);
}

// Takes the window to a project and says whether Flow opened it. Flow sends a project that is gone to its "not found"
// page a moment after the address changes, and can draw the page first, so the address alone is not proof: the
// prompt box is, when it is still there a moment later.
async function go(page, origin, id, end, account = "") {
  await mayLoad(page, end, "open the project");
  const sent = await page.send("Page.navigate", { url: `${origin}${account}/project/${id}?hl=en` }, Math.max(1000, end - Date.now()));
  if (sent.errorText) throw new Error(`Flow could not be reached (${sent.errorText}).`);
  const until = Math.min(end, Date.now() + 25_000);
  const at = () => run(page, Math.min(5000, end - Date.now()), () => ({ path: location.pathname.replace(/^\/u\/\d+(?=\/|$)/, "") || "/", loading: document.readyState === "loading", box: Boolean(document.querySelector(".ProseMirror")) })).catch(() => null);
  while (Date.now() < until) {
    await sleep(300);
    const now = await at();
    if (!now || now.loading) continue;
    if (now.path.startsWith("/404")) return false;
    if (!now.path.startsWith(`/project/${id}`) || !now.box) continue;
    await sleep(1500);
    return Boolean((await at())?.path.startsWith(`/project/${id}`));
  }
  return false;
}

// Loads the same page again (a new width, or a menu stuck open). It stays in whatever project it was in.
async function reload(page, end) {
  await mayLoad(page, end, "reload the page");
  await page.send("Page.reload", {}, 5000);
  const until = Math.min(end, Date.now() + 20_000);
  while (Date.now() < until) {
    await sleep(300);
    const now = await run(page, Math.min(5000, end - Date.now()), () => document.readyState === "complete" && Boolean(document.querySelector(".ProseMirror"))).catch(() => false);
    if (now) return true;
  }
  return false;
}

// Takes the window to Flow's home page on another Google account, so Flow's own calls from the page (the project list,
// a new project) are made as that account.
async function goAccount(page, origin, account, email, end) {
  await mayLoad(page, end, "move to the Google account " + email);
  const sent = await page.send("Page.navigate", { url: `${origin}${account}/?hl=en` }, Math.max(1000, end - Date.now()));
  if (sent.errorText) throw new Error(`Flow could not be reached (${sent.errorText}).`);
  const until = Math.min(end, Date.now() + 20_000);
  while (Date.now() < until) {
    await sleep(300);
    const now = await run(page, Math.min(5000, end - Date.now()), () => ({ loading: document.readyState === "loading", email: window.WIZ_global_data?.oPEP7c ?? null })).catch(() => null);
    if (!now || now.loading || !now.email) continue;
    if (same(now.email, email)) return;
    throw new Error(`Flow opened ${now.email} instead of ${email}.`);
  }
  throw new Error(`Flow did not open the Google account ${email} in time.`);
}

// Opens the agents' project in the window: the one Flow lists under that name, else the one saved on this Mac, else a
// new one. A new one is only made when Flow's own list was read in full and has no project by that name.
async function openProject(page, origin, name, home, end, log, account = "") {
  const saved = agentsId ?? savedId(home, name);
  const live = await listProjects(page, end).catch(() => null);
  const named = (live?.list ?? []).filter((p) => same(p.name, name)).map((p) => p.id);
  // The id this Mac remembers is only tried while Flow's list does not say otherwise: he may have renamed that
  // project (it is his now), or it is gone.
  const listed = saved ? live?.list.find((p) => p.id === saved) : null;
  const remembered = saved && (listed ? same(listed.name, name) : !live?.whole) ? saved : null;
  const tries = [...new Set([remembered && named.includes(remembered) ? remembered : null, ...named, remembered].filter(Boolean))];
  for (const id of tries) {
    if (!(await go(page, origin, id, end, account))) continue;
    if (named.includes(id)) agentsId = id; // an id only this Mac remembers is checked against Flow's list next time
    return id;
  }
  if (!live) throw new Error(`Flow's project list could not be read, so the project "${name}" could not be opened.`);
  if (named.length) throw new Error(`Flow would not open the project "${name}".`);
  if (!live.whole) throw new Error(`Flow lists more than ${LIST_SIZE} projects and none of the newest is called "${name}", so none was made on a guess.`);
  if (end - Date.now() < MAKE_MS) throw new Error(`There was not enough time left to make the project "${name}".`);
  const done = lockMaking(home);
  if (!done) throw new Error(`Another tool is making the project "${name}" right now.`);
  try {
    // Read again now that the turn is ours: another tool may have made it a moment ago.
    const again = await listProjects(page, end);
    let id = again.list.find((p) => same(p.name, name))?.id;
    if (!id) {
      // The same call Flow's own "New project" button makes (read from the Flow Plus helper's log, 2026-11-27).
      const made = answer(await run(page, end - Date.now(), flowCall, "jHPbke", ["projects/*", [null, [name]], [null, 22]], true), "jHPbke");
      id = String(made?.[0] ?? "").match(UUID)?.[0] ?? JSON.stringify(made ?? "").match(UUID)?.[0];
      if (!id) throw new Error(`Flow did not make the project "${name}".`);
      log(`Flow had no project called "${name}", so it was made for the agents.`);
    }
    agentsId = id;
    if (!(await go(page, origin, id, end, account))) throw new Error(`Flow has the project "${name}" but did not open it.`);
    return id;
  } finally {
    done();
  }
}

// One thing done with the control link to the whole browser.
async function withBrowser(port, work) {
  const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
  const browser = await link(version.webSocketDebuggerUrl);
  try {
    return await work(browser);
  } finally {
    browser.close();
  }
}
// Moves the window off the screen, and gives it a new width when one is asked for. It never comes forward by this.
const park = (port, targetId, width) =>
  withBrowser(port, async (browser) => {
    const { windowId, bounds } = await browser.send("Browser.getWindowForTarget", { targetId }, 5000);
    if (bounds.windowState && bounds.windowState !== "normal") return false;
    await browser.send("Browser.setWindowBounds", { windowId, bounds: { ...OFF_SCREEN, ...(width ? { width } : {}) } }, 5000);
    return true;
  });

// Widens the window, so Flow shows its computer layout (the one flow-mcp knows how to drive).
async function widen(port, targetId, page, screen, end) {
  if (!(await park(port, targetId, Math.max(MIN_WIDTH, Math.min(WIDE, screen || WIDE))))) return false;
  for (let i = 0; i < 20 && Date.now() < end; i++) {
    if ((await run(page, Math.min(3000, end - Date.now()), () => innerWidth).catch(() => 0)) >= MIN_WIDTH) return true;
    await sleep(150);
  }
  return false;
}

// The open pages of Flow Plus, or null when it is closed (or answers nothing at all).
const openPages = (port) =>
  fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(LOOK_MS) }).then(
    async (r) => (await r.json()).filter((t) => t.type === "page" && t.webSocketDebuggerUrl),
    () => null,
  );

// True when the agents' window (as readyAppWindow last saw it) is in the agents' project right now.
export async function inAgentProject({ port, home, name = agentProject(home) }) {
  const at = ((await openPages(port).catch(() => null)) ?? []).filter((t) => mine.has(t.id)).map((t) => new URL(t.url).pathname.replace(/^\/u\/\d+(?=\/|$)/, "").match(IN_PROJECT)?.[1]);
  return at.length > 0 && at.every((id) => id && (id === agentsId || id === savedId(home, name)));
}

// Makes the agents' window ready. Returns "closed" when the app has no agents' window yet (flow-mcp opens it on its
// next call), else the list of things it put right, in plain words (empty when the window was fine).
// idle(ms): true when nothing is working in the window (no job queued or running); ms is the time it may take.
// answering(): true while another call is being answered in the window right now (it may be opening a project
// itself), so nothing at all is done. ms: the most time all of this may take.
export async function readyAppWindow({ port, home, name = agentProject(home), idle = async () => true, answering = () => false, log = () => {}, ms = 30_000, origin = process.env.FLOWPLUS_FLOW_ORIGIN ?? "https://flow.google.com" }) {
  const end = Date.now() + ms;
  const targets = await openPages(port);
  if (!targets) return "closed";
  const did = [];
  let found = 0;
  let quiet; // asked once, and only when something can wait
  const calm = async () => (quiet ??= end - Date.now() < 3000 ? false : await Promise.resolve(idle(end - Date.now())).catch(() => false));
  try {
    for (const t of targets) {
      if (Date.now() >= end - 2000) break;
      if (!String(t.url).startsWith(`${origin}/`) && !mine.has(t.id)) continue;
      const page = await link(t.webSocketDebuggerUrl).catch(() => null);
      if (!page) continue;
      try {
        const at = await run(page, Math.min(LOOK_MS, end - Date.now()), look, MARK).catch(() => null); // a page that is loading or gone is looked at next time
        // His own Flow window and the phone page's carry no tag. A page that failed to load carries none either, so
        // the agents' window is also known by where it was last seen.
        if (!at || !(at.mine || (at.failed && mine.has(t.id)))) continue;
        found++;
        mine.add(t.id);
        if (at.shows > PEEK) await park(port, t.id).catch(() => {}); // fine under a running job: its size stays the same
        if (!at.online) continue; // nothing loads right now
        if (!at.failed && at.path.startsWith("/about")) continue; // signed out: left for him
        // On another Google account than the one Flow Plus is set to: moved there, when that account is signed in here.
        const wanted = googleAccount(home);
        let account = at.account;
        let otherAccount = false;
        if (wanted && !at.failed && at.email && !same(at.email, wanted) && Date.now() - missingAt >= MISSING_EVERY_MS) {
          const path = await run(page, Math.min(10_000, end - Date.now()), pathOf, wanted).catch(() => undefined);
          if (typeof path === "string") {
            otherAccount = true;
            account = path;
          } else if (path === null) {
            missingAt = Date.now();
            log(`The agents' window in the Flow Plus app stays on ${at.email}: ${wanted} is not signed in to Flow Plus.`);
          }
        }
        if (at.email && !otherAccount && !same(at.email, agentsEmail ?? "")) {
          agentsId = null; // a project id from another account means nothing here
          agentsEmail = at.email;
        }
        const current = at.failed ? null : (at.path.match(IN_PROJECT)?.[1] ?? null);
        const narrow = at.width < MIN_WIDTH;
        const blocked = at.blocked && Date.now() - unblockedAt > BLOCKED_EVERY_MS;
        const right = !otherAccount && Boolean(current) && (current === agentsId || current === savedId(home, name));
        if (right && !narrow && !blocked) continue;
        if (answering()) continue;
        // Outside a project no job can be working in this window. Everything else waits until nothing is: a resize or
        // a reload under a running job would break it.
        if (current && !(await calm())) continue;
        let elsewhere = false;
        if (current && !right && !otherAccount) {
          const live = await listProjects(page, end).catch(() => null);
          const here = live?.list.find((p) => p.id === current);
          if (here && same(here.name, name)) agentsId = current;
          else elsewhere = Boolean(here) || Boolean(live?.whole); // a list that is cut short or unreadable moves nothing
        }
        const widened = narrow && end - Date.now() > STEP_MS && (await widen(port, t.id, page, at.screen, end));
        if (widened) did.push("made the agents' window wide enough for Flow's computer layout");
        if (otherAccount) {
          await goAccount(page, origin, account, wanted, end);
          agentsId = null;
          agentsEmail = wanted;
          if (blocked) unblockedAt = Date.now();
          did.push(`moved from the Google account ${at.email} to ${wanted}`);
          await openProject(page, origin, name, home, end, log, account);
          did.push(`opened the project "${name}" there`);
        } else if (!current || elsewhere) {
          await openProject(page, origin, name, home, end, log, at.account);
          if (blocked) unblockedAt = Date.now();
          const was = at.failed ? "a page that did not load" : at.path.startsWith("/404") ? "Flow's project-not-found page" : "a page with no project";
          did.push(current ? `went back to the project "${name}"` : `opened the project "${name}" (the window was on ${was})`);
        } else if (blocked || widened) {
          // After a new width the page is loaded again, so Flow builds its computer layout from the start.
          if (blocked) unblockedAt = Date.now();
          await reload(page, end);
          if (blocked) did.push("reloaded the page to close a menu that was stuck open");
        }
      } finally {
        page.close();
      }
    }
  } finally {
    if (did.length) log(`The agents' window in the Flow Plus app: ${did.join("; ")}.`); // also when a later step failed
  }
  return found ? did : "closed";
}

// Closes the agents' window, so it holds no memory while nobody needs it. flow-mcp opens a new one on its next call,
// and Flow Plus quits by itself when this was its last window. free(): true when nothing is working in the window,
// asked only when there is one. Returns "closed", "busy" (left open), or "none".
export async function closeAppWindow({ port, free = async () => true, origin = process.env.FLOWPLUS_FLOW_ORIGIN ?? "https://flow.google.com" }) {
  const found = [];
  for (const t of (await openPages(port).catch(() => null)) ?? []) {
    const blank = String(t.url).endsWith(`#${MARK}`); // flow-mcp opened it, and it never got as far as Flow
    if (!blank && !mine.has(t.id) && !String(t.url).startsWith(`${origin}/`)) continue;
    const page = !blank && (await link(t.webSocketDebuggerUrl).catch(() => null));
    const at = page && (await run(page, LOOK_MS, look, MARK).catch(() => null));
    if (page) page.close();
    if (blank || at?.mine || (at?.failed && mine.has(t.id))) found.push(t.id);
  }
  if (!found.length) return "none";
  if (!(await free())) return "busy";
  await withBrowser(port, async (browser) => {
    for (const targetId of found) await browser.send("Target.closeTarget", { targetId }, 5000);
  });
  mine.clear();
  return "closed";
}
