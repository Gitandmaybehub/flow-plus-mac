// What Flow Plus adds to Flow's pages (src/ui.js), tried in a hidden test browser on made-up Flow pages. Nothing here
// reaches the internet, Google or the Flow Plus app: every address is answered by this file.
// Covers: the picked models stay picked, also with a clip in the prompt, the agents' window has picks of its own, links
// go to his own browser, the Settings rows, and the clip cards in a chat.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { chromium } from "playwright-core";

const CHROME = [
  process.env.FLOWPLUS_TEST_CHROME,
  join(homedir(), ".flow-plus/chrome/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
  join(homedir(), "Applications/Flow Plus.app/Contents/MacOS/Flow Plus Engine"),
  join(homedir(), ".cache/robot-chrome/Robot Chrome.app/Contents/MacOS/Google Chrome for Testing"),
  "/usr/bin/google-chrome",
].find((f) => f && existsSync(f));
const skip = CHROME ? false : "no test browser here (Robot Chrome or Google Chrome)";
const SCRIPT = readFileSync(join(import.meta.dirname, "..", "src", "ui.js"), "utf8");
const PICKS = "flow-prompt-box-settings";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const CHAT = "22222222-2222-4222-8222-222222222222";
const STATE = { families: {}, order: {}, options: {}, keys: { openrouter: { name: "OpenRouter" } }, lastFamily: null, lastSound: null, sounds: [] };

let browser, context, body, answers;
const calls = [];
const asked = (cmd) => calls.filter(([c]) => c === cmd).map(([, arg]) => arg);
async function until(what, check, ms = 5000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 30))) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) assert.fail(`Timed out waiting for: ${what}`);
  }
}
// A window with the Flow Plus page script in it. helper: false is Flow Plus with its helper down.
async function newContext(helper = true) {
  const c = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await c.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><title>x</title></head><body>${new URL(route.request().url()).hostname === "flow.google.com" ? body : "another site"}</body></html>` }));
  if (helper) await c.exposeFunction("__flowPlus", (cmd, arg) => {
    calls.push([cmd, arg]);
    return cmd === "state" ? { ...STATE, ...answers.state } : (answers[cmd]?.(arg) ?? null);
  });
  await c.addInitScript({ content: SCRIPT });
  return c;
}
async function open(path = `/project/${PROJECT}`, from = context) {
  const page = await from.newPage();
  page.on("pageerror", (e) => assert.fail(`the page script broke: ${e.message}`));
  await page.goto(`https://flow.google.com${path}`);
  return page;
}
const get = (page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), PICKS);
const set = (page, picks) => page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [PICKS, picks]);

before(async () => {
  if (!skip) browser = await chromium.launch({ executablePath: CHROME, headless: true });
});
after(() => browser?.close());
beforeEach(async () => {
  if (skip) return;
  await context?.close();
  Object.assign(calls, { length: 0 });
  answers = {};
  body = "<p>Flow</p>";
  context = await newContext();
});

const OMNI = { videoModelFamilyId: "macaron_cookie", imageModelFamilyId: "paper_volcano", aspectRatio: "LANDSCAPE", outputCount: 1 };
const WAN = { ...OMNI, videoModelFamilyId: "wan_3_0" };

test("an agent picking a model in its own window leaves his picks alone, also after a reload", { skip }, async () => {
  const his = await open();
  await get(his); // Flow reads them once when it starts
  await set(his, WAN);
  const agents = await open();
  await agents.evaluate(() => sessionStorage.setItem("flowMcpRobot", "1")); // the way flow-mcp tags its window
  await agents.reload();
  assert.equal(await get(agents), null, "the agents' window starts on Google's own models, never on a paid one he picked");
  await set(agents, { ...OMNI, aspectRatio: "PORTRAIT", outputCount: 4 });
  assert.deepEqual(await get(his), WAN);
  await his.reload();
  await agents.reload();
  assert.deepEqual(await get(his), WAN);
  assert.deepEqual(await get(agents), { ...OMNI, aspectRatio: "PORTRAIT", outputCount: 4 });
});

test("two windows of his: a change in one does not undo a change made in the other", { skip }, async () => {
  const [mac, phone] = [await open(), await open()];
  await set(mac, OMNI);
  await phone.reload();
  await get(mac);
  await get(phone);
  await set(mac, WAN);
  await set(phone, { ...OMNI, outputCount: 2 }); // Flow writes the whole set this window knows, the old model included
  assert.deepEqual(await get(mac), { ...WAN, outputCount: 2 });
});

test("a pick Google drops comes back when Flow is opened again", { skip }, async () => {
  const page = await open();
  await get(page);
  await set(page, WAN);
  await page.evaluate((k) => localStorage.removeItem(k), PICKS);
  await page.reload();
  assert.deepEqual(await get(page), WAN);
});

test("a new default from Settings is picked for the next clip too, and Flow is told", { skip }, async () => {
  const page = await open();
  await get(page);
  await set(page, OMNI);
  const told = await page.evaluate((k) => {
    const heard = [];
    addEventListener("storage", (e) => heard.push(e.key));
    __flowPlusPicked({ video: "seedance_2_5" });
    return heard;
  }, PICKS);
  assert.deepEqual(told, [PICKS]);
  assert.deepEqual(await get(page), { ...OMNI, videoModelFamilyId: "seedance_2_5" });
});

test("a sound that is done after Voice and music was closed does not start playing", { skip }, async () => {
  const sound = { name: "Voice", type: "speech", makerName: "OpenAI", route: "openrouter", tiers: [], voices: [] };
  answers.state = { families: { voice: sound }, order: { speech: ["voice"], music: [] } };
  let done;
  answers.makeSound = () => new Promise((resolve) => (done = () => resolve({ ok: true, name: "a.mp3", message: "Saved." })));
  const page = await open();
  await page.evaluate(() => {
    window.played = [];
    HTMLMediaElement.prototype.play = function () {
      window.played.push(this.src);
      return Promise.resolve();
    };
  });
  const card = page.locator('[aria-label="Flow Plus voice and music"]');
  for (const closed of [false, true]) {
    done = null;
    await page.evaluate(() => void window.__flowPlusOpenSounds());
    await card.locator("textarea").fill("Hello there");
    await card.getByRole("button", { name: "Make voice-over" }).click();
    await until("the sound being made", () => done);
    if (closed) await card.getByRole("button", { name: "Close" }).click();
    done();
    if (closed) await page.waitForTimeout(300);
    else await until("the sound playing", () => page.evaluate(() => window.played.length === 1));
  }
  assert.equal(await page.evaluate(() => window.played.length), 1, "it plays with the window open, and stays quiet once closed");
});

const LINKS = `
  <a id="same" href="/changelogs">same window</a>
  <a id="blank" target="_blank" href="https://policies.google.com/terms"><b>terms</b></a>
  <a id="signin" target="_blank" href="https://accounts.google.com/signin">sign in</a>
  <a id="file" target="_blank" download href="https://example.com/a.mp4">file</a>
  <a id="mail" target="_blank" href="mailto:someone@example.com">mail</a>
  <a id="own" target="_blank" href="https://example.com/own" onclick="event.preventDefault()">Flow handles it</a>
  <button id="open" onclick="window.opened = window.open('/flow')">About Flow</button>
  <button id="opensignin" onclick="window.opened = window.open('https://accounts.google.com/x')">Sign in</button>`;

test("links that would open a new page go to his own browser, and no new page opens", { skip }, async () => {
  body = LINKS;
  const page = await open();
  await page.click("#blank b");
  await page.click("#same", { button: "middle" });
  await page.click("#same", { modifiers: ["Shift"] });
  await page.click("#open");
  await until("the four links", () => asked("openLink").length === 4);
  assert.deepEqual(asked("openLink"), ["https://policies.google.com/terms", "https://flow.google.com/changelogs", "https://flow.google.com/changelogs", "https://flow.google.com/flow"]);
  await page.click("#own");
  await page.click("#same");
  await page.waitForURL("**/changelogs"); // a plain click stays in the window
  assert.equal(asked("openLink").length, 4);
  assert.equal(context.pages().length, 1);
});

test("Google's sign-in window still opens in Flow Plus, and links work with the helper down", { skip }, async () => {
  body = LINKS;
  const page = await open();
  for (const button of ["#signin", "#opensignin"]) {
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click(button)]);
    assert.match(popup.url() === "about:blank" ? (await popup.waitForURL(/accounts/), popup.url()) : popup.url(), /^https:\/\/accounts\.google\.com\//);
    await popup.close();
  }
  assert.deepEqual(asked("openLink"), []);
  const down = await newContext(false);
  const alone = await open("/", down);
  const [popup] = await Promise.all([down.waitForEvent("page"), alone.click("#blank")]);
  assert.ok(popup, "a link did nothing at all while the helper was down");
  await down.close();
});

test("Settings gets the two Flow Plus rows once, and a row opens its screen", { skip }, async () => {
  body = `<flow-settings-dialog><button mat-dialog-close onclick="this.closest('flow-settings-dialog').remove()">x</button><nav class="settings-nav">
    ${["General", "Agent", "Memory"].map((t) => `<button class="settings-nav-item" role="tab"><mat-icon class="settings-nav-icon">x</mat-icon><span class="settings-nav-label">${t}</span></button>`).join("")}
    <div class="settings-nav-divider"></div>
    <button class="settings-nav-item"><mat-icon class="settings-nav-icon">info</mat-icon><span class="settings-nav-label">About Flow</span></button></nav></flow-settings-dialog>`;
  const page = await open();
  await page.waitForSelector(".fp-screen");
  await page.evaluate(() => document.body.append("something changed"));
  await page.waitForTimeout(150);
  assert.deepEqual(await page.locator(".settings-nav-label").allTextContents(), ["General", "Agent", "Memory", "API keys", "Voice and music", "About Flow"]);
  await page.click(".fp-screen >> text=API keys");
  await page.waitForSelector(".fp-card[role=dialog]");
  assert.equal(await page.locator("flow-settings-dialog").count(), 0, "Flow's Settings stayed open behind the keys screen");
});

// Flow draws a chat after its page is there, so the answer is added the same way.
async function openChat(html) {
  const page = await open(`/project/${PROJECT}/chat/${CHAT}`);
  await page.evaluate((h) => document.body.insertAdjacentHTML("beforeend", h), answer(html));
  return page;
}
const answer = (html) => `<flow-chat-feed><flow-a2ui-text><flow-markdown-content><div class="markdown-container">${html}</div></flow-markdown-content></flow-a2ui-text></flow-chat-feed>`;
const block = (prompt) => `[Flow Plus clip]<br>prompt: ${prompt}<br>seconds: 4<br>[end]`;
const info = (prompt, more = {}) => ({ prompt, model: "Wan 3.0", seconds: 4, shape: "16:9", size: "720p", count: 1, route: "openrouter", price: [0.4, 0.4], made: false, tiles: [], ...more });

test("a shot written for Flow Plus shows as a card with its price, and nothing is made until Make is pressed", { skip }, async () => {
  let made = false; // the helper takes a moment to start a clip, then says it is made
  answers = { cards: ({ texts }) => texts.map(() => info("a red car", { made })), makeCards: () => new Promise((r) => setTimeout(() => r((made = true)), 300)) };
  const page = await openChat(`<p>One clean shot.</p><p>${block("a red car")}</p>`);
  await page.waitForSelector(".fp-clip .fp-btn");
  assert.equal(await page.locator(".fp-clip-prompt").textContent(), "a red car");
  assert.deepEqual(await page.locator(".fp-clip-info > div").allTextContents(), ["Wan 3.0 \u00b7 4s \u00b7 16:9 \u00b7 720p", "About $0.40, paid on your OpenRouter key"]);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /\[Flow Plus|\[end\]|seconds:/, "the raw words of the block are on the page");
  assert.match(await page.evaluate(() => document.body.innerText), /One clean shot\./);
  await page.waitForTimeout(200);
  assert.deepEqual(asked("makeCards"), []);
  await page.click(".fp-clip .fp-btn");
  await until("the order", () => asked("makeCards").length);
  const [order] = asked("makeCards");
  assert.deepEqual([order.chatId, order.projectId, order.which, order.texts.length], [CHAT, PROJECT, [0], 1]);
  for (const when of ["while it starts", "once it is on its way"]) {
    assert.deepEqual(await page.locator(".fp-clip .fp-btn").evaluate((b) => [b.disabled, b.textContent]), [true, "Making..."], `Make could be pressed again ${when}`);
    await page.waitForTimeout(500);
  }
  assert.equal(asked("makeCards").length, 1);
});

test("two shots get one price and one button for both, and one that is still being written has no button", { skip }, async () => {
  answers = { cards: ({ texts }) => texts.map((t, i) => info(["one", "two"][i])), makeCards: () => true };
  const page = await openChat(`<p>${block("one")}</p><p>${block("two")}</p><p>[Flow Plus clip]<br>prompt: thr</p>`);
  await page.waitForSelector(".fp-all .fp-btn");
  assert.equal(await page.locator(".fp-clip").count(), 3);
  assert.equal(await page.locator(".fp-clip .fp-btn").count(), 2);
  assert.equal(await page.locator(".fp-clip-prompt").last().textContent(), "thr");
  assert.equal(await page.locator(".fp-all").innerText().then((t) => t.replace(/\s+/g, " ")), "About $0.80, paid on your OpenRouter key Make all 2");
  await page.click(".fp-all .fp-btn");
  await until("the order", () => asked("makeCards").length);
  assert.deepEqual(asked("makeCards").map((o) => o.which), [[0, 1]]);
});

test("a shot the model cannot make says why, and one with no key offers to add it", { skip }, async () => {
  answers = { cards: () => [info("one", { problem: "Mischief 2 can't start from a picture." }), info("two", { route: null, price: null })] };
  const page = await openChat(`<p>${block("one")}</p><p>${block("two")}</p>`);
  await page.waitForSelector("text=Add key");
  assert.match(await page.locator(".fp-clip").first().innerText(), /Mischief 2 can't start from a picture\./);
  assert.equal(await page.locator(".fp-clip").first().locator("button").count(), 0);
  assert.equal(await page.locator(".fp-all").count(), 0);
  await page.click("text=Add key");
  await page.waitForSelector(".fp-card[role=dialog]");
});

// ---- a clip in the prompt ----
// A small made-up Flow that does what the real one did on 2026-12-21: with a clip it takes the model that made the clip,
// or Omni, the menus answer any click, only a real Enter sends, and a clip's own page starts over after every send.
function madeUpFlow({ kind, narrow }) {
  const NAMES = { macaron_cookie: "Omni 1.2 Flash", wan_3_0: "Wan 3.0", seedance_2_5: "Seedance 2.5", seedance_2_0: "Seedance 2.0", paper_volcano: "Nano Banana 3" };
  const TAKES_CLIPS = ["macaron_cookie", "seedance_2_5", "seedance_2_0"];
  const page = location.pathname.includes("/edit/");
  const stored = () => JSON.parse(localStorage.getItem("flow-prompt-box-settings") ?? "{}")[kind === "image" ? "imageModelFamilyId" : "videoModelFamilyId"];
  const own = () => (kind === "image" ? stored() : flow.clips.length ? (TAKES_CLIPS.includes(flow.clips[0]) ? flow.clips[0] : "macaron_cookie") : stored());
  const $ = (q) => document.querySelector(q);
  const flow = (window.flow = { clips: page ? ["wan_3_0"] : [], sent: [], menus: 0, model: null });
  const draw = () => {
    if ($("button.model-picker-trigger")) $(".mdc-button__label").firstChild.textContent = NAMES[flow.model];
    if ($(".model-select-trigger-content")) $(".model-select-trigger-content").firstChild.data = NAMES[flow.model];
    if (!page) $(".summary").textContent = narrow ? (kind === "image" ? NAMES[flow.model] : "Video \u00b7 720p \u00b7 4s") : NAMES[flow.model];
    if (!page) $("#chips").innerHTML = flow.clips.map((by, i) => `<flow-video-ingredient-chip><img alt="" src="/clip-${i}-${by}.jpg"></flow-video-ingredient-chip>`).join("");
  };
  flow.reset = () => ((flow.model = own()), draw());
  flow.add = (madeBy) => {
    const had = flow.clips.length;
    flow.clips.push(madeBy);
    had ? draw() : flow.reset();
  };
  flow.clear = () => ((flow.clips = []), flow.reset());
  const menu = (trigger) => {
    if ($("[role=menu]")) return $("[role=menu]").remove(), trigger.setAttribute("aria-expanded", "false");
    flow.menus++;
    trigger.setAttribute("aria-expanded", "true");
    const list = Object.keys(NAMES).filter((id) => (kind === "image") === (id === "paper_volcano") && (!flow.clips.length || kind === "image" || TAKES_CLIPS.includes(id)));
    $(".cdk-overlay-container").insertAdjacentHTML("beforeend", `<div role="menu" class="flow-model-picker-panel">${list.map((id) => `<button role="menuitem" data-id="${id}">${NAMES[id]}</button>`).join("")}
      ${page ? '<flow-credit-cost-label><span class="credit-cost-label"><span>Generating will use 0 credits</span></span></flow-credit-cost-label>' : ""}</div>`);
    for (const row of document.querySelectorAll("[role=menuitem]")) row.onclick = () => ((flow.model = row.dataset.id), $("[role=menu]").remove(), trigger.setAttribute("aria-expanded", "false"), trigger.focus(), draw());
  };
  const start = () => {
    document.body.innerHTML = `<div class="cdk-overlay-container"></div><div id="chips"></div><div class="ProseMirror" role="textbox" contenteditable="true"></div>
      ${page ? '<button class="model-picker-trigger" aria-expanded="false"><span class="mdc-button__label"><span></span></span><mat-icon>arrow_drop_down</mat-icon></button><flow-scene-editor-canvas></flow-scene-editor-canvas>'
        : `<button class="settings-trigger-button"><span class="summary ${narrow ? "settings-summary" : "direct-settings-summary"}"></span></button>`}`;
    if (page) {
      $("flow-scene-editor-canvas").append(Object.defineProperty(document.createElement("video"), "duration", { value: 4.04 }));
      $("button.model-picker-trigger").onclick = (e) => menu(e.currentTarget);
    } else {
      $("button.settings-trigger-button").onclick = () => {
        if ($("flow-prompt-box-settings")) return $("flow-prompt-box-settings").remove();
        $(".cdk-overlay-container").insertAdjacentHTML("beforeend", '<flow-prompt-box-settings><div class="settings-content"><button id="model" aria-expanded="false"><span class="model-select-trigger-content">x<mat-icon>arrow_drop_down</mat-icon></span></button></div></flow-prompt-box-settings>');
        $("#model").onclick = (e) => menu(e.currentTarget);
        draw();
      };
    }
    $(".ProseMirror").onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (!e.isTrusted || !e.target.textContent) return;
      flow.sent.push([flow.model, e.target.textContent]);
      e.target.textContent = "";
      if (page) flow.reset(), setTimeout(flow.reset, 250);
      else flow.clear();
    };
    flow.reset();
  };
  if (document.body) start();
  else addEventListener("DOMContentLoaded", start);
}
const TAKES_CLIPS = { macaron_cookie: "Omni 1.2 Flash", seedance_2_5: "Seedance 2.5", seedance_2_0: "Seedance 2.0" };
const SEEDANCE = { ...OMNI, videoModelFamilyId: "seedance_2_5" };
async function openFlow(picks, { path, kind = "video", narrow = false, before: first } = {}) {
  answers.state ??= { clipModels: TAKES_CLIPS };
  const page = await open(path);
  await get(page);
  await set(page, picks);
  await first?.(page);
  await page.evaluate(madeUpFlow, { kind, narrow });
  await page.click(".ProseMirror");
  return page;
}
const model = (page) => page.evaluate(() => flow.model);
const settled = (page, id) => until(`${id} in the prompt`, async () => (await model(page)) === id && !(await page.evaluate(() => document.querySelector("[role=menu], flow-prompt-box-settings"))));
const typed = (page) => page.locator(".ProseMirror").textContent();

for (const narrow of [false, true]) {
  test(`a clip in the prompt keeps his model${narrow ? ", in a narrow window too" : ""}, and no typed word gets lost`, { skip }, async () => {
    const page = await openFlow(SEEDANCE, { narrow });
    for (const madeBy of ["wan_3_0", "macaron_cookie"]) {
      await page.evaluate((by) => flow.add(by), madeBy);
      await page.keyboard.type("make it snow");
      await settled(page, "seedance_2_5");
      await until("the words", async () => (await typed(page)) === "make it snow");
      await page.keyboard.type(" a lot"); // the cursor is back at the end of the words
      assert.equal(await typed(page), "make it snow a lot");
      await page.keyboard.press("Enter");
      await until("the prompt to go out", async () => (await typed(page)) === "");
    }
    assert.deepEqual(await page.evaluate(() => flow.sent), [["seedance_2_5", "make it snow a lot"], ["seedance_2_5", "make it snow a lot"]]);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("flow-prompt-box-settings")).videoModelFamilyId), "seedance_2_5");
  });
}

test("Enter in the instant a clip goes in never sends it to Flow's own model", { skip }, async () => {
  const page = await openFlow(SEEDANCE);
  await page.keyboard.type("make it snow");
  await page.evaluate(() => flow.add("wan_3_0"));
  await page.keyboard.press("Enter");
  await settled(page, "seedance_2_5");
  assert.deepEqual((await page.evaluate(() => flow.sent)).filter(([id]) => id !== "seedance_2_5"), []);
});

test("Omni stays Omni with a clip Seedance made, and a model that can't change clips is left to Flow", { skip }, async () => {
  const page = await openFlow(OMNI);
  await page.evaluate(() => flow.add("seedance_2_5"));
  await settled(page, "macaron_cookie");
  await set(page, WAN);
  await page.evaluate(() => (flow.clear(), (flow.menus = 0), flow.add("seedance_2_5")));
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [flow.model, flow.menus]), ["seedance_2_5", 0]);
});

test("a model he picks himself with the clip in stays, also with a second clip", { skip }, async () => {
  const page = await openFlow(SEEDANCE);
  await page.evaluate(() => flow.add("wan_3_0"));
  await settled(page, "seedance_2_5");
  await page.click("button.settings-trigger-button");
  await page.click("#model");
  await page.click("[role=menuitem] >> text=Omni 1.2 Flash");
  await page.click("button.settings-trigger-button");
  await page.evaluate(() => ((flow.menus = 0), flow.add("macaron_cookie")));
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [flow.model, flow.menus]), ["macaron_cookie", 0]);
  await page.evaluate(() => flow.clear());
  await page.evaluate(() => flow.add("wan_3_0")); // a fresh prompt is back on his usual model
  await settled(page, "seedance_2_5");
});

test("a click while the model is picked again still counts", { skip }, async () => {
  const page = await openFlow(SEEDANCE);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<button id="other" style="position:fixed;right:0;bottom:0" onclick="window.clicks = (window.clicks ?? 0) + 1">Other</button>');
  });
  const { x, y } = await page.locator("#other").boundingBox();
  await page.mouse.move(x + 5, y + 5);
  await page.evaluate(() => flow.add("wan_3_0"));
  await page.mouse.down();
  await page.mouse.up();
  await settled(page, "seedance_2_5");
  assert.equal(await until("the click", () => page.evaluate(() => window.clicks)), 1);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.clicks), 1);
});

test("nothing is picked in the agents' window or in a picture prompt", { skip }, async () => {
  const agents = await openFlow(SEEDANCE, { before: (p) => p.evaluate(() => sessionStorage.setItem("flowMcpRobot", "1")) });
  const pictures = [await openFlow(SEEDANCE, { kind: "image" }), await openFlow(SEEDANCE, { kind: "image", narrow: true })];
  for (const page of [agents, ...pictures]) await page.evaluate(() => flow.add("wan_3_0"));
  await agents.waitForTimeout(500);
  assert.deepEqual(await agents.evaluate(() => [flow.model, flow.menus]), ["macaron_cookie", 0]);
  for (const page of pictures) assert.deepEqual(await page.evaluate(() => [flow.model, flow.menus]), ["paper_volcano", 0]);
});

test("a clip's own page keeps his model after every change he sends, and shows its price in dollars", { skip }, async () => {
  const path = `/project/${PROJECT}/edit/${CHAT}`;
  // The page was opened before Flow's model list came in, so the helper could not name the models yet.
  answers.state = { clipModels: null, order: { video: ["seedance_2_5"] }, families: { seedance_2_5: { name: "Seedance 2.5", type: "video", route: "openrouter", tiers: [], resolutions: ["720p"], extraResolutions: [], extraAspects: [], prices: { "720p": { sound: 0.25, silent: 0.25 } } } } };
  const page = await openFlow(SEEDANCE, { path, before: () => (answers.state.clipModels = TAKES_CLIPS) });
  await settled(page, "seedance_2_5");
  await page.evaluate(() => (document.activeElement.blur(), flow.reset()));
  await settled(page, "seedance_2_5");
  await until("the cursor off the model button", () => page.evaluate(() => document.activeElement === document.body));
  await page.click("button.model-picker-trigger");
  await until("the price", async () => (await page.locator(".flow-model-picker-panel").innerText()).includes("About $1.00 to $1.50, paid on your OpenRouter key"));
  assert.equal(await page.locator("text=0 credits").isVisible(), false);
  await page.click("button.model-picker-trigger");
  const send = async (words) => {
    await page.click(".ProseMirror");
    await page.keyboard.type(words);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(700); // Flow starts over twice: at once, and when the new clip shows up
  };
  await send("add rain");
  await send("add fog");
  await page.click("button.model-picker-trigger");
  await page.click("[role=menuitem] >> text=Seedance 2.0");
  await send("add snow");
  await send("add wind");
  assert.deepEqual(await page.evaluate(() => flow.sent), [["seedance_2_5", "add rain"], ["seedance_2_5", "add fog"], ["seedance_2_0", "add snow"], ["seedance_2_0", "add wind"]]);
});

test("a model Flow never lets stay is not picked forever", { skip }, async () => {
  const page = await openFlow(SEEDANCE);
  await page.evaluate(() => {
    flow.add("wan_3_0");
    new MutationObserver(() => flow.model !== "macaron_cookie" && setTimeout(flow.reset, 40)).observe(document.querySelector(".summary"), { childList: true });
  });
  await page.waitForTimeout(4500);
  const menus = await page.evaluate(() => flow.menus);
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => flow.menus), menus, "the menus still open by themselves");
  assert.ok(menus <= 8, `${menus} times`);
});

test("Google account can be set and cleared in the API keys dialog", { skip }, async () => {
  body = `<flow-settings-dialog><div class="settings-nav"><button class="settings-nav-item"><mat-icon class="settings-nav-icon">tune</mat-icon><span class="settings-nav-label">General</span></button><div class="settings-nav-divider"></div></div><button mat-dialog-close>x</button></flow-settings-dialog>`;
  let current = "";
  answers.state = { googleAccount: "" };
  answers.setAccount = (val) => {
    current = val;
    answers.state = { googleAccount: current };
    return { ok: true, account: current, message: current ? `Saved ${current}.` : "Cleared.", state: { ...STATE, googleAccount: current } };
  };
  const page = await open();
  await until("API keys row", () => page.locator(".fp-screen", { hasText: "API keys" }).isVisible());
  await page.locator(".fp-screen", { hasText: "API keys" }).click();
  await until("Google account card", () => page.locator(".fp-card", { hasText: "Google account" }).isVisible());
  await page.locator(".fp-card .fp-key", { hasText: "Google account" }).locator("button", { hasText: "Set" }).click();
  await page.locator('input[aria-label="Google account email"]').fill("user@example.com");
  await page.locator(".fp-edit button", { hasText: "Save" }).click();
  await until("saved account shown", () => page.locator(".fp-card", { hasText: "user@example.com" }).isVisible());
  assert.deepEqual(asked("setAccount"), ["user@example.com"]);
  await page.locator(".fp-card .fp-key", { hasText: "Google account" }).locator("button", { hasText: "Clear" }).click();
  await until("cleared account", async () => (await page.locator(".fp-card .fp-key", { hasText: "Google account" }).locator("button", { hasText: "Set" }).isVisible()));
  assert.deepEqual(asked("setAccount"), ["user@example.com", ""]);
});
