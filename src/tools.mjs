#!/usr/bin/env node
// Flow Plus direct tools for AI agents: generate_video / generate_image / generate_sound call the newest outside models
// (the self-updating list in catalog.mjs) straight on the maker's key or the OpenRouter key, no window needed; wait_video
// collects any of them; upscale_video makes a clip bigger on this Mac; prompt_guide hands out the one page in ../skill on
// how to write a prompt. When the Flow Plus window is open, finished direct clips also land in the open Flow project.
// mcp.mjs starts this file and restarts it when Flow Plus code changes, so nothing here needs a restart by hand.
// Every choice the app's model controls offer (bridge.mjs OPTION_NAMES) has an input here: test/agent-tools.test.mjs
// fails when the app gains one that the tools lack.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { catalog, tierOf } from "./catalog.mjs";
import { createTask, downloadVideo, estimateCost, familyInfo, makeAudio, makeImages, missingKey, passing, pickDuration, pollTask, refused, routeOf } from "./providers.mjs";
import * as providers from "./providers.mjs";
import { payProblem } from "./paywith.mjs";
import { newId, shortTitle } from "./flowproto.mjs";

const HOME = process.env.FLOWPLUS_HOME ?? join(homedir(), ".flow-plus");
const JOBS = join(HOME, "agent-jobs");
const OUT = process.env.FLOWPLUS_OUT ?? join(homedir(), "Movies", "Flow Plus");
const PICTURES = join(OUT, "Pictures");
const SOUNDS = process.env.FLOWPLUS_SOUNDS ?? join(OUT, "Sounds"); // same folder as the panel's voice and music
const BRIDGE = `http://127.0.0.1:${process.env.FLOWPLUS_PORT ?? 8905}`;
const UPSCALER = process.env.FLOWPLUS_UPSCALER ?? join(import.meta.dirname, "../app/flowplus-upscale");
const UPSCALE_SHORT = { "720p": 720, "1080p": 1080, "4K": 2160 }; // shorter side in pixels
const GUIDE_PAGE = join(import.meta.dirname, "../skill/SKILL.md");
mkdirSync(JOBS, { recursive: true });
// The rule every tool that takes a prompt starts from (mcp.mjs has the same words for the Google Flow tools).
const GUIDE = "Write exactly what the user described, in plain sentences, and add no ideas of your own: prompt_guide (free) has one short page on it and on the best model. ";

// The app's "Pay with" switch (bridge.mjs: route).
const PAY_WITH = z.enum(["auto", "maker", "openrouter"]).default("auto")
  .describe("Which saved key pays. auto: the maker's own key, or OpenRouter when that one is not saved. maker: only the maker's own key. openrouter: only the OpenRouter key. The call is refused, with nothing spent, when the key asked for is not saved.");
// A clip as an input ("video to video") only works when providers.mjs knows how to send one.
const TAKES_CLIPS = typeof providers.referenceParts === "function";
// Who a job is billed to, in words: familyInfo() of the model with the chosen pay_with.
const paidBy = (info) => (info.route === "openrouter" ? "OpenRouter key" : info.route === "test" ? "the free test fake" : `${info.makerName} key`);

const TYPES = { video: ["video"], image: ["image"], sound: ["speech", "music"] };
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_");
// "seedance", "wan_3_0", "Kling Video v3.0"... -> the model. Old short names still work.
const findModel = (kind, name) => {
  const list = TYPES[kind].flatMap((t) => catalog()[t] ?? []);
  const n = norm(name);
  return list.find((f) => f.id === n || norm(f.name) === n) ?? list.find((f) => f.id.startsWith(`${n}_`) || norm(f.name).startsWith(n));
};
const modelList = (kind) =>
  TYPES[kind]
    .flatMap((t) => catalog()[t] ?? [])
    .map((f) => `${f.id} (${f.name}${f.tiers.length > 1 ? `; versions: ${f.tiers.map((t) => t.tier || "standard").join(", ")}` : ""})`)
    .join(", ");
const startsOnPicture = () => (catalog().video ?? []).filter((f) => f.tiers.some((t) => t.frames?.includes("first_frame"))).map((f) => f.id).join(", ");
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const jobFile = (id) => {
  if (typeof id !== "string" || !JOB_ID_RE.test(id)) throw new Error(`Invalid job id: ${String(id)}`);
  return join(JOBS, `${id}.json`);
};
const load = (id) => JSON.parse(readFileSync(jobFile(id), "utf8"));
const save = (job) => {
  const dest = jobFile(job.id);
  const part = join(JOBS, `.${job.id}.${process.pid}.part`); // whole file, then swapped in: a reader never sees half of one
  try {
    writeFileSync(part, JSON.stringify(job, null, 1));
    renameSync(part, dest);
  } finally {
    rmSync(part, { force: true });
  }
};
const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 1) }] });
const fail = (msg) => ({ content: [{ type: "text", text: msg }], isError: true });
const NO_PRICE = "not listed: this model costs money, see its page on OpenRouter first"; // a model whose price lines are new to catalog.mjs read as $0
const money = (n) => (n == null ? null : `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`);
// A -1 in the list means "the model picks" (Seedance), which is no length to show.
const lengths = (durations = []) => {
  const real = durations.filter((n) => n > 0);
  return real.length ? `${Math.min(...real)} to ${Math.max(...real)}` : undefined;
};
// { "1K": [0.048, 0.048], "2K": [0.06, 0.08] } -> { "1K": 0.048, "2K": "0.06 to 0.08" }; one price for a model with no size
// choice. A range: the price also turns on something Flow Plus does not pick (catalog.mjs pictureCosts).
const pictureDollars = (costs) => {
  if (!costs) return "no set price per picture (billed by tokens, or not listed): see OpenRouter";
  const one = ([lo, hi]) => (hi > lo ? `${lo} to ${hi}` : lo);
  return costs[""] ? one(costs[""]) : Object.fromEntries(Object.entries(costs).map(([size, c]) => [size, one(c)]));
};
// The day on this Mac's own clock, like the Flow Plus window's clips (bridge.mjs clipFileName), avoiding UTC rollover
// naming evening clips with the next day's date.
const day = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fileName = (job, ext) => `${day(job.createdAt)} ${job.title.replace(/[\\/:*?"<>|·]/g, " ").replace(/\s+/g, " ").trim()} ${job.id}.${ext}`;
const pickTier = (family, version) => {
  const tier = tierOf(family, version === "standard" ? "" : version ?? "");
  return version && version !== "standard" && tier.tier !== version ? null : tier;
};

// Is the process with this id still running?
const alive = (pid) => {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A job another helper started: is that helper still there to finish it? (A process id can be handed to another program
// later, so it only counts for an hour: nothing runs longer.)
const stillMaking = (job) => alive(job.pid) && Date.now() - job.createdAt < 60 * 60_000;

async function bridgeUp() {
  try {
    return (await fetch(`${BRIDGE}/health`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

// Pictures and sounds are made inside this process. A call answers within PATIENCE; slower work keeps going and
// wait_video collects it, since most AI apps give up on one tool call after about a minute.
const PATIENCE = Number(process.env.FLOWPLUS_PATIENCE_MS ?? 50_000);
const running = new Map();
async function finishSoon(job, work) {
  job.pid = process.pid; // mcp.mjs swaps in new code only once the helper with this id has finished its jobs
  save(job);
  const done = work.then(
    (r) => Object.assign(job, { status: "done", ...r }),
    (e) => Object.assign(job, { status: "failed", error: String(e?.message ?? e).slice(0, 400) }),
  ).then(() => {
    save(job);
    running.delete(job.id);
  });
  running.set(job.id, done);
  await Promise.race([done, new Promise((r) => setTimeout(r, PATIENCE))]);
  return jobReply(job);
}

function jobReply(job) {
  if (job.status === "failed") return fail(`${job.id} failed: ${job.error}`);
  if (job.status !== "done") return text({ job_id: job.id, status: "running", note: "Still making it. Call wait_video with this job_id." });
  if ((job.kind ?? "video") === "video")
    return text({ job_id: job.id, status: "done", file: job.file, cost: money(job.cost), in_flow: job.flow?.media ? "yes" : !job.send_to_flow ? "no (send_to_flow was off)" : "not yet: it goes into your newest Flow project the next time the Flow Plus window is open" });
  return text({ job_id: job.id, status: "done", files: job.files ?? [job.file], cost: job.kind === "upscale" ? "free" : money(job.cost), note: job.note });
}

const upscaling = new Map(); // output file -> the job making it now
function runUpscaler(src, out, short) {
  return new Promise((resolve, reject) => {
    const child = spawn(UPSCALER, [src, out, String(short)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-600)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split("\n").pop() || `The upscaler stopped (${code}).`))));
  });
}

// ---- direct tools ---------------------------------------------------------------------------------------------------
const tools = [
  {
    name: "prompt_guide",
    title: "One page: make what the user described, and make it look real",
    description:
      "Free, no inputs. One short page for any picture or video tool here (flow_generate, generate_video, generate_image, flow_agent_images, flow_chat): how to write a prompt that is exactly what the user described, how to make it look real, and the best model for each job.",
    annotations: { readOnlyHint: true },
    shape: {},
    run: async () => text(readFileSync(GUIDE_PAGE, "utf8").replace(/^---\n[\s\S]*?\n---\n+/, "")), // read fresh, so an edit to the page is live at once
  },
  {
    name: "generate_video",
    title: "Generate a video (newest outside video models)",
    description: () =>
      "AI video generation (text to video, image to video, video to video, animate a picture). Starts one clip on an outside video model and returns a job id right away. Costs real money (the reply shows the estimate). Uses the maker's own key " +
      "when saved, otherwise the OpenRouter key. Then call wait_video. " + GUIDE + "Pictures can be file paths on this Mac or web links. " +
      "Start/end frames and reference pictures cannot be mixed. For Google's Veo / Omni use flow_generate instead. " +
      `Models today: ${modelList("video")}. The list updates itself; list_models shows sizes, lengths and prices.`,
    shape: {
      model: z.string().describe("A model id from the list, like seedance_2_5 or wan_3_0 (\"seedance\" and \"wan\" also work)"),
      version: z.string().optional().describe("A version from the list (like prime or lite). Leave out for the standard one."),
      prompt: z.string().min(1),
      seconds: z.number().int().default(5).describe("Rounded to the nearest length the model takes"),
      resolution: z.enum(["480p", "720p", "768p", "1080p", "2K", "4K"]).default("720p"),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).default("16:9").describe("Ignored with start/end frames (the picture sets it)"),
      first_frame: z.string().optional().describe("Picture the clip starts on"),
      last_frame: z.string().optional().describe("Picture the clip ends on"),
      references: z.array(z.string()).max(9).optional().describe("Reference pictures for look, product, or character"),
      ...(TAKES_CLIPS ? { reference_video: z.string().optional().describe("One clip to follow or to edit, as a web link (https). It runs on the OpenRouter key and the model sets the length. Only some models take a clip (Seedance 2 and newer). Cannot be mixed with start/end frames.") } : {}),
      sound: z.boolean().default(true).describe("false makes a silent clip, on models that make sound (cheaper where sound is priced)"),
      seed: z.number().int().optional().describe("Same seed + same prompt = a close repeat, on models that take a seed. Leave out for a random one."),
      prompt_rewrite: z.boolean().default(true).describe("false sends the prompt exactly as written. Only Wan on the Alibaba key rewrites prompts; other models ignore this."),
      pay_with: PAY_WITH,
      send_to_flow: z.boolean().default(true).describe("Also put the finished clip into Flow: the open Flow Plus project now, or your newest Flow project the next time the Flow Plus window is open"),
    },
    async run(a) {
      const family = findModel("video", a.model);
      if (!family) return fail(`No video model "${a.model}". Models today: ${modelList("video")}.`);
      const tier = pickTier(family, a.version);
      if (!tier) return fail(`${family.name} has no version "${a.version}".`);
      if ((a.first_frame || a.last_frame) && a.references?.length) return fail("Use start/end frames OR reference pictures, not both.");
      if ((a.first_frame || a.last_frame) && a.reference_video) return fail("Use start/end frames OR a reference clip, not both.");
      if (a.last_frame && !a.first_frame) return fail("An end frame needs a start frame too.");
      if (a.first_frame && !tier.frames?.includes("first_frame"))
        return fail(`${family.name} cannot start from a picture. Models that can: ${startsOnPicture()}.`);
      if (a.reference_video && !/^https:\/\//.test(a.reference_video)) return fail("reference_video has to be a web link that starts with https. A file on this Mac cannot be sent as a clip yet.");
      const missing = missingKey(family.id, tier.tier);
      if (missing) return fail(missing);
      const info = familyInfo(family.id, { tier: tier.tier, route: a.pay_with });
      const pay = payProblem(info, a.pay_with);
      if (pay) return fail(pay);
      if (!info.allResolutions.includes(a.resolution)) return fail(`${family.name} takes ${info.allResolutions.join(", ")} on the ${paidBy(info)}.`);
      const spec = { family: family.id, tier: tier.tier, route: a.pay_with, prompt: a.prompt, seconds: pickDuration(info.durations, a.seconds), resolution: a.resolution, aspect: a.aspect,
        firstFrame: a.first_frame, lastFrame: a.last_frame, references: a.references, videoRefs: a.reference_video ? [a.reference_video] : undefined,
        audio: a.sound, seed: a.seed, promptExtend: info.promptExtend ? a.prompt_rewrite : undefined };
      let task;
      try {
        task = await createTask(spec);
      } catch (e) {
        return fail(`${family.name}${/may have reached the maker/.test(e.message) ? "" : " refused the job"}: ${e.message}`);
      }
      const job = { id: newId().slice(0, 8), kind: "video", model: family.id, version: tier.tier, title: shortTitle(a.prompt, family), prompt: a.prompt, seconds: spec.seconds,
        resolution: a.resolution, aspect: a.aspect, sound: spec.audio, seed: a.seed, send_to_flow: a.send_to_flow, task, status: "running", createdAt: Date.now(), estimate: estimateCost(spec) };
      save(job);
      return text({ job_id: job.id, model: family.name, version: tier.label, seconds: spec.seconds, sound: spec.audio, paid_with: task.provider === "openrouter" ? "OpenRouter key" : paidBy(info), status: "running",
        estimated_cost: job.estimate ? money(job.estimate) : NO_PRICE, note: task.note, next: "call wait_video with this job_id" });
    },
  },
  {
    name: "generate_image",
    title: "Generate or edit a picture (newest outside picture models)",
    description: () =>
      "AI image generation and photo editing (text to image, edit a picture, make art, thumbnails, product shots). Makes pictures on an outside picture model (FLUX, GPT Image, Seedream, Recraft, Qwen, Grok...) and saves them on this Mac. Give input_images to edit a " +
      "picture or to guide the look. " + GUIDE + "Costs real money, usually cents. Answers within about a minute; if it says running, call wait_video with the job id. " +
      "For Google's own Nano Banana pictures (model 'Nano Banana 3' is the newest, and Flow quotes the credit cost first), or to have the picture appear inside a Flow project, use flow_generate with type image. " +
      `Models today: ${modelList("image")}.`,
    shape: {
      model: z.string().describe("A model id from the list, like qwen_image_3 or flux_3_image"),
      version: z.string().optional().describe("A version from the list (like pro or klein). Leave out for the standard one."),
      prompt: z.string().min(1),
      aspect: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4"]).default("1:1"),
      resolution: z.enum(["1K", "2K", "4K"]).optional().describe("Picture size on models that offer it (list_models shows them; 1K is about 1080p). Leave out for the smallest."),
      input_images: z.array(z.string()).max(10).optional().describe("Pictures to edit or to follow (file paths on this Mac or web links)"),
      count: z.number().int().min(1).max(4).default(1).describe("How many pictures (each one costs)"),
      seed: z.number().int().optional().describe("Same seed + same prompt = same picture, on models that take a seed"),
      pay_with: PAY_WITH,
    },
    async run(a) {
      const family = findModel("image", a.model);
      if (!family) return fail(`No picture model "${a.model}". Models today: ${modelList("image")}.`);
      const tier = pickTier(family, a.version);
      if (!tier) return fail(`${family.name} has no version "${a.version}".`);
      if (a.resolution && !tier.resolutions?.includes(a.resolution)) return fail(`${family.name} makes ${tier.resolutions?.length ? tier.resolutions.join(", ") : "one size only"}.`);
      if (a.input_images?.length && !tier.inputImages) return fail(`${family.name} does not take input pictures. Pick another model (list_models kind image shows which do).`);
      const missing = missingKey(family.id, tier.tier);
      if (missing) return fail(missing);
      const pay = payProblem(familyInfo(family.id, { tier: tier.tier, route: a.pay_with }), a.pay_with);
      if (pay) return fail(pay);
      const job = { id: newId().slice(0, 8), kind: "image", model: family.id, version: tier.tier, title: shortTitle(a.prompt, family), prompt: a.prompt, aspect: a.aspect,
        send_to_flow: false, status: "running", createdAt: Date.now() };
      const work = (async () => {
        mkdirSync(PICTURES, { recursive: true });
        // All at once: four pictures take about as long as one. One that fails does not throw away the others, which are paid.
        const made = await Promise.allSettled(Array.from({ length: a.count }, () =>
          makeImages({ family: family.id, tier: tier.tier, route: a.pay_with, prompt: a.prompt, aspect: a.aspect, resolution: a.resolution, seed: a.seed, inputs: a.input_images })));
        const good = made.filter((m) => m.status === "fulfilled").map((m) => m.value);
        const bad = made.filter((m) => m.status === "rejected").map((m) => String(m.reason?.message ?? m.reason).slice(0, 300));
        if (!good.length) throw new Error(bad[0]);
        const files = [];
        let cost = 0;
        for (const r of good) {
          cost += r.cost ?? 0;
          for (const img of r.images) {
            const file = join(PICTURES, fileName({ ...job, id: `${job.id}-${files.length + 1}` }, /jpe?g/.test(img.mime) ? "jpg" : /webp/.test(img.mime) ? "webp" : "png"));
            writeFileSync(file, img.data);
            files.push(file);
          }
        }
        if (bad.length) return { files, file: files[0], cost, note: `Made ${good.length} of ${a.count}. The rest failed: ${bad[0]}` };
        return { files, file: files[0], cost };
      })();
      return finishSoon(job, work);
    },
  },
  {
    name: "generate_sound",
    title: "Make a voice-over or music",
    description: () =>
      "AI audio: voice over, voiceover, narration, text to speech (TTS), music, song, soundtrack. Turns text into a voice-over (ElevenLabs, Gemini, MiniMax, Grok, Voxtral...) or a description into music (Lyria) and saves the file in Movies, Flow Plus, " +
      "Sounds. Costs real money, usually a fraction of a cent for voice. Answers within about a minute; if it says running, call wait_video with the job id. " +
      "Pick a voice from list_models (give it the model). For Flow's own free voices use flow_narrate. " +
      `Models today: ${modelList("sound")}.`,
    shape: {
      model: z.string().describe("A voice or music model id from the list, like eleven_v4 or lyria_3"),
      version: z.string().optional().describe("A version from the list (like turbo or clip). Leave out for the standard one."),
      text: z.string().min(1).describe("What to say (voice) or what the music should be like (music)"),
      voice: z.string().optional().describe("A voice name from list_models for this model. Leave out for its first voice."),
      pay_with: PAY_WITH,
    },
    async run(a) {
      const family = findModel("sound", a.model);
      if (!family) return fail(`No voice or music model "${a.model}". Models today: ${modelList("sound")}.`);
      const tier = pickTier(family, a.version);
      if (!tier) return fail(`${family.name} has no version "${a.version}".`);
      if (a.voice && tier.voices?.length && !tier.voices.includes(a.voice)) return fail(`${family.name} has no voice "${a.voice}". Voices: ${tier.voices.join(", ")}.`);
      const missing = missingKey(family.id, tier.tier);
      if (missing) return fail(missing);
      const pay = payProblem(familyInfo(family.id, { tier: tier.tier, route: a.pay_with }), a.pay_with);
      if (pay) return fail(pay);
      const job = { id: newId().slice(0, 8), kind: "sound", model: family.id, version: tier.tier, title: shortTitle(a.text, family), prompt: a.text, voice: a.voice,
        send_to_flow: false, status: "running", createdAt: Date.now() };
      const work = makeAudio({ family: family.id, tier: tier.tier, route: a.pay_with, text: a.text, voice: a.voice }).then((r) => {
        mkdirSync(SOUNDS, { recursive: true });
        const file = join(SOUNDS, fileName(job, r.ext));
        writeFileSync(file, r.data);
        return { file, files: [file], cost: r.cost };
      });
      return finishSoon(job, work);
    },
  },
  {
    name: "wait_video",
    title: "Wait for a Flow Plus job and save it",
    description: "Waits for a generate_video, generate_image, generate_sound or upscale_video job and returns the saved file. Videos also go into the open Flow project when asked. Returns early with status running when the timeout passes; just call again. (flow_* jobs use flow_wait.)",
    shape: { job_id: z.string().regex(JOB_ID_RE, "Invalid job_id format"), timeout_seconds: z.number().int().min(10).max(1800).default(100) },
    async run({ job_id, timeout_seconds }) {
      let job;
      try {
        job = load(job_id);
      } catch {
        return fail(`No job ${job_id}.`);
      }
      const end = Date.now() + Math.min(timeout_seconds, 100) * 1000; // stay inside an MCP client's two-minute call limit
      if ((job.kind ?? "video") !== "video") {
        // pictures, sounds and upscales run inside this process
        const work = running.get(job.id);
        if (work) await Promise.race([work, new Promise((r) => setTimeout(r, end - Date.now()))]);
        // Not made here: the helper that mcp.mjs just replaced may still be finishing it. It saves the job when done.
        else while (job.status === "running" && stillMaking(job) && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 1000));
          job = load(job.id);
        }
        job = load(job.id);
        if (job.status === "running" && !work && !stillMaking(job)) return fail(`${job_id} was lost when the Flow Plus tools restarted. Run it again.`);
        return jobReply(job);
      }
      while (job.status === "running") {
        let r;
        try {
          // A hanging answer still ends inside the call limit (mcp.mjs CALL_MS). When the Mac slept that time is already over: ask once, briefly.
          r = await pollTask(job.task, Math.max(1000, end + 12_000 - Date.now()));
        } catch (e) {
          // Our key or credit is refused: say so now, but the clip is paid and may be finished, so the job stays open.
          if (refused(e)) return fail(`${job_id}: ${String(e.message).slice(0, 400)} The clip is already paid and may be finished. Call wait_video again with this job_id when the key works. Do not order it again.`);
          // A network blip or a busy server: keep waiting. A real "no" (an unknown job) would never change, so the job
          // fails with the maker's own words instead of "still making it" forever.
          if (!passing(e)) r = { status: "failed", error: String(e?.message ?? e).slice(0, 400) };
          else r = { status: "running", note: e.message };
        }
        if (r.status === "failed") {
          Object.assign(job, { status: "failed", error: r.error });
          save(job);
        } else if (r.status === "done") {
          mkdirSync(OUT, { recursive: true });
          const file = join(OUT, fileName(job, "mp4"));
          await downloadVideo(r.videoUrl, file);
          Object.assign(job, { status: "done", file, cost: r.cost ?? job.estimate });
          if (job.send_to_flow && (await bridgeUp())) {
            try {
              const res = await fetch(`${BRIDGE}/upload`, { method: "POST", body: JSON.stringify({ file, title: job.title }), signal: AbortSignal.timeout(180_000) });
              const up = await res.json();
              job.flow = res.ok ? { project: up.projectId, media: up.mediaId } : { error: up.error };
            } catch (e) {
              job.flow = { error: e.message };
            }
          }
          save(job);
        } else if (Date.now() >= end) {
          return text({ job_id, status: "running", note: "Still making it. Call wait_video again." });
        } else await new Promise((res) => setTimeout(res, Math.min(5000, Math.max(0, end - Date.now()))));
      }
      return jobReply({ kind: "video", ...job });
    },
  },
  {
    name: "upscale_video",
    title: "Make a video bigger on this Mac (free)",
    description:
      "Upscale a video file to 720p, 1080p or 4K with Apple's built-in AI upscaler: sharper, bigger, same clip, sound kept. Free, runs on this Mac, sends nothing anywhere. Use it for clips from the outside models " +
      "(generate_video; Google will not upscale those). For a Google Flow clip use flow_download with quality upscaled. The new file is saved next to the first one with the size in its name. " +
      "Takes about 45 seconds for a 7 second clip; if it says running, call wait_video with the job id. The clip going in can be at most 1920 by 1080.",
    shape: {
      file: z.string().min(1).describe("The video file on this Mac (full path)"),
      size: z.enum(["720p", "1080p", "4K"]).default("1080p").describe("The size to make it"),
    },
    async run(a) {
      const src = a.file.replace(/^~(?=\/)/, homedir());
      if (!existsSync(src)) return fail(`No file at ${a.file}.`);
      if (!existsSync(UPSCALER)) return fail("The upscaler is not built on this Mac yet. Build it once from the Flow Plus repo: swiftc -O app/upscale.swift -o app/flowplus-upscale (or run npm run app).");
      const out = join(dirname(src), `${basename(src, extname(src))} ${a.size}.mp4`);
      if (existsSync(out)) return text({ status: "done", files: [out], cost: "free", note: "This size was already made." });
      if (upscaling.has(out)) return text({ job_id: upscaling.get(out), status: "running", note: "This clip is already being upscaled. Call wait_video with this job_id." });
      const job = { id: newId().slice(0, 8), kind: "upscale", title: basename(src), size: a.size, send_to_flow: false, status: "running", createdAt: Date.now() };
      const part = join(dirname(src), `.${job.id}.upscaling.mp4`); // hidden until it is whole
      upscaling.set(out, job.id);
      const work = (async () => {
        try {
          await runUpscaler(src, part, UPSCALE_SHORT[a.size]);
          renameSync(part, out);
          return { file: out, files: [out], cost: 0 };
        } finally {
          rmSync(part, { force: true });
          upscaling.delete(out);
        }
      })();
      return finishSoon(job, work);
    },
  },
  {
    name: "list_videos",
    title: "List recent Flow Plus jobs",
    description: "The last 20 direct Flow Plus jobs (videos, pictures, sounds, upscales), newest first, with their files. (flow_* work: flow_assets.)",
    shape: {},
    async run() {
      const jobs = readdirSync(JOBS)
        .filter((f) => f.endsWith(".json"))
        .flatMap((f) => {
          try {
            const job = JSON.parse(readFileSync(join(JOBS, f), "utf8"));
            return job?.id ? [job] : [];
          } catch {
            return [];
          }
        })
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 20)
        .map((j) => ({ job_id: j.id, kind: j.kind ?? "video", model: j.model, title: j.title, status: j.status, files: j.files ?? (j.file ? [j.file] : undefined), cost: j.kind === "upscale" ? "free" : money(j.cost ?? j.estimate), error: j.error }));
      return text(jobs.length ? jobs : "Nothing yet.");
    },
  },
  {
    name: "list_models",
    title: "Every picture, video, voice and music model",
    description: "Lists what Flow Plus can make with: Google's own Flow models (flow_generate, Flow credits) and the newest outside models (direct tools, or by name in flow_generate), with versions, sizes, lengths, prices, voices and whether a key is saved. Give model for one model's full detail and voices.",
    shape: {
      kind: z.enum(["video", "image", "sound"]).optional(),
      model: z.string().optional().describe("One model id or name, for its full detail (voices, sizes, prices)"),
    },
    async run({ kind, model }) {
      if (model) {
        if (model.trim().toLowerCase() === "nano banana 3") return text({ name: "Nano Banana 3", type: "image", maker: "Google", tool: "flow_generate", scene: { type: "image", model: "Nano Banana 3", max_credits: 0 }, availability: "Requires Nano Banana 3 in your Google Flow model menu.", price: "Quoted by Flow before generation." });
        const f = ["video", "image", "sound"].map((k) => findModel(k, model)).find(Boolean);
        if (!f) return fail(`No model "${model}". Try list_models without a model.`);
        return text({ id: f.id, name: f.name, maker: f.maker, versions: f.tiers.map((t) => ({ version: t.tier || "standard", ...familyInfo(f.id, { tier: t.tier }) })) });
      }
      const google = {
        how: "flow_generate (runs in the Flow Plus app; Flow quotes the credit cost before each job, and the default cap is 0)",
        prices: "Read from Flow on Dec 21, 2026. The quote Flow gives before each job decides.",
        video: ["Veo 3.1 - Lite [Lower Priority]: 0 credits, 720p, 4, 6 or 8 s, a slower line", "Veo 3.1 - Lite: 5 credits a clip, 720p, 4, 6 or 8 s", "Omni 1.2 Flash: 3 to 15 s, 1 credit a second at 360p or 3 at 720p, a little more past 10 s"],
        image: ["Nano Banana 3 (newest, default): 0 credits", "Nano Banana 2.1 and Nano Banana 2 Lite: 0 credits"],
        sound: ["Flow voices: flow_narrate (see flow_voices), free"],
      };
      const outside = {};
      for (const k of kind ? [kind] : ["video", "image", "sound"]) {
        outside[k] = TYPES[k].flatMap((t) => catalog()[t] ?? []).map((f) => {
          const info = familyInfo(f.id) ?? {};
          return {
            id: f.id, name_in_flow_menu: f.type === "video" || f.type === "image" ? f.name : undefined, type: f.type,
            versions: f.tiers.map((t) => t.tier || "standard"), key_saved: Boolean(routeOf(f.id, f.tiers[0].tier)),
            ...(f.type === "video" ? { sizes: info.allResolutions, seconds: lengths(info.durations),
              dollars_per_second: Object.fromEntries(Object.entries(info.prices ?? {}).map(([r, p]) => [r, p.sound ? +p.sound.toFixed(4) : NO_PRICE])) } : {}),
            ...(f.type === "image" ? { sizes: info.resolutions?.length ? info.resolutions : undefined, takes_input_pictures: info.inputImages, dollars_per_picture: info.costs !== undefined ? pictureDollars(info.costs) : info.perImage ?? "see OpenRouter" } : {}),
            ...(f.type === "speech" ? { voices: (info.voices ?? []).length, dollars_per_1000_letters: info.perChar != null ? +(info.perChar * 1000).toFixed(4) : undefined } : {}),
          };
        });
      }
      return text({ google_flow: kind ? { how: google.how, prices: google.prices, [kind]: google[kind] } : google, flow_plus: { how: "generate_video / generate_image / generate_sound (paid on the maker's key or OpenRouter)", ...outside }, list_updated: day(catalog().updated ?? 0) });
    },
  },
];
for (const t of tools) t.inputSchema = z.toJSONSchema(z.object(t.shape));
// Every agent reads this, skill or not: the outside models always cost dollars.
const PAID = "Paid: ask the user and wait for approval before calling. ";
// Built fresh on every list, so the model names in a description are the ones in the catalog right now.
const describe = (t) => (t.name.startsWith("generate_") ? PAID : "") + (typeof t.description === "function" ? t.description() : t.description);

const server = new Server({ name: "flow-plus-tools", version: "0.3.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => ({ name: t.name, title: t.title, description: describe(t), inputSchema: t.inputSchema, annotations: t.annotations })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  const own = tools.find((t) => t.name === name);
  if (!own) return fail(`Unknown tool ${name}.`);
  const parsed = z.object(own.shape).safeParse(args);
  if (!parsed.success) return fail(`Bad input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
  try {
    return await own.run(parsed.data);
  } catch (e) {
    return fail(`${name} failed: ${e?.message ?? e}`);
  }
});

// mcp.mjs closes this helper's input when it swaps in new code or stops: leave once every job made here is saved.
process.stdin.once("end", async () => {
  await Promise.allSettled([...running.values()]);
  process.exit(0);
});

process.stdout.on("error", () => {}); // an answer written after mcp.mjs let go must not stop a job half way

await server.connect(new StdioServerTransport());
