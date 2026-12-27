// Which helper serves when two are started: the launchd job (FLOWPLUS_SERVICE) and the one the app starts. The real
// src/bridge.mjs runs against stand-ins on free ports, with its own home folder: no Chrome, no Google, no network.
// On 2026-12-21 one slow answer made the waiting job raise the Flow Plus window and quit, five times. And when the helper
// lets go of Flow Plus: on 2026-12-22 slow answers made it connect again, which reloads his open windows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { WebSocketServer } from "ws";

const BRIDGE = join(import.meta.dirname, "../src/bridge.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let home, port, children, helper, apps;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "flow-plus-standby-"));
  mkdirSync(join(home, ".flow-plus"));
  // A model list read just now, so the helper does not go online for one.
  writeFileSync(join(home, ".flow-plus/catalog.json"), JSON.stringify({ updated: Date.now(), video: [], image: [], speech: [], music: [] }));
  port = await freePort();
  children = [];
  apps = [];
  helper = null;
});
afterEach(async () => {
  for (const c of children.filter((c) => c.kill && c.exitCode === null)) {
    c.kill("SIGKILL");
    await c.done;
  }
  await helper?.stop();
  for (const app of apps) app.quit();
  rmSync(home, { recursive: true, force: true });
});

// Starts the real helper the way launchd (service) or the app's launcher does.
async function start(env = {}) {
  const [phone, cdp] = [await freePort(), await freePort()];
  const child = spawn(process.execPath, [BRIDGE], {
    env: {
      PATH: process.env.PATH, HOME: home, FLOWPLUS_HOME: join(home, ".flow-plus"), FLOWPLUS_OUT: join(home, "out"), FLOWPLUS_SOUNDS: join(home, "sounds"),
      FLOWPLUS_CHROME: "/usr/bin/false", FLOWPLUS_NO_LAUNCH: "1", FLOWPLUS_PORT: String(port), FLOWPLUS_PHONE_PORT: String(phone), FLOWPLUS_CDP_PORT: String(cdp),
      FLOWPLUS_STANDBY_MS: "100", ...env,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  child.done = new Promise((r) => child.once("exit", r));
  children.push(child);
  return child;
}
const service = (env) => start({ FLOWPLUS_SERVICE: "1", ...env });

// The other helper. `slow` is how long it takes to answer; asks lists what it was asked.
async function otherHelper(slow = 0) {
  const asks = [];
  let connections = 0;
  const server = http.createServer(async (req, res) => {
    asks.push(`${req.method} ${req.url}`);
    await sleep(typeof slow === "function" ? slow(asks.length) : slow);
    res.end('{"ok":true,"other":true}');
  });
  server.on("connection", () => connections++);
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  const stop = () => new Promise((r) => (server.close(r), server.closeAllConnections()));
  helper = { asks, stop, looks: () => connections };
  return helper;
}
// Flow Plus, as far as the helper can tell: Chrome's control port with no window open. `slow` is how long it takes to
// answer, silent: it takes the connection and never says a word (true), or refuses one kind of question (its name). lines
// counts the times the helper connected, open the connections right now. quit() leaves the open lines alone, as Chrome sometimes did.
async function flowPlus(cdp) {
  const answers = {
    "Browser.getVersion": { product: "Chrome/156.0.0.0", userAgent: "stand-in" },
    "Target.getTargetInfo": { targetInfo: { targetId: "stand-in", type: "browser", title: "", url: "", attached: true } },
    "Target.getTargets": { targetInfos: [] },
  };
  const app = { slow: 0, silent: false, lines: 0, open: 0, quit: () => server.close() };
  const server = http.createServer(async (req, res) => {
    await sleep(app.slow);
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${cdp}/devtools/browser/stand-in` }));
  });
  new WebSocketServer({ server }).on("connection", (ws) => {
    app.lines++;
    app.open++;
    ws.on("close", () => app.open--);
    ws.on("message", (data) => {
      if (app.silent === true) return;
      const { id, method, sessionId } = JSON.parse(data);
      if (app.silent === method) return ws.send(JSON.stringify({ id, sessionId, error: { code: -32000, message: "Flow Plus is closing" } }));
      ws.send(JSON.stringify({ id, sessionId, result: method === "Target.attachToBrowserTarget" ? { sessionId: `line-${id}` } : (answers[method] ?? {}) }));
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(cdp, "127.0.0.1", resolve));
  apps.push(app);
  return app;
}
const health = () => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json(), () => null);
const until = async (what, check, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const got = await check();
    if (got) return got;
  }
  assert.fail(`never happened: ${what}`);
};
const logs = () => (existsSync(join(home, ".flow-plus/bridge.log")) ? readFileSync(join(home, ".flow-plus/bridge.log"), "utf8") : "");

test("the waiting job stays put when the other helper answers slowly, once or every time", async () => {
  for (const slow of [(n) => (n === 2 ? 2000 : 0), 4000]) {
    const other = await otherHelper(slow);
    const job = await service();
    const looks = other.looks();
    await until("the job keeps looking at the port", () => {
      assert.equal(job.exitCode, null, "the job quit");
      return other.looks() > looks + 5;
    });
    await sleep(3500); // long enough for an answer that comes too late, and what the job does next
    assert.equal(job.exitCode, null, "the job quit");
    assert.ok(!other.asks.includes("POST /open"), "the job asked for the Flow Plus window");
    job.kill("SIGKILL");
    await job.done;
    await other.stop();
  }
  assert.equal(logs().match(/is in use by another helper/g).length, 2, "one line per wait");
});

test("the waiting job takes over when the other helper is really gone", async () => {
  const other = await otherHelper();
  const job = await service();
  await until("the job looks at the port", () => other.looks() > 1);
  await other.stop();
  assert.equal((await until("the job serves", health)).service, true);
  assert.equal(job.exitCode, null);
  assert.ok(!other.asks.includes("POST /open"));
});

test("a helper that comes back between two looks keeps the port", async () => {
  const first = await otherHelper();
  const job = await service({ FLOWPLUS_STANDBY_MS: "1500" });
  await until("the job looks at the port", () => first.looks() > 0);
  await first.stop();
  const second = await otherHelper();
  await until("the job looks again", () => second.looks() > 1);
  assert.equal(job.exitCode, null);
  assert.equal((await health()).other, true);
  assert.ok(![...first.asks, ...second.asks].includes("POST /open"));
});

test("a port that is taken but answers nobody is waited for, without a crash", async () => {
  // Bound and not listening: connections are refused, and starting there fails. The same as a helper that is quicker.
  const holder = spawn("python3", ["-c", `import socket,time\ns=socket.socket()\ns.bind(("127.0.0.1",${port}))\nprint("held",flush=True)\ntime.sleep(120)`], { stdio: ["ignore", "pipe", "inherit"] });
  holder.done = new Promise((r) => holder.once("exit", r));
  children.push(holder);
  await new Promise((r) => holder.stdout.once("data", r));
  const job = await service();
  await until("the job says it waits", () => logs().includes("is in use by another helper"));
  await sleep(500);
  assert.equal(job.exitCode, null, "the job crashed");
  holder.kill("SIGKILL");
  assert.equal((await until("the job serves", health)).service, true);
});

test("the app's own helper leaves the port to the launchd job, and serves when that job never comes", async () => {
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(join(home, "Library/LaunchAgents/com.flowplus.app.plist"), "");
  const app = await start({ FLOWPLUS_YIELD_MS: "60000" });
  await sleep(1500);
  await service();
  assert.equal(await app.done, 0);
  assert.equal((await until("the job serves", health)).service, true);
  children[1].kill("SIGKILL");
  await children[1].done;
  const alone = await start({ FLOWPLUS_YIELD_MS: "1000" });
  assert.equal((await until("the app's helper serves", health)).service, false);
  assert.equal(alone.exitCode, null);
});

test("a second start by hand still opens the window of the helper that runs", async () => {
  const other = await otherHelper();
  const again = await start({ FLOWPLUS_NO_LAUNCH: "" });
  assert.equal(await again.done, 0);
  assert.ok(other.asks.includes("POST /open"));
});

test("a log past its size starts over in a file only he can read, and the old one is kept", async () => {
  const dir = join(home, ".flow-plus");
  writeFileSync(join(dir, "bridge.log"), "an old line\n".repeat(100), { mode: 0o644 });
  await service({ FLOWPLUS_LOG_MAX: "1000" });
  await until("the helper is up", () => logs().includes("helper up"));
  assert.ok(!logs().includes("an old line"));
  const old = readdirSync(dir).filter((f) => /^bridge-.+\.log$/.test(f));
  assert.equal(old.length, 1);
  assert.equal(readFileSync(join(dir, old[0]), "utf8"), "an old line\n".repeat(100));
  for (const f of ["bridge.log", old[0]]) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
});

test("Flow Plus that answers slowly stays connected, and one that quits is let go", async () => {
  const cdp = await freePort();
  const connected = () => (logs().match(/bridge ready/g) ?? []).length;
  const app = await flowPlus(cdp);
  await service({ FLOWPLUS_CDP_PORT: String(cdp), FLOWPLUS_LOOK_MS: "100" });
  await until("the helper connects", () => connected() === 1);
  app.slow = 4000; // a busy Mac
  await sleep(5000);
  assert.ok(!logs().includes("Flow Plus closed"), "the helper let go of an open app");
  assert.equal(app.lines, 1, "the helper connected again");
  app.quit();
  await until("the helper sees that the app is gone", () => logs().includes("Flow Plus closed"));
  await flowPlus(cdp);
  await until("the helper connects to the app that opened again", () => connected() === 2);
});

test("a clip list cut off halfway is kept, and a save never leaves a half-written one", async () => {
  const dir = join(home, ".flow-plus");
  const cut = '[{"mediaId":"old","prompt":"a clean black car","file":"/tmp/old.mp4"},{"mediaId":"pa';
  writeFileSync(join(dir, "jobs.json"), cut);
  const first = await service();
  await until("the helper is up", () => logs().includes("helper up"));
  const kept = readdirSync(dir).filter((f) => /^jobs-damaged-.+\.json$/.test(f));
  assert.equal(kept.length, 1, "the damaged list was not kept");
  assert.equal(readFileSync(join(dir, kept[0]), "utf8"), cut);
  first.kill("SIGKILL");
  await first.done;
  // A picture that was being made is marked failed at the next start, which saves the list. The old file, still reachable
  // under a second name, must be whole: writing into it is what loses the list when the disk is full.
  const list = JSON.stringify([{ mediaId: "p", type: "image", status: "running", createdAt: Date.now() }]);
  writeFileSync(join(dir, "jobs.json"), list);
  linkSync(join(dir, "jobs.json"), join(dir, "same-file"));
  await service();
  await until("the list is saved", () => JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"))[0].status === "failed");
  assert.equal(readFileSync(join(dir, "same-file"), "utf8"), list, "the list was written over in place");
  assert.equal(readdirSync(dir).filter((f) => /^jobs-damaged-/.test(f)).length, 1, "a good list was put aside");
});

test("Flow Plus that is too busy to connect, or quits meanwhile, is tried again and does not stop the helper", async () => {
  const cdp = await freePort();
  const app = await flowPlus(cdp);
  app.silent = true;
  const job = await service({ FLOWPLUS_CDP_PORT: String(cdp), FLOWPLUS_LOOK_MS: "100", FLOWPLUS_CONNECT_MS: "1000" });
  await until("the helper tries again", () => {
    assert.equal(job.exitCode, null, "the helper stopped");
    return app.lines >= 2;
  });
  assert.equal((await until("the helper still answers", health)).ok, true);
  app.silent = "Target.setDiscoverTargets"; // connected, and then a step of the setup fails (newtab.mjs)
  const lines = app.lines;
  await until("the helper tries again", () => {
    assert.equal(job.exitCode, null, "the helper stopped");
    return app.lines >= lines + 3;
  });
  assert.ok(app.open <= 1, `${app.open} connections are open at once`);
  app.silent = false;
  await until("the helper connects", () => logs().includes("bridge ready"));
  assert.equal(app.open, 1);
});
