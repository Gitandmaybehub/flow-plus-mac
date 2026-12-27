// The agents' Flow Plus tools, tested for free: every model is the local fake (FLOWPLUS_DUMMY), Google Flow is a small
// stand-in program, and everything is saved in a throwaway folder. Run: npm test
// Covers: the tools offer every choice the app's model controls offer, each choice reaches the model, and an edit to
// the code (or a new model list) reaches a connected agent without restarting anything.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";

const REPO = join(import.meta.dirname, "..");
const T = mkdtempSync(join(tmpdir(), "flow-plus-test-"));
const HOME = join(T, "home");
const OUT = join(T, "out");
const SRC = join(T, "src");
const FLOW = join(T, "flow", "index.js");
const TOOLS = join(SRC, "tools.mjs");
// The tools run in a time zone whose date is not the UTC date right now (a day ahead of UTC after noon UTC, a day behind
// before), so a file named with the UTC date is caught at any hour.
const TZ = new Date().getUTCHours() >= 12 ? "Etc/GMT-13" : "Etc/GMT+12";
const localDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(ms));

// A stand-in for flow-mcp: same tool names and shapes the front relies on, no browser.
const FAKE_FLOW = `
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const NOTE = "stand-in v1";
const BUSY = new URL("./busy", import.meta.url).pathname; // while this file exists, a Flow job is "still queued"
const SIGNED_OUT = new URL("./signedout", import.meta.url).pathname; // while this file exists, the robot is signed out
const APP_OUT = new URL("./appout", import.meta.url).pathname; // while this file exists, the Flow Plus app is signed out too
const APP_SILENT = new URL("./appsilent", import.meta.url).pathname; // while this file exists, the app is still opening: no answer
const ROBOT_ACCOUNT = new URL("./robotaccount", import.meta.url).pathname; // the Google account the robot is on, when it says
const LINE = process.env.FLOW_MCP_SHARED_APP ? "app" : "robot"; // the Flow Plus app keeps its own sign-in
const account = () => (LINE === "robot" && existsSync(ROBOT_ACCOUNT) ? readFileSync(ROBOT_ACCOUNT, "utf8").trim() : undefined);
const tools = [
  { name: "flow_status", description: "Status. " + NOTE, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "flow_wait", description: "Wait.", inputSchema: { type: "object", properties: { timeout_seconds: { type: "number" } } }, annotations: { readOnlyHint: true } },
  { name: "flow_generate", description: "Generate (approx. per video: Old Model 7-12; images 0).", inputSchema: { type: "object", properties: { scenes: { type: "array", items: { type: "object", properties: { prompt: { type: "string" }, max_credits: { type: "number", default: 25, description: "cap" }, duration: { description: "Veo 3.1 clips are fixed at 8s." } } } } } } },
];
const server = new Server({ name: "fake-flow", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
const ASKED = new URL("./asked", import.meta.url).pathname; // every status question, by line
server.setRequestHandler(CallToolRequestSchema, async (req) => (req.params.name === "flow_status" && appendFileSync(ASKED, LINE + "\\n"), LINE === "app" && req.params.name === "flow_status" && existsSync(APP_SILENT) ? { isError: true, content: [{ type: "text", text: "Flow is still loading." }] } : ({
  content: [{ type: "text", text: JSON.stringify(req.params.name === "flow_wait" ? { finished: !existsSync(BUSY), jobs: [], line: LINE }
    : { playbook: { workflow: ["Wait for it."], models: { "Old Model": "7 credits" }, prompt_order: "old", prompt_rules: ["old"] }, got: req.params.arguments, line: LINE, home: process.env.FLOW_MCP_HOME ?? "", account_set: process.env.FLOW_MCP_ACCOUNT ?? "", project_set: process.env.FLOW_MCP_PROJECT ?? "", flow: { signedIn: !existsSync(LINE === "app" ? APP_OUT : SIGNED_OUT), account: account() } }) }],
})));
await server.connect(new StdioServerTransport());
`;

// The Flow Plus app, as far as the tools can tell: its control port with the agents' window open in one project.
const AGENTS = "11111111-1111-4111-8111-111111111111";
const HIS = "22222222-2222-4222-8222-222222222222";
let windowIn = AGENTS;
const appPort = http.createServer((req, res) => {
  const { port } = appPort.address();
  res.end(JSON.stringify([{ id: "agents", type: "page", url: `https://flow.google.com/u/1/project/${windowIn}?hl=en`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/agents` }]));
});
new WebSocketServer({ server: appPort }).on("connection", (ws) =>
  ws.on("message", (data) => {
    const seen = { mine: true, failed: false, online: true, path: `/project/${windowIn}`, account: "/u/1", email: null, width: 1500, shows: 40, screen: 1920, blocked: false };
    ws.send(JSON.stringify({ id: JSON.parse(data).id, result: { result: { value: seen } } }));
  }));
const knowsProjects = (home) => writeFileSync(join(home, "projects.json"), JSON.stringify([{ id: HIS, name: "Dec 21, 03:24 PM" }, { id: AGENTS, name: "AI agents" }]));

let client, transport, changes = 0;
const json = (res) => JSON.parse(res.content[0].text);
const call = async (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
const tool = async (name) => (await client.listTools()).tools.find((t) => t.name === name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) assert.fail(`Timed out waiting for: ${what}`);
    await sleep(150);
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

before(async () => {
  cpSync(join(REPO, "src"), SRC, { recursive: true });
  cpSync(join(REPO, "skill"), join(T, "skill"), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(T, "node_modules"));
  mkdirSync(join(T, "flow"));
  writeFileSync(FLOW, FAKE_FLOW);
  mkdirSync(HOME);
  knowsProjects(HOME);
  await new Promise((r) => appPort.listen(0, "127.0.0.1", r));
  // This Mac's saved model list (names only, no keys), so picture and sound models exist. Without it only video is tested.
  const saved = join(homedir(), ".flow-plus", "catalog.json");
  if (existsSync(saved)) cpSync(saved, join(HOME, "catalog.json"));
  // A stand-in upscaler: the real one is Apple's and takes most of a minute. A clip with "slow" in its name takes 8 s,
  // longer than the 4 s a closed helper gets before it is killed, so a swap that did not wait would lose the job.
  const upscaler = join(T, "fake-upscale");
  writeFileSync(upscaler, '#!/bin/sh\ncase "$1" in *slow*) sleep 8;; esac\ncp "$1" "$2"\n');
  chmodSync(upscaler, 0o755);
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(SRC, "mcp.mjs")],
    env: { ...process.env, TZ, FLOWPLUS_HOME: HOME, FLOWPLUS_OUT: OUT, FLOWPLUS_SOUNDS: join(OUT, "Sounds"), FLOWPLUS_DUMMY: "1", FLOWPLUS_DUMMY_DELAY: "1", FLOWPLUS_FLOW_MCP: FLOW,
      FLOWPLUS_UPSCALER: upscaler, FLOWPLUS_PATIENCE_MS: "1500", FLOWPLUS_WATCH_MS: "150", FLOWPLUS_SETTLE_MS: "300", FLOWPLUS_ROUTE_MS: "400", FLOWPLUS_ROBOT_REST_MS: "400", FLOWPLUS_PORT: "1", FLOWPLUS_APP_CDP_PORT: String(appPort.address().port) },
    stderr: "inherit",
  });
  client = new Client({ name: "test", version: "1" });
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => void changes++);
  await client.connect(transport);
});

after(async () => {
  await client?.close().catch(() => {});
  appPort.close();
  appPort.closeAllConnections();
  rmSync(T, { recursive: true, force: true });
});

test("one list holds the direct tools and the Google Flow tools", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["generate_video", "generate_image", "generate_sound", "wait_video", "list_videos", "list_models", "upscale_video", "prompt_guide", "flow_status", "flow_generate"])
    assert.ok(names.includes(n), `${n} is missing`);
  assert.match((await tool("generate_video")).description, /^Paid: ask the user/);
  assert.match((await tool("flow_status")).description, /in the background/);
});

test("every tool that takes a prompt starts from the user's words and points at the one page, which is free to read", async () => {
  for (const n of ["generate_video", "generate_image", "flow_generate"]) assert.match((await tool(n)).description, /exactly what the user described.*prompt_guide/, n);
  const guide = await tool("prompt_guide");
  assert.equal(guide.annotations.readOnlyHint, true); // agents may call it without asking
  assert.deepEqual(Object.keys(guide.inputSchema.properties ?? {}), []); // nothing to choose
  const page = (await call("prompt_guide")).content[0].text;
  assert.match(page, /^# Prompting in Flow Plus\n[\s\S]*Make what the user described[\s\S]*Make it look real[\s\S]*Use the best model/);
  assert.ok(page.split(/\s+/).length < 600, "one page: short enough to read before every job");
  // An app that still has the old list of inputs sends them along. It gets the same page.
  assert.equal((await call("prompt_guide", { type: "video", look: "real", model: "seedance_2_5", seen: true })).content[0].text, page);
});

test("a model that cannot start from a picture says so before anything is spent", async (t) => {
  const list = join(HOME, "catalog.json");
  const wordsOnly = existsSync(list) && JSON.parse(readFileSync(list, "utf8")).video.find((f) => f.tiers.every((x) => !x.frames.includes("first_frame")));
  if (!wordsOnly) return t.skip("every video model in this list can start from a picture");
  const res = await call("generate_video", { model: wordsOnly.id, prompt: "x", first_frame: "https://example.com/a.png" });
  assert.ok(res.isError);
  assert.match(res.content[0].text, /cannot start from a picture\. Models that can: \w+/);
});

test("old model names and prices from flow-mcp never reach an agent", async () => {
  assert.doesNotMatch((await tool("flow_generate")).description, /Old Model/);
  const { playbook } = json(await call("flow_status"));
  assert.deepEqual(playbook.workflow, ["Wait for it."]);
  assert.match(playbook.prompts, /prompt_guide/);
  assert.doesNotMatch(JSON.stringify(playbook), /Old Model|"old"/);
});

// The check that keeps the tools in step with the app: bridge.mjs lists every choice the app's model controls save
// (OPTION_NAMES). A new one there fails this test until the agent tools take it too.
test("every choice the app's model controls offer has a tool input", async () => {
  const INPUT_FOR = { aspect: "aspect", resolution: "resolution", audio: "sound", seed: "seed", prime: "version", tier: "version", promptExtend: "prompt_rewrite", route: "pay_with", voice: "voice" };
  const set = /const OPTION_NAMES = new Set\(\[([^\]]*)\]\)/.exec(readFileSync(join(REPO, "src", "bridge.mjs"), "utf8"));
  assert.ok(set, "bridge.mjs no longer has OPTION_NAMES: point this test at the app's new list of choices");
  const appChoices = [...set[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(appChoices.length >= 9);
  const inputs = new Set((await client.listTools()).tools.filter((t) => t.name.startsWith("generate_")).flatMap((t) => Object.keys(t.inputSchema.properties)));
  for (const choice of appChoices) {
    assert.ok(INPUT_FOR[choice], `The app has a new choice "${choice}". Add an input for it to the agent tools (src/tools.mjs) and to INPUT_FOR here.`);
    assert.ok(inputs.has(INPUT_FOR[choice]), `The app's "${choice}" needs the tool input "${INPUT_FOR[choice]}", which no generate_ tool has.`);
  }
});

test("generate_video sends sound, seed and pay_with to the model, and a silent clip comes back silent", async () => {
  const started = json(await call("generate_video", { model: "seedance", prompt: "a red car", seconds: 4, sound: false, seed: 7, pay_with: "openrouter" }));
  assert.equal(started.status, "running");
  assert.equal(started.sound, false);
  const job = JSON.parse(readFileSync(join(HOME, "agent-jobs", `${started.job_id}.json`), "utf8"));
  assert.equal(job.task.spec.audio, false);
  assert.equal(job.task.spec.seed, 7);
  assert.equal(job.task.spec.route, "openrouter");
  const done = await until("the clip", async () => {
    const r = json(await call("wait_video", { job_id: started.job_id, timeout_seconds: 10 }));
    return r.status === "done" && r;
  });
  assert.ok(existsSync(done.file));
  const heard = spawnSync("ffmpeg", ["-i", done.file, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr;
  assert.match(heard, /mean_volume: -9\d/, "the clip was asked to be silent but has sound");
});

test("a saved clip is named with the day it was made on this Mac's clock, not the UTC day", async (t) => {
  const started = json(await call("generate_video", { model: "seedance", prompt: "a late night car", seconds: 4 }));
  const job = JSON.parse(readFileSync(join(HOME, "agent-jobs", `${started.job_id}.json`), "utf8"));
  const done = await until("the clip", async () => {
    const r = json(await call("wait_video", { job_id: started.job_id, timeout_seconds: 10 }));
    return r.status === "done" && r;
  });
  const name = done.file.split("/").pop();
  assert.ok(name.startsWith(`${localDay(job.createdAt)} `), `${name} does not start with the local day ${localDay(job.createdAt)}`);
  // Only when the clip was started in the minute the test zone's date caught up with UTC's does this prove nothing.
  if (localDay(job.createdAt) === new Date(job.createdAt).toISOString().slice(0, 10)) t.skip("started right as the date changed: run again to check the date");
});

test("generate_video keeps its old behavior when the new inputs are left out", async () => {
  const started = json(await call("generate_video", { model: "wan", prompt: "a blue car" }));
  const job = JSON.parse(readFileSync(join(HOME, "agent-jobs", `${started.job_id}.json`), "utf8"));
  assert.equal(job.task.spec.audio, true);
  assert.equal(job.task.spec.seed, undefined);
  assert.equal(job.task.spec.route, "auto");
});

test("generate_image and generate_sound take pay_with and save their files", async (t) => {
  const list = json(await call("list_models"));
  if (!list.flow_plus.image.length || !list.flow_plus.sound.length) return t.skip("no saved model list on this Mac");
  const pic = json(await call("generate_image", { model: list.flow_plus.image[0].id, prompt: "a clean wheel", pay_with: "maker" }));
  const picDone = pic.status === "done" ? pic : await until("the picture", async () => {
    const r = json(await call("wait_video", { job_id: pic.job_id, timeout_seconds: 10 }));
    return r.status === "done" && r;
  });
  assert.ok(existsSync(picDone.files[0]));
  const sound = json(await call("generate_sound", { model: list.flow_plus.sound[0].id, text: "hello", pay_with: "openrouter" }));
  const soundDone = sound.status === "done" ? sound : await until("the sound", async () => {
    const r = json(await call("wait_video", { job_id: sound.job_id, timeout_seconds: 10 }));
    return r.status === "done" && r;
  });
  assert.ok(existsSync(soundDone.files[0]));
});

test("a bad pay_with is refused with the allowed values", async () => {
  const res = await call("generate_video", { model: "seedance", prompt: "x", pay_with: "paypal" });
  assert.ok(res.isError);
  assert.match(res.content[0].text, /pay_with/);
});

test("upscale_video saves a bigger copy next to the clip, says so the second time, and refuses a missing file", async () => {
  const clip = join(T, "my clip.mp4");
  writeFileSync(clip, "not really a video");
  const first = json(await call("upscale_video", { file: clip }));
  const done = first.status === "done" ? first : await until("the upscale", async () => {
    const r = json(await call("wait_video", { job_id: first.job_id, timeout_seconds: 10 }));
    return r.status === "done" && r;
  });
  assert.deepEqual(done.files, [join(T, "my clip 1080p.mp4")]);
  assert.equal(done.cost, "free");
  assert.ok(existsSync(done.files[0]));
  assert.match(json(await call("upscale_video", { file: clip })).note, /already made/);
  assert.ok((await call("upscale_video", { file: join(T, "nope.mp4") })).isError);
});

test("Nano Banana 3 is discoverable and routed through Google Flow with a zero credit cap", async () => {
  const list = json(await call("list_models", { kind: "image" }));
  assert.ok(list.google_flow.image.some((label) => label.startsWith("Nano Banana 3")));
  const detail = json(await call("list_models", { model: "nano banana 3" }));
  assert.equal(detail.tool, "flow_generate");
  const sent = json(await call(detail.tool, { scenes: [{ type: "image", model: detail.scene.model, prompt: "a banana" }] }));
  assert.deepEqual(sent.got.scenes, [{ type: "image", model: "Nano Banana 3", prompt: "a banana", max_credits: 0 }]);
});

test("flow_generate without a price cap is capped at 0 credits", async () => {
  const scene = (await tool("flow_generate")).inputSchema.properties.scenes.items.properties;
  assert.equal(scene.max_credits.default, 0);
  assert.match(scene.duration.description, /4, 6 or 8 on Veo/);
  const sent = json(await call("flow_generate", { scenes: [{ prompt: "a" }, { prompt: "b", max_credits: 12 }] })).got;
  assert.deepEqual(sent.scenes.map((s) => s.max_credits), [0, 12]);
});

test("an edit to the tools reaches a connected agent with no restart", async () => {
  const before = changes;
  writeFileSync(TOOLS, readFileSync(TOOLS, "utf8").replace("Make a video bigger on this Mac (free)", "EDITED ONCE"));
  await until("the edited tool", async () => (await tool("upscale_video")).title === "EDITED ONCE");
  assert.ok(changes > before, "no tool-list-changed notice was sent");
  assert.ok(json(await call("list_models")).flow_plus);
});

test("a job that is being made is finished before new code is swapped in", async () => {
  const clip = join(T, "slow clip.mp4");
  writeFileSync(clip, "x");
  const started = json(await call("upscale_video", { file: clip })); // the stand-in takes 8 s, patience is 1.5 s
  assert.equal(json(await call("upscale_video", { file: clip })).job_id, started.job_id, "a second ask for the same clip started a second run");
  assert.equal(started.status, "running");
  writeFileSync(TOOLS, readFileSync(TOOLS, "utf8").replace("EDITED ONCE", "EDITED TWICE"));
  // No call is being answered now, so only the "is a job still being made?" check holds the swap back.
  await sleep(5000);
  assert.equal((await tool("upscale_video")).title, "EDITED ONCE", "new code was swapped in while a job was being made");
  const done = await until("the slow upscale", async () => {
    const res = await call("wait_video", { job_id: started.job_id, timeout_seconds: 10 });
    assert.ok(!res.isError, res.content[0].text);
    return json(res).status === "done" && json(res);
  });
  assert.ok(existsSync(done.files[0]));
  await until("the second edit", async () => (await tool("upscale_video")).title === "EDITED TWICE");
});

test("broken code never takes the tools down: the old ones keep answering, and a fix loads by itself", async () => {
  const good = readFileSync(TOOLS, "utf8");
  writeFileSync(TOOLS, good + "\nthis is not javascript (\n");
  await until("the failed start in the log", async () => existsSync(join(HOME, "mcp.log")) && /did not start, so the old code keeps running/.test(readFileSync(join(HOME, "mcp.log"), "utf8")));
  assert.equal((await tool("upscale_video")).title, "EDITED TWICE");
  assert.ok(json(await call("list_models")).flow_plus);
  writeFileSync(TOOLS, good.replace("EDITED TWICE", "FIXED"));
  await until("the fixed tool", async () => (await tool("upscale_video")).title === "FIXED");
});

test("a new model list shows up in the tool descriptions by itself", async () => {
  process.env.FLOWPLUS_HOME = HOME;
  const { catalog } = await import(join(SRC, "catalog.mjs"));
  const list = structuredClone(catalog());
  list.video[0].name = "Brand New Video Model";
  const before = changes;
  writeFileSync(join(HOME, "catalog.json"), JSON.stringify(list));
  await until("the new model name", async () => (await tool("generate_video")).description.includes("Brand New Video Model"));
  assert.ok(changes > before);
});

test("an edit to the Google Flow helper is picked up too, but never while a Flow job is still queued", async () => {
  writeFileSync(join(T, "flow", "busy"), "");
  writeFileSync(FLOW, FAKE_FLOW.replace("stand-in v1", "stand-in v2"));
  await sleep(1500); // many checks later (one every 150 ms)
  assert.ok((await tool("flow_status")).description.includes("stand-in v1"), "the Flow helper was swapped while a job was queued");
  assert.ok(json(await call("flow_status")).got);
  rmSync(join(T, "flow", "busy"));
  await until("the new Flow helper", async () => (await tool("flow_status")).description.includes("stand-in v2"));
  assert.ok(json(await call("flow_status")).got);
});

test("a reference clip is offered only when the app can send one, and a bad one is refused", async (t) => {
  if (!(await tool("generate_video")).inputSchema.properties.reference_video) return t.skip("this version of the app cannot send a clip yet");
  let res = await call("generate_video", { model: "seedance", prompt: "x", reference_video: "/Users/me/clip.mp4" });
  assert.ok(res.isError);
  assert.match(res.content[0].text, /https/);
  res = await call("generate_video", { model: "seedance", prompt: "x", reference_video: "https://example.com/a.mp4", first_frame: "https://example.com/a.png" });
  assert.ok(res.isError);
  assert.match(res.content[0].text, /not both/);
});

test("pay_with refuses a key that is not saved, before anything is spent", async () => {
  const { payProblem } = await import(join(REPO, "src", "paywith.mjs"));
  const wan = { name: "Wan", maker: "alibaba", makerName: "Alibaba Cloud", route: "alibaba" };
  const orOnly = { name: "Kling", maker: null, makerName: null, route: "openrouter" };
  assert.equal(payProblem(wan, "auto"), "");
  assert.equal(payProblem(wan, "maker"), "");
  assert.match(payProblem(wan, "openrouter"), /No OpenRouter key is saved/); // asked for OpenRouter, would have run on Alibaba
  assert.equal(payProblem({ ...wan, route: "openrouter" }, "openrouter"), "");
  assert.match(payProblem({ ...wan, route: "openrouter" }, "maker"), /No Alibaba Cloud key is saved/);
  assert.equal(payProblem({ ...wan, route: "openrouter" }, "auto"), "");
  assert.match(payProblem(orOnly, "maker"), /only runs on the OpenRouter key/);
  assert.equal(payProblem(orOnly, "openrouter"), "");
  assert.equal(payProblem({ ...wan, route: "test" }, "maker"), "");
});

test("while the Flow robot is signed out the Google Flow tools run in the Flow Plus app, and go back after", async () => {
  const helpers = () => execFileSync("pgrep", ["-P", String(transport.pid)], { encoding: "utf8" }).trim().split("\n").length;
  const robot = json(await call("flow_status"));
  assert.equal(robot.line, "robot");
  await until("only the two helpers: the app's is not started while the robot is signed in", async () => helpers() === 2, 5000);
  // Neither is signed in: the robot answers with its sign-in hint, and the app's helper is closed again.
  writeFileSync(join(T, "flow", "appout"), "");
  writeFileSync(join(T, "flow", "signedout"), "");
  await sleep(1000);
  const out = json(await call("flow_status"));
  assert.equal(out.line, "robot");
  assert.equal(out.flow.signedIn, false);
  await until("the app's helper to be closed again", async () => helpers() === 2);
  rmSync(join(T, "flow", "appout"));
  const status = await until("the Flow Plus app to answer", async () => {
    const s = json(await call("flow_status"));
    return s.line === "app" && s;
  });
  assert.equal(status.flow.signedIn, true);
  assert.match(status.via, /Flow Plus app/);
  // flow-mcp keeps one job line pass per home folder: sharing one locks the other line's callers out.
  assert.equal(status.home, join(HOME, "flow-app"));
  assert.notEqual(status.home, robot.home, "the two job lines share a home folder");
  const made = json(await call("flow_generate", { scenes: [{ prompt: "a" }] }));
  assert.equal(made.line, "app");
  assert.equal(made.got.scenes[0].max_credits, 0, "the 0 credit cap has to hold in the app too");
  assert.equal((await client.listTools()).tools.filter((t) => t.name === "flow_status").length, 1, "the Flow tools are listed twice");
  // A job queued in the app keeps the tools there, even once the robot is signed in again: its id lives on that line.
  writeFileSync(join(T, "flow", "busy"), "");
  rmSync(join(T, "flow", "signedout"));
  await sleep(1500);
  assert.equal(json(await call("flow_wait")).line, "app", "the tools left the app while its job was still queued");
  rmSync(join(T, "flow", "busy"));
  await until("the robot to answer again", async () => json(await call("flow_status")).line === "robot");
  assert.equal(json(await call("flow_status")).via, undefined);
  await until("the app's helper to be closed", async () => helpers() === 2);
});

test("the robot is passed over while it is on another Google account than the one Flow Plus is set to", async () => {
  const helpers = () => execFileSync("pgrep", ["-P", String(transport.pid)], { encoding: "utf8" }).trim().split("\n").length;
  const config = join(HOME, "config.json");
  const robotAccount = join(T, "flow", "robotaccount");
  writeFileSync(robotAccount, "first@example.com");
  writeFileSync(config, JSON.stringify({ googleAccount: "ultra@example.com" }));
  const status = await until("the Flow Plus app to answer", async () => {
    const s = json(await call("flow_status"));
    return s.line === "app" && s;
  });
  assert.equal(status.account_set, "ultra@example.com", "the app's Flow helper was not told the account");
  assert.match(status.via, /another Google account/);
  // Signed in on the set account (any capitals): the robot is used again.
  writeFileSync(robotAccount, "Ultra@Example.com");
  const back = await until("the robot to answer again", async () => {
    const s = json(await call("flow_status"));
    return s.line === "robot" && s;
  });
  assert.equal(back.account_set, "ultra@example.com", "the robot's Flow helper was not restarted with the account");
  rmSync(robotAccount);
  rmSync(config);
  await until("the app's helper to be closed", async () => helpers() === 2);
});

// A second copy of the tools with a home folder of its own, the way an MCP client starts them after a restart.
async function front(home, more = {}) {
  mkdirSync(home, { recursive: true });
  knowsProjects(home);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(SRC, "mcp.mjs")],
    env: { ...process.env, FLOWPLUS_HOME: home, FLOWPLUS_OUT: OUT, FLOWPLUS_DUMMY: "1", FLOWPLUS_FLOW_MCP: FLOW, FLOWPLUS_ROUTE_MS: "300", FLOWPLUS_PORT: "1", FLOWPLUS_APP_CDP_PORT: String(appPort.address().port), ...more },
    stderr: "inherit",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return { call: (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }), close: () => client.close().catch(() => {}) };
}

test("while the app is still opening nothing runs on the robot's other Google account", async () => {
  const home = join(T, "home2");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ googleAccount: "ultra@example.com" }));
  const [silent, robotAccount] = ["appsilent", "robotaccount"].map((f) => join(T, "flow", f));
  writeFileSync(robotAccount, "first@example.com");
  writeFileSync(silent, "");
  let tools = await front(home);
  try {
    const early = await tools.call("flow_generate", { scenes: [{ prompt: "a" }] });
    assert.ok(early.isError, "a scene ran on the robot's account");
    assert.match(early.content[0].text, /still opening in the Flow Plus app on ultra@example\.com\. Nothing was run and nothing was spent/);
    const status = await tools.call("flow_status");
    assert.equal(json(status).line, "robot");
    assert.match(status.content[1].text, /the Google account first@example\.com, .*ultra@example\.com is still opening/, "the answer does not say whose account it is");
    rmSync(silent);
    const made = await until("the app to answer", async () => {
      const res = await tools.call("flow_generate", { scenes: [{ prompt: "a" }] });
      return !res.isError && json(res);
    });
    assert.equal(made.line, "app");
    await tools.close();
    // A restart begins on the line that worked last, even while the app is slow to answer.
    writeFileSync(silent, "");
    tools = await front(home);
    assert.equal(json(await tools.call("flow_generate", { scenes: [{ prompt: "a" }] })).line, "app");
  } finally {
    await tools.close();
    for (const f of [silent, robotAccount]) rmSync(f, { force: true });
  }
});

test("a job line in the app that stopped with work left is started again by itself, a finished one is not", async () => {
  const home = join(T, "home-left");
  const line = join(home, "flow-app");
  mkdirSync(line, { recursive: true });
  const jobs = (status, savedAt = new Date()) => writeFileSync(join(line, "jobs.json"), JSON.stringify({ savedAt: savedAt.toISOString(), jobs: [{ id: "a1", status }] }));
  const said = () => (existsSync(join(home, "mcp.log")) ? readFileSync(join(home, "mcp.log"), "utf8") : "");
  jobs("done");
  const tools = await front(home, { FLOWPLUS_WATCH_MS: "100", FLOWPLUS_RETRY_MS: "200" });
  try {
    await sleep(1000);
    jobs("running", new Date(Date.now() - 30 * 60 * 60_000)); // more than a day old
    await sleep(1000);
    assert.doesNotMatch(said(), /work left/);
    jobs("running");
    await until("the line to be started", async () => /stopped with work left: started again/.test(said()));
  } finally {
    await tools.close();
  }
});

test("nothing runs in the app while the agents' window is in one of his projects", async () => {
  const home = join(T, "home6");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ googleAccount: "ultra@example.com" }));
  const robotAccount = join(T, "flow", "robotaccount");
  writeFileSync(robotAccount, "first@example.com");
  const tools = await front(home);
  const make = () => tools.call("flow_generate", { scenes: [{ prompt: "a" }] });
  try {
    await until("the app to answer", async () => json(await tools.call("flow_status")).line === "app");
    assert.equal(json(await tools.call("flow_status")).project_set, "AI agents", "the Flow helper was not told which project to open");
    assert.equal(json(await make()).line, "app");
    windowIn = HIS;
    const refused = await make();
    assert.ok(refused.isError, "a scene ran in his project");
    assert.match(refused.content[0].text, /not in the agents' project "AI agents" yet.*Nothing was run and nothing was spent\. Call again/);
    // Looking and waiting still work, so an agent can see what is going on.
    assert.equal(json(await tools.call("flow_status")).line, "app");
    assert.equal(json(await tools.call("flow_wait")).line, "app");
    windowIn = AGENTS;
    assert.equal(json(await make()).line, "app");
  } finally {
    windowIn = AGENTS;
    await tools.close();
    rmSync(robotAccount, { force: true });
  }
});

test("a robot on another Google account is left asleep while the app answers, and asked again when it is needed", async () => {
  const home = join(T, "home4");
  mkdirSync(home);
  const config = join(home, "config.json");
  writeFileSync(config, JSON.stringify({ googleAccount: "ultra@example.com" }));
  const [out, robotAccount, asked] = ["appout", "robotaccount", "asked"].map((f) => join(T, "flow", f));
  writeFileSync(robotAccount, "first@example.com");
  const times = (line) => readFileSync(asked, "utf8").split("\n").filter((l) => l === line).length;
  writeFileSync(asked, "");
  const tools = await front(home);
  const line = async () => json(await tools.call("flow_generate", { scenes: [{ prompt: "a" }] })).line;
  try {
    await until("the app to answer", async () => (await line()) === "app");
    const robot = times("robot");
    assert.ok(robot >= 1, "the robot was never asked");
    const looks = new Set(); // every finished look writes its time down
    await until("three more looks at which line to use", async () => {
      assert.equal(await line(), "app");
      return looks.add(JSON.parse(readFileSync(join(home, "flow-route.json"), "utf8")).at).size > 3;
    }, 30_000);
    assert.equal(times("robot"), robot, "the robot was started again for nothing");
    writeFileSync(out, ""); // the app is signed out: the robot is the one route left
    await until("the robot to stand in", async () => (await line()) === "robot");
  } finally {
    await tools.close();
    for (const f of [out, robotAccount]) rmSync(f, { force: true });
  }
});

test("a new Google account in the settings ends the robot's rest", async () => {
  const home = join(T, "home5");
  mkdirSync(home);
  const config = join(home, "config.json");
  writeFileSync(config, JSON.stringify({ googleAccount: "ultra@example.com" }));
  const robotAccount = join(T, "flow", "robotaccount");
  writeFileSync(robotAccount, "first@example.com");
  const tools = await front(home);
  const line = async () => json(await tools.call("flow_status")).line;
  try {
    await until("the app to answer", async () => (await line()) === "app");
    writeFileSync(config, JSON.stringify({ googleAccount: "first@example.com" }));
    await until("the robot to answer", async () => (await line()) === "robot");
  } finally {
    await tools.close();
    rmSync(robotAccount, { force: true });
  }
});

test("a request Flow Plus does not know is logged by its name only", () => {
  const line = readFileSync(join(REPO, "src", "bridge.mjs"), "utf8").match(/log\("batch unknown".*\);/)?.[0];
  assert.ok(line, "bridge.mjs no longer logs unknown requests: point this test at the new place");
  assert.doesNotMatch(line, /post/, "the request text holds a Google page token");
});

test("with the app really signed out the robot stands in, and every answer names its account", async () => {
  const home = join(T, "home3");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ googleAccount: "ultra@example.com" }));
  const [out, robotAccount] = ["appout", "robotaccount"].map((f) => join(T, "flow", f));
  writeFileSync(robotAccount, "first@example.com");
  writeFileSync(out, "");
  const tools = await front(home);
  try {
    for (const name of ["flow_generate", "flow_status"]) {
      const res = await tools.call(name, name === "flow_generate" ? { scenes: [{ prompt: "a" }] } : {});
      assert.equal(json(res).line, "robot");
      assert.match(res.content[1].text, /the Google account first@example\.com, .*ultra@example\.com is not signed in to the Flow Plus app/);
    }
    assert.equal((await tools.call("flow_wait")).content.length, 1, "waiting for a job says nothing about an account");
  } finally {
    await tools.close();
    for (const f of [out, robotAccount]) rmSync(f, { force: true });
  }
});

test("when the MCP client hangs up, the front and its helpers stop instead of piling up", async () => {
  const pid = transport.pid;
  const helpers = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").map(Number);
  if (helpers.length !== 2) console.log(execFileSync("ps", ["-o", "pid,etime,command", "-p", helpers.join(",")], { encoding: "utf8" }));
  assert.equal(helpers.length, 2);
  await transport.close();
  await until("the front to stop", async () => !alive(pid) && helpers.every((h) => !alive(h)), 10_000);
});
