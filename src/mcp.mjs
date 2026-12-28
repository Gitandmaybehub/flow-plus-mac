#!/usr/bin/env node
// Flow Plus MCP: the one door AI agents use to make pictures, videos, voice and music. Your MCP client starts this file
// and keeps it running. The work happens in two helper programs this file starts and watches:
//  - tools.mjs: the direct tools (the newest outside models on a paid key, the Mac upscaler).
//  - flow-mcp (optional, built via `npm run setup:mcp`): Google Flow in the hidden Flow robot (app/flow-robot-chrome: no
//    window, no Dock icon, never steals your Flow Plus window). Google's models (Veo, Omni, Nano Banana) spend Flow
//    credits, so every scene is capped at 0 credits unless the agent passes a price the user approved. Everything lands
//    in the agents' Flow project. While the robot is signed out, the same tools run inside the Flow Plus Mac app instead
//    (see pickFlow), in a window of their own that is put back in the agents' Flow project before each call (see readyApp).
// An edit to Flow Plus reaches the agents by itself. When a helper's code changes on disk, this file waits until that
// helper has nothing running, starts the new code, and notifies the MCP client that the tool list changed. Broken new
// code never takes the direct tools down: the old helper keeps answering until a new one starts cleanly. A new model list
// (catalog.json) is announced the same way. When this file itself changes, it stops once nothing is running so the MCP
// client starts the new one on the next call. What happened and when: ~/.flow-plus/mcp.log.

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { agentProject, closeAppWindow, inAgentProject, readyAppWindow } from "./flowapp.mjs";
import { googleAccount } from "./account.mjs";

const SRC = import.meta.dirname;
// This file and the code it loads itself. An edit to either is picked up by stopping (see "leave" below), not by
// swapping a helper.
const FRONT = [import.meta.filename, join(SRC, "flowapp.mjs")];
const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
const JOBS = join(HOME, "agent-jobs");
const OUT = process.env.FLOWPLUS_OUT ?? join(homedir(), "Movies", "Flow Plus");
const FLOW_MCP = process.env.FLOWPLUS_FLOW_MCP ?? [join(SRC, "..", "engine", "flow-mcp", "dist", "index.js"), join(homedir(), "flow-mcp", "dist", "index.js")].find((p) => existsSync(p)) ?? join(SRC, "..", "engine", "flow-mcp", "dist", "index.js");
const ROBOT = process.env.FLOWPLUS_ROBOT ?? join(SRC, "..", "app", "flow-robot-chrome");
const CHECK_MS = Number(process.env.FLOWPLUS_WATCH_MS ?? 3000); // how often the code on disk is looked at
const SETTLE_MS = Number(process.env.FLOWPLUS_SETTLE_MS ?? 4000); // a save or a build has to be quiet this long first
const RETRY_MS = Number(process.env.FLOWPLUS_RETRY_MS ?? 30_000); // a helper that is down is started again this often
const LEAVE_CHECK_MS = 10_000; // after the MCP client hangs up: how often "is everything done?" is asked
const LEAVE_MAX_MS = 2 * 60 * 60_000; // ...and when to stop anyway (a paused Flow job line never finishes)
const CALL_MS = 115_000; // stay inside an MCP client's two-minute call limit
const ROUTE_MS = Number(process.env.FLOWPLUS_ROUTE_MS ?? 5 * 60_000); // how often "is the Flow robot signed in?" is asked
const ROBOT_REST_MS = Number(process.env.FLOWPLUS_ROBOT_REST_MS ?? 6 * 60 * 60_000); // how long a robot on another Google account is left asleep
const PICK_MS = 40_000; // the most that question may hold a call up
const APP_IDLE_MS = Number(process.env.FLOWPLUS_APP_IDLE_MS ?? 10 * 60_000); // the agents' window in the app closes after this long without a call

const fail = (msg) => ({ content: [{ type: "text", text: msg }], isError: true });
const log = (msg) => {
  try {
    mkdirSync(HOME, { recursive: true });
    appendFileSync(join(HOME, "mcp.log"), `${new Date().toISOString()} ${msg}\n`);
  } catch {}
};
const codeIn = (dir) => {
  try {
    return readdirSync(dir).filter((f) => /\.m?js$/.test(f)).map((f) => join(dir, f));
  } catch {
    return [];
  }
};
// A fingerprint of some files: it changes when any of them is saved, added or removed.
const stamp = (files) =>
  files.map((f) => {
    try {
      const s = statSync(f);
      return `${f}:${s.mtimeMs}:${s.size}`;
    } catch {
      return `${f}:gone`;
    }
  }).join("|");

// ---- Google Flow tools: how they read to an agent --------------------------------------------------------------------
const FLOW_NOTE = "[Google Flow, in the background: the hidden robot browser, or the Flow Plus app while the robot is signed out] ";
// flow-mcp's own cap is 25 credits a scene; here a scene without one gets 0, so only free work runs on its own and
// anything Flow quotes above 0 is skipped with its price, for the agent to ask the user about first.
const FREE_ONLY =
  "Default 0 here (free only): Flow skips the scene, spending nothing, when its quote is higher, and the job reports the price. Pass a higher cap only after the user approves that price.";
const GUIDE = "Write exactly what the user described, in plain sentences, and add no ideas of your own: prompt_guide (free) has one short page on it and on the best model. "; // tools.mjs has the same words
// Words people use for each job, so an agent searching its tools by task finds the right one.
const FLOW_WORDS = {
  flow_generate: "AI video and image generation with Google Veo, Omni and Nano Banana (text to video, image to video, make a picture). " + GUIDE,
  flow_edit: "Edit a video with AI: restyle, relight, change the weather or background. ",
  flow_continue: "Extend a video: continue a clip from its last frame. ",
  flow_narrate: "Voice over, narration, text to speech in a Flow voice. ",
  flow_assemble: "Edit a video together: join, stitch and trim clips, add music and voice over. ",
  flow_agent_images: "Many AI pictures at once: storyboard images. " + GUIDE,
  flow_chat: "Chat with the Gemini assistant inside Google Flow (deep thinking): plan a video, ask which model fits and what it costs, improve a prompt. ",
};
// flow-mcp's own text names the models and prices of a past menu. list_models (tools.mjs) keeps today's.
const PAST_PRICES = /\(approx\. per video:[^)]*\)/;
// flow-mcp says Veo clips are always 8 seconds. Flow makes them 4, 6 or 8, and two sent without a length came out at 4.
const CLIP_LENGTH = "Clip length in seconds: 4, 6 or 8 on Veo 3.1 Lite, 4 to 10 on Omni. Set it every time: left out, Flow keeps the last length used.";
const flowTool = (t) => {
  const { max_credits: cap, duration, model } = t.inputSchema?.properties?.scenes?.items?.properties ?? {};
  if (cap) Object.assign(cap, { default: 0, description: FREE_ONLY });
  if (duration) duration.description = CLIP_LENGTH;
  if (t.name === "flow_generate" && model) model.description = "Model label from Flow's menu, e.g. 'Nano Banana 3' for images. Omit to pick the newest available numbered Nano Banana for images, or keep the current video model. Google's models only: generate_video and generate_image make the outside ones.";
  return { ...t, description: FLOW_NOTE + (FLOW_WORDS[t.name] ?? "") + (t.description ?? "").replace(PAST_PRICES, "(pictures and the Lower Priority Veo are 0; list_models has today's models and prices)") };
};

// ---- the helpers ----------------------------------------------------------------------------------------------------
// client: the running helper as { mcp, pid, inFlight, tools, stamp } (null while it is down). tools: its last tool list,
// kept while it is down. stamp: the fingerprint of its code on disk now; the running helper carries the one it started
// from, so "the code changed" is simply the two being different. busy: calls from the MCP client being answered. gate:
// set while a swap is being decided or done, so no new call starts in the middle of one.
const direct = {
  label: "The Flow Plus tools",
  file: join(SRC, "tools.mjs"),
  env: {},
  code: () => [...codeIn(SRC).filter((f) => !FRONT.includes(f)), join(HOME, "config.json")],
  tool: (t) => t,
  // Pictures, sounds and upscales are made inside the helper, so it has to finish them before it is swapped.
  idle: () => !makingSomething(direct.client?.pid),
  keepOld: true, // the old helper answers until the new one is up
  client: null, tools: [], stamp: "", changedAt: 0, triedAt: 0, busy: 0, gate: null, starting: null,
};
// A Flow job line lives inside its helper: true when every job queued on it is done (or the helper is not running).
async function lineIdle(helper) {
  if (!helper.client) return true;
  try {
    const res = await helper.client.mcp.callTool({ name: "flow_wait", arguments: { timeout_seconds: 5 } }, undefined, { timeout: 30_000 });
    return JSON.parse(res.content?.[0]?.text ?? "{}").finished === true;
  } catch {
    return false;
  }
}
const FLOW_OUT = process.env.FLOWPLUS_FLOW_OUT ?? join(OUT, "Google Flow");
const flow = {
  label: "The Google Flow tools",
  file: FLOW_MCP,
  env: {
    FLOW_MCP_CHROME: ROBOT,
    FLOW_MCP_CDP_PORT: process.env.FLOWPLUS_CDP_PORT ?? "9335",
    // the same job line as any other flow-mcp copy (old chats still run some), so one process drives the robot
    FLOW_MCP_PORT: process.env.FLOWPLUS_FLOW_PANEL_PORT ?? "8788",
    FLOW_MCP_OUTPUT: FLOW_OUT,
  },
  code: () => [...codeIn(dirname(FLOW_MCP)), join(HOME, "config.json")], // a new googleAccount restarts it (when idle)
  tool: flowTool,
  idle: () => lineIdle(flow), // swap it only when every queued Flow job is done
  keepOld: false, // two copies cannot both own the job line
  client: null, tools: [], stamp: "", changedAt: 0, triedAt: 0, busy: 0, gate: null, starting: null,
};
// The same Google Flow tools inside the Flow Plus Mac app: its own Google sign-in, a background window of its own (never
// your Flow window), its own job line. Only started when the robot cannot be used.
// It also gets a home folder of its own. flow-mcp keeps one job line pass (token) per home folder, so two lines sharing
// a home lock each other's callers out with "Missing or wrong token" (seen live 2026-11-27). The cast of characters
// and the voice key stay shared with the robot's home through links.
const FLOW_HOME = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
const APP_HOME = join(HOME, "flow-app");
const app = {
  label: "The Google Flow tools (in the Flow Plus app)",
  file: FLOW_MCP,
  env: {
    FLOW_MCP_HOME: APP_HOME,
    FLOW_MCP_SHARED_APP: "Flow Plus",
    FLOW_MCP_SHARED_OPEN: `http://127.0.0.1:${process.env.FLOWPLUS_PORT ?? 8905}/open-for-agents`, // starts it with no window on your screen
    FLOW_MCP_CDP_PORT: process.env.FLOWPLUS_APP_CDP_PORT ?? "9346",
    FLOW_MCP_PORT: process.env.FLOWPLUS_APP_PANEL_PORT ?? "18788",
    FLOW_MCP_OUTPUT: FLOW_OUT,
  },
  code: () => [...codeIn(dirname(FLOW_MCP)), join(HOME, "config.json")],
  tool: flowTool,
  idle: () => lineIdle(app),
  keepOld: false,
  lazy: true, // never started just because it is down
  prepare: () => {
    mkdirSync(APP_HOME, { recursive: true });
    for (const shared of ["characters.json", "gemini-key"]) {
      try {
        lstatSync(join(APP_HOME, shared));
      } catch {
        symlinkSync(join(FLOW_HOME, shared), join(APP_HOME, shared));
      }
    }
  },
  client: null, tools: [], stamp: "", changedAt: 0, triedAt: 0, busy: 0, gate: null, starting: null,
};
const helpers = [direct, flow, app];

// flow-mcp keeps its job line in jobs.json and carries on with it when it starts again after a crash or a restart. The
// app's line is only started when a call needs it, so a line with work left in it is started here.
let leftLook = { at: "", left: false };
function workLeft(helper) {
  if (helper !== app) return false;
  const file = join(APP_HOME, "jobs.json");
  const at = stamp([file]);
  if (at !== leftLook.at) {
    let left = false;
    try {
      const { savedAt, jobs } = JSON.parse(readFileSync(file, "utf8"));
      left = Date.now() - Date.parse(savedAt) < 24 * 60 * 60_000 && jobs.some((j) => j.status === "queued" || j.status === "running");
    } catch {}
    leftLook = { at, left };
  }
  return leftLook.left;
}

// True while the helper with this process id is still making a picture, sound or upscale (tools.mjs writes its id into
// each such job).
function makingSomething(pid) {
  if (!pid) return false;
  const since = Date.now() - 60 * 60_000; // nothing runs longer than this
  try {
    return readdirSync(JOBS).some((f) => {
      if (!f.endsWith(".json")) return false;
      try {
        const file = join(JOBS, f);
        if (statSync(file).mtimeMs < since) return false;
        const job = JSON.parse(readFileSync(file, "utf8"));
        return job.status === "running" && job.pid === pid;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// Starts a helper and reads its tool list. Throws with the helper's own last words when it does not start.
async function start(helper) {
  if (!existsSync(helper.file)) {
    const hint = helper === direct ? "" : " Run `npm run setup:mcp` to install the optional Google Flow MCP engine.";
    throw new Error(`${helper.file} is missing.${hint}`);
  }
  const from = helper.stamp; // the code it starts from
  helper.prepare?.();
  const client = new Client({ name: "flow-plus", version: "0.3.0" });
  // The Google Flow lines open Flow on the Google account Flow Plus is set to (account.mjs), read at each start.
  const account = helper === direct ? {} : { FLOW_MCP_ACCOUNT: googleAccount(HOME) };
  const project = helper === app ? { FLOW_MCP_PROJECT: agentProject(HOME) } : {}; // the only project its window opens
  const transport = new StdioClientTransport({ command: process.execPath, args: [helper.file], env: { ...process.env, ...helper.env, ...account, ...project }, stderr: "pipe" });
  let said = "";
  transport.stderr?.on("data", (d) => (said = (said + d).slice(-800))); // also keeps the pipe from filling up
  try {
    await client.connect(transport, { timeout: 30_000 });
    const tools = (await client.listTools(undefined, { timeout: 30_000 })).tools.map(helper.tool);
    return { mcp: client, pid: transport.pid, inFlight: 0, tools, stamp: from };
  } catch (e) {
    await client.close().catch(() => {});
    throw new Error(said.trim().split("\n").slice(-3).join(" ").slice(0, 400) || e.message);
  }
}

// Makes a started helper the one that answers. Returns the one it replaced, for the caller to retire.
function use(helper, run) {
  const old = helper.client;
  helper.client = run;
  helper.tools = run.tools;
  helper.error = null;
  run.mcp.onclose = () => {
    if (helper.client === run) helper.client = null; // it stopped by itself: check() or the next call starts it again
  };
  return old;
}

// Closes a replaced helper once its calls and its jobs are done.
async function retire(old) {
  const giveUp = Date.now() + 20 * 60_000;
  while ((old.inFlight || makingSomething(old.pid)) && Date.now() < giveUp) await new Promise((r) => setTimeout(r, 500));
  await old.mcp.close().catch(() => {});
}

// Starts a helper that is down. One start at a time per helper, however many calls arrive together.
function ensure(helper) {
  if (helper.client) return Promise.resolve();
  helper.triedAt = Date.now();
  helper.starting ??= start(helper)
    .then((run) => {
      const old = use(helper, run);
      if (old) retire(old);
      announce();
    })
    .catch((e) => {
      if (e.message !== helper.error) log(`${helper.label} did not start: ${e.message}`);
      helper.error = e.message;
      throw e;
    })
    .finally(() => (helper.starting = null));
  return helper.starting;
}

// Swaps in the code that is on disk now. Only called inside whileQuiet(), so no call is being answered.
async function reload(helper) {
  await helper.starting?.catch(() => {});
  try {
    if (!helper.keepOld) {
      const old = helper.client;
      helper.client = null;
      await old?.mcp.close().catch(() => {});
    }
    const old = use(helper, await start(helper));
    if (old) retire(old);
    log(`${helper.label}: new code loaded (${helper.tools.length} tools).`);
  } catch (e) {
    helper.failedStamp = helper.stamp; // not tried again until the code changes once more
    helper.error = e.message;
    log(`${helper.label}: the new code did not start, ${helper.client ? "so the old code keeps running" : "so they are down until it is tried again"}. ${e.message}`);
  }
  announce();
}

// Runs `work` with new calls to these helpers held back, so nothing can start between "nothing is running" and a swap
// or a stop. Does nothing when a call is being answered right now: the next check tries again.
async function whileQuiet(list, work) {
  if (list.some((h) => h.busy || h.gate)) return;
  let open;
  const gate = new Promise((r) => (open = r));
  for (const h of list) h.gate = gate;
  try {
    await work();
  } finally {
    for (const h of list) h.gate = null;
    open();
  }
}

// ---- watching the code on disk --------------------------------------------------------------------------------------
const LISTS = [join(HOME, "catalog.json")]; // changes the words in the tool list, not the code
let listStamp = stamp(LISTS);
const selfStamp = stamp(FRONT);
let leaving = 0; // when the MCP client hung up or this file changed: stop once nothing is running
let leaveTried = 0;
let checking = false;
const leave = (why) => {
  if (leaving) return;
  leaving = Date.now();
  log(why);
};

async function check() {
  if (checking) return;
  checking = true;
  try {
    for (const helper of helpers) {
      const now = stamp(helper.code());
      if (now !== helper.stamp) Object.assign(helper, { stamp: now, changedAt: Date.now() });
      if (leaving) continue;
      if (!helper.client) {
        const left = workLeft(helper);
        if ((!helper.lazy || left) && !helper.starting && Date.now() - helper.triedAt >= RETRY_MS) {
          if (left) {
            log(`${helper.label} stopped with work left: started again to finish it.`);
            helper.usedAt = Date.now(); // its window closes later, like after any call
          }
          ensure(helper).catch(() => {});
        }
        continue;
      }
      if (helper.client.stamp === helper.stamp || helper.stamp === helper.failedStamp || Date.now() - helper.changedAt < SETTLE_MS) continue;
      await whileQuiet([helper], async () => {
        if (await helper.idle()) await reload(helper);
      });
    }
    const lists = stamp(LISTS);
    if (lists !== listStamp) {
      if (direct.client) direct.tools = direct.client.tools = (await direct.client.mcp.listTools()).tools.map(direct.tool);
      listStamp = lists; // only once the new list was read: a failed read is tried again
      announce();
    }
    if (app.usedAt && !leaving && Date.now() - app.usedAt > APP_IDLE_MS) await closeApp();
    if (stamp(FRONT) !== selfStamp) leave("The agent tools' own code changed (mcp.mjs or flowapp.mjs): stopping once nothing is running, so the MCP client starts the new one.");
    if (leaving && Date.now() - leaveTried >= LEAVE_CHECK_MS) {
      leaveTried = Date.now();
      const late = Date.now() - leaving > LEAVE_MAX_MS;
      await whileQuiet(helpers, async () => {
        if (late || (direct.idle() && (await flow.idle()) && (await app.idle()))) await stop();
      });
    }
  } catch (e) {
    log(`check failed: ${e?.message ?? e}`);
  } finally {
    checking = false;
  }
}

async function stop() {
  await Promise.allSettled(helpers.map((h) => h.client?.mcp.close()));
  if (app.usedAt) await closeAppWindow({ port: app.env.FLOW_MCP_CDP_PORT, free: appLineClosed }).catch(() => {});
  process.exit(0);
}

// ---- answering the MCP client ---------------------------------------------------------------------------------------
const server = new Server({ name: "flow-plus", version: "0.3.0" }, { capabilities: { tools: { listChanged: true } } });
const announce = () => server.sendToolListChanged().catch(() => {}); // MCP client reads the list again

// until: when the answer has to be back, so a call that waited on something first still ends inside the MCP client's limit
// (a call the client gave up on gets sent again, and a paid scene must never be queued twice).
async function call(helper, name, args, extra, until = Date.now() + CALL_MS) {
  const run = helper.client;
  if (!run) throw new Error(`${helper.label} stopped. Call again.`);
  run.inFlight++;
  try {
    return await run.mcp.callTool({ name, arguments: args }, undefined, { timeout: Math.max(5_000, until - Date.now()), signal: extra?.signal });
  } finally {
    run.inFlight--;
  }
}

// Runs `work` as a call this helper is answering: it waits out a swap (a few seconds at most) and no swap starts under it.
async function hold(helper, work) {
  while (helper.gate) await helper.gate;
  helper.busy++;
  helper.usedAt = Date.now();
  try {
    return await work();
  } finally {
    helper.busy--;
    helper.usedAt = Date.now();
  }
}

// flow-mcp hands its jobs to whichever copy started first; when that copy is gone its calls fail with "fetch failed".
// A fresh child then takes over the job line. Only calls that change nothing are repeated by themselves.
async function callFlow(helper, name, args, extra, until) {
  const res = await call(helper, name, args, extra, until);
  if (!res.isError || !/fetch failed|ECONNREFUSED/.test(JSON.stringify(res.content))) return res;
  const old = helper.client;
  helper.client = null;
  await old?.mcp.close().catch(() => {});
  try {
    await ensure(helper);
  } catch {
    return res;
  }
  if (helper.tools.find((t) => t.name === name)?.annotations?.readOnlyHint) return call(helper, name, args, extra, until);
  return fail(
    `The Flow job line restarted during ${name}, so it may not have run. Look at flow_status first. Jobs that were in line are still there and carry on by themselves, and ` +
      `${name === "flow_generate" ? "sending the same scene again picks up the one that was cut off, so it is not paid for twice." : `flow_assets shows what is already made. Call ${name} again only if it is missing.`}`,
  );
}

// ---- which Google sign-in the Flow tools use ------------------------------------------------------------------------
// The hidden robot first. While it is signed out (or does not answer), the same tools run inside the Flow Plus Mac app,
// which keeps its own Google sign-in. Asked again every ROUTE_MS, and never switched while the line in use still has a
// job queued: a job id belongs to the line that made it. When the app is not signed in either the robot answers, so the
// agent gets its sign-in hint.
// The robot is also passed over while it is on another Google account than the one Flow Plus is set to (account.mjs)
// and the app is signed in: the app moves its own window to that account.
// Nothing runs on the wrong account by accident (2026-12-21: a slow start of the app sent calls to the robot's account,
// with other credits and other projects). The last good line is remembered on disk, so a fresh start begins there. An
// app that has not answered yet is still opening, so calls are told to come again. Only when it is really signed out does
// the robot stand in on its own account, and then every answer names that account.
const ROUTE_FILE = join(HOME, "flow-route.json");
const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const lastRoute = () => {
  try {
    return JSON.parse(readFileSync(ROUTE_FILE, "utf8"));
  } catch {
    return {};
  }
};
let via = lastRoute().via === "app" && same(lastRoute().account, googleAccount(HOME)) ? app : flow;
if (via === app) app.usedAt = Date.now(); // a window left open by the last run closes too, when nobody needs it
let viaUntil = 0;
let looked = false; // a look finished since this file started
let opening = true; // the robot does not fit, and the app has not said whether it does
let appSilent = 0; // looks in a row the app gave no answer to
let appAskAfter = 0; // the app was not signed in either: it is not opened again on every look
let robotRest = { wanted: "", until: 0 }; // the robot said it is on another account: not asked again until then
let picking = null;
const accountOf = new Map(); // the Google account each line said it is on
// The line's flow_status ({ signedIn, account, ... }), or undefined when it could not be asked in `ms`
const flowState = (helper, ms) =>
  hold(helper, async () => {
    await ensure(helper);
    const res = await callFlow(helper, "flow_status", { detailed: false }, undefined, Date.now() + ms);
    return JSON.parse(res.content?.[0]?.text ?? "{}").flow;
  }).catch(() => undefined);
// Signed in, on the set account. A line that does not say its account is taken as it is.
const fits = (state) => {
  const wanted = googleAccount(HOME).toLowerCase();
  return state?.signedIn === true && (!wanted || !state.account || String(state.account).toLowerCase() === wanted);
};
// True when no call is being answered on this line and no job is queued on it. The call that started a look is still
// being answered by the app while the look goes on behind it, so there a quiet moment is waited for.
async function quiet(line) {
  for (const end = Date.now() + (looked && line === app ? 60_000 : 0); ; await new Promise((r) => setTimeout(r, Math.min(ROUTE_MS, 1000)))) {
    if (!line.busy && (await line.idle()) && !line.busy) return true;
    if (Date.now() >= end) return false;
  }
}
async function decide() {
  const soon = () => {
    viaUntil = Date.now() + Math.min(ROUTE_MS, 30_000);
    return via;
  };
  const askApp = Date.now() >= appAskAfter;
  // While the app is the line in use both are asked at once, so a slow robot holds nothing up.
  const early = via === app && askApp ? flowState(app, 30_000) : null;
  // Asking the robot starts its browser (about 1 GB). On another account it is of no use while the app answers, and only
  // someone signing it in changes that. With the app closed, silent or signed out it is asked like before.
  const wanted = googleAccount(HOME);
  const rests = early && same(robotRest.wanted, wanted) && Date.now() < robotRest.until && (await early)?.signedIn === true;
  const robot = rests ? null : await flowState(flow, 15_000);
  if (robot) {
    accountOf.set(flow, robot.account);
    robotRest = { wanted, until: robot.signedIn === true && !fits(robot) ? Date.now() + ROBOT_REST_MS : 0 };
  }
  let next = flow;
  if (!fits(robot) && askApp) {
    const state = await (early ?? flowState(app, 30_000));
    appSilent = state ? 0 : appSilent + 1;
    if (!state && appSilent < 3) return soon(); // no answer says nothing about its sign-in
    if (state?.signedIn === true) {
      next = app;
      accountOf.set(app, state.account);
    } else {
      appSilent = 0;
      appAskAfter = Date.now() + 3 * ROUTE_MS;
    }
  }
  opening = false;
  // A call being answered on this line, or a job still queued on it: stay, and look again soon.
  if (next !== via && !(await quiet(via))) return soon();
  if (next !== via) log(next === app ? "The Flow robot is signed out, not answering, or on another Google account: the Google Flow tools now run in the Flow Plus app." : "The Google Flow tools are back on the Flow robot.");
  via = next;
  viaUntil = Date.now() + (via === app ? 6 : 1) * ROUTE_MS; // the robot's account only changes when someone signs it in
  looked = true;
  try {
    mkdirSync(HOME, { recursive: true });
    const part = `${ROUTE_FILE}.${process.pid}.part`;
    try {
      writeFileSync(part, JSON.stringify({ via: via === app ? "app" : "robot", account: googleAccount(HOME), at: new Date().toISOString() }));
      renameSync(part, ROUTE_FILE);
    } finally {
      rmSync(part, { force: true });
    }
  } catch {}
  if (via === flow && app.client)
    whileQuiet([app], async () => {
      if (!(await app.idle())) return;
      const old = app.client;
      app.client = null;
      await old?.mcp.close().catch(() => {});
      app.usedAt = 1; // the next check() closes its window
    });
  return via;
}
// The line to use now. A look that takes longer than PICK_MS (the app is still opening) goes on in the background and
// the call is answered by the line in use.
function pickFlow() {
  if (Date.now() < viaUntil) return Promise.resolve(via);
  picking ??= decide()
    .catch(() => via)
    .finally(() => (picking = null));
  if (looked && via === app) return Promise.resolve(app); // it worked last time: this look goes on behind the call
  return Promise.race([picking, new Promise((r) => setTimeout(() => r(via), PICK_MS).unref())]);
}
// flow_status answered by the app says so, so an agent is not surprised by the other job line. flow-mcp's playbook also
// lists a past menu's models and prices, with prompt tips today's models punish (words in quotes get printed on the
// picture): what it says about running jobs stays, and list_models and prompt_guide answer the rest.
const flowStatus = (res, inApp) => {
  if (res.isError) return res;
  try {
    const status = JSON.parse(res.content[0].text);
    if (status.playbook) {
      const { models, prompt_order, prompt_rules, ...running } = status.playbook;
      status.playbook = { prompts: "Write exactly what the user described, with no ideas of your own. prompt_guide (free) has one short page on it.", models: "list_models has today's models and prices.", ...running };
    }
    const via = inApp ? { via: "The Flow Plus app's own Google sign-in, in the background (the hidden robot is signed out, not answering, or on another Google account). Everything works the same." } : {};
    return { ...res, content: [{ type: "text", text: JSON.stringify({ ...via, ...status }, null, 2) }, ...res.content.slice(1)] };
  } catch {
    return res;
  }
};

// The app's window can fall out of its Flow project (Flow's "project not found" page after a short internet drop) or
// sit in Flow's phone layout with a menu stuck open, and flow-mcp does not put either right by itself. Before a call
// that works in the page, the window is made ready (flowapp.mjs). A call that would then still run outside the agents'
// project is not sent (2026-12-22: on a busy Mac the window was left in your newest project).
const NO_PAGE = new Set(["flow_cancel", "flow_techniques", "flow_voices", "flow_narrate", "flow_assemble"]);
// True when nothing is working in the app's window: no call being answered, no job queued or running, and no slow
// call (a character edit, an upscaled download) still going after it handed back a task id.
async function appWindowFree(ms = 20_000) {
  const run = app.client;
  if (!run || run.inFlight) return false;
  const res = await run.mcp.callTool({ name: "flow_status", arguments: { detailed: false } }, undefined, { timeout: Math.max(2_000, Math.min(20_000, ms - 2_000)) });
  const s = JSON.parse(res.content?.[0]?.text ?? "{}");
  const going = (list) => list.some((x) => x.status === "queued" || x.status === "running");
  return !res.isError && Array.isArray(s.jobs) && !going(s.jobs) && !going(s.slow_calls ?? []);
}
// Calls being answered on the app's line right now that may move its page (the first call after a start opens a
// project by itself). flow_wait only waits, so it never holds a look back: with two agents waiting at once there is
// nearly always one in the air.
let appMoving = 0;
let readying = Promise.resolve(); // one look at a time, however many calls arrive together
function readyApp(name, until) {
  if (NO_PAGE.has(name)) return Promise.resolve();
  const next = readying.then(() => makeReady(name, until));
  readying = next.catch(() => {});
  // A call never waits for its turn past the time it needs for itself.
  let timer;
  const late = new Promise((done) => (timer = setTimeout(done, Math.max(0, until - 50_000 - Date.now()))));
  return Promise.race([next, late]).finally(() => clearTimeout(timer));
}
async function makeReady(name, until) {
  // flow_wait is asked over and over while a batch runs: it only brings the window back into a project, so the jobs
  // still in line do not all fail, and it never opens the app.
  const waiting = name === "flow_wait";
  // The call itself keeps the last 50 seconds (flow-mcp answers inside 45), so getting ready can never make the MCP client
  // give up on a call and send it again.
  const last = until - 50_000;
  const ready = () => {
    const ms = Math.min(30_000, last - Date.now());
    if (ms < 4_000) return "late";
    return readyAppWindow({ port: app.env.FLOW_MCP_CDP_PORT, home: HOME, idle: waiting ? async () => false : appWindowFree, answering: () => appMoving > 0, log, ms });
  };
  try {
    if ((await ready()) !== "closed" || waiting || last - Date.now() < 10_000) return;
    // No agents' window yet (the app was closed since the last call): flow-mcp opens one, then it is looked at.
    await callFlow(app, "flow_status", { detailed: false }, undefined, last);
    await ready();
  } catch (e) {
    log(`The agents' window in the Flow Plus app could not be made ready: ${e?.message ?? e}`);
  }
}

// The agents' window in the app closes when nobody has used it for a while. Without this file's own helper on that job
// line, another tool may be the one using the window (for example, a separate script using the bundled skill on the same line).
const appLineClosed = () => fetch(`http://127.0.0.1:${app.env.FLOW_MCP_PORT}/health`, { signal: AbortSignal.timeout(1500) }).then(() => false, () => true);
async function closeApp() {
  let done = "busy";
  await whileQuiet([app], async () => {
    done = await closeAppWindow({ port: app.env.FLOW_MCP_CDP_PORT, free: () => (app.client ? appWindowFree() : appLineClosed()) }).catch(() => "busy");
  });
  app.usedAt = done === "busy" ? Date.now() - APP_IDLE_MS + 60_000 : 0; // busy: looked at again in a minute
  if (done === "closed") log("The agents' window in the Flow Plus app was closed: nothing needs it right now.");
}

// Calls that say nothing about an account, or only follow a job that already runs.
const ANY_ACCOUNT = new Set([...NO_PAGE, "flow_wait"]);
// Calls that are answered wherever the agents' window is. All others work in the project it is in.
const ANYWHERE = new Set([...ANY_ACCOUNT, "flow_status"]);
const notThere = () =>
  fail(`Google Flow is not in the agents' project "${agentProject(HOME)}" yet: it is still opening, or still busy with another job. Nothing was run and nothing was spent. Call again in about 30 seconds.`);
const stillOpening = () =>
  fail(`Google Flow is still opening in the Flow Plus app${googleAccount(HOME) ? ` on ${googleAccount(HOME)}` : ""}. Nothing was run and nothing was spent. Call again in about 30 seconds.`);
// An answer from another Google account than the one Flow Plus is set to says so.
function named(helper, name, res) {
  if (helper === direct || res.isError || ANY_ACCOUNT.has(name)) return res;
  if (name === "flow_status") {
    try {
      accountOf.set(helper, JSON.parse(res.content[0].text).flow?.account);
    } catch {}
  }
  const wanted = googleAccount(HOME);
  const is = accountOf.get(helper);
  if (!wanted || !is || same(is, wanted)) return res;
  const why = helper === flow && opening ? `${wanted} is still opening in the Flow Plus app, call again in about 30 seconds` : `${wanted} is not signed in to the Flow Plus app`;
  return { ...res, content: [...res.content, { type: "text", text: `This is the Google account ${is}, with its own credits and projects: ${why}.` }] };
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...direct.tools, ...(flow.tools.length ? flow.tools : app.tools)] }));
server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const { name, arguments: args = {} } = req.params;
  const until = Date.now() + CALL_MS;
  try {
    const helper = name.startsWith("flow_") ? await pickFlow() : direct;
    if (helper === flow && opening && name !== "flow_status" && !ANY_ACCOUNT.has(name)) return stillOpening();
    const answered = await hold(helper, async () => {
      try {
        await ensure(helper);
      } catch (e) {
        return fail(`${helper.label} are not available: ${e.message}`);
      }
      if (helper === direct) return await call(direct, name, args, extra, until);
      if (name === "flow_generate" && Array.isArray(args.scenes)) args.scenes = args.scenes.map((s) => ({ ...s, max_credits: s?.max_credits ?? 0 }));
      const answer = (res) => (name === "flow_status" ? flowStatus(res, helper === app) : res);
      if (helper !== app) return answer(await callFlow(helper, name, args, extra, until));
      await readyApp(name, until);
      if (!ANYWHERE.has(name) && !(await inAgentProject({ port: app.env.FLOW_MCP_CDP_PORT, home: HOME }))) return notThere();
      const moves = name !== "flow_wait";
      if (moves) appMoving++;
      try {
        return answer(await callFlow(helper, name, args, extra, until));
      } catch (e) {
        if (name === "flow_status" && /timed out/i.test(e?.message)) return stillOpening(); // a slow start, no fault
        throw e;
      } finally {
        if (moves) appMoving--;
      }
    });
    return named(helper, name, answered);
  } catch (e) {
    return fail(`${name} failed: ${e?.message ?? e}`);
  }
});

for (const helper of helpers) helper.stamp = stamp(helper.code());
await Promise.all(helpers.filter((h) => !h.lazy).map((h) => ensure(h).catch(() => {})));
setInterval(check, CHECK_MS).unref();
// When the MCP client hangs up, finish what is running (a queued Flow job would be lost otherwise), then stop.
for (const end of ["end", "close"]) process.stdin.once(end, () => leave("MCP client disconnected: stopping once nothing is running."));
process.stdout.on("error", () => {}); // an answer written after it hung up must not crash this and strand a Flow job
for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, stop);

await server.connect(new StdioServerTransport());
