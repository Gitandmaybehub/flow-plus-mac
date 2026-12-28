// Flow Plus on the iPhone (src/phone/index.html): Google Flow's own phone screens, with the Flow Plus models.
// Google's Flow app for the iPhone has only Google's models and hands out only Google's smaller copy of a clip, and
// iPhone Safari cannot run the helper that adds the other models. So the phone shows a Flow page that runs here, in
// the Flow Plus Chrome, in a window parked in the Mac's bottom left corner, almost all of it off the screen. That page is an ordinary Flow Plus page: it has the
// Flow Plus models, prices and full-size downloads, and it needs no second Google sign-in. Chrome sends a picture of
// the page whenever it changes (Page.startScreencast), the phone draws it, and the phone's touches and typing come back
// as Chrome touch and key events. Files Flow saves in that page go to the phone, and Flow's upload button opens the
// phone's photo picker.
//
// The window keeps drawing while it is off the screen or covered only because the Flow Plus Chrome starts with
// --disable-backgrounding-occluded-windows (app/build-app.sh, bridge.mjs openWindow). A hidden target
// (Target.createTarget hidden) would need no window, but Chrome does not draw it unless a screenshot is being taken,
// and Playwright does not see it, so Flow Plus's models and downloads would not work in it (tested 2026-11-05).
// A minimized window would show nothing on the Mac, but Chrome stops drawing it as soon as the page loads anything new
// or changes size (tested 2026-11-05), so the window stays a normal one.
//
// Chrome's live pictures are only as sharp as the Mac's own screen (1x), which looks soft on an iPhone. So when the page
// stops changing, one picture at the page's real sharpness (2x, Page.captureScreenshot) replaces the last live one.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { WebSocketServer } from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MARK = "flowplus-phone"; // window.name of the phone's page, so a restarted helper can find the old window
const SCALE = 2; // the page is drawn at 2x: sharp on the phone with half the data of 3x
const IDLE = 10 * 60_000; // the window closes 10 minutes after the phone leaves
const SETTLE = 600; // a sharp picture is taken when the page has not changed for this long (longer than a caret's blink)
const CHECK = 3000; // and after this long without a change, a sharp picture checks for a change Chrome did not send
const PART = 4 * 1024 * 1024; // files come out of the page in 4 MB parts
const KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
const TYPES = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".gif": "image/gif", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".zip": "application/zip" };
const EXT = Object.fromEntries(Object.entries(TYPES).reverse().map(([e, t]) => [t, e]));
const typeOf = (name) => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
// How big the phone draws a live picture, in its own points. Chrome says how big the picture is: in points, or in the
// page's 2x pixels when it holds the page at twice its size (see sharpen). A picture from before the phone was turned
// fits neither, so it counts like the one before.
export function drawnSize() {
  let sharp = 1;
  return ({ deviceWidth: w, deviceHeight: h }, pageWidth) => {
    if (w === pageWidth) sharp = 1;
    else if (w === pageWidth * SCALE) sharp = SCALE;
    return { w: w / sharp, h: h / sharp };
  };
}
function fileName(name, type) {
  let n = String(name ?? "").normalize("NFKD").replace(/[^\x20-\x7e]/g, "").replace(/[\\/:*?"<>|#%]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!n || n.startsWith(".")) n = "Flow " + n;
  if (!extname(n) && EXT[type]) n += EXT[type];
  return n;
}

// Runs in the phone's page only (bridge.mjs adds src/ui.js to every Flow page; this is extra).
function phoneScript(mark) {
  if (window.top !== window || window.__fpPhone) return;
  window.__fpPhone = true;
  window.name = mark;
  // Flow's "Open in the Google Flow app" bar: that app has no Flow Plus models, and this already is the phone app.
  const hide = () => {
    const s = document.createElement("style");
    s.textContent = ".smart-app-banner-container{display:none!important}";
    (document.head ?? document.documentElement).append(s);
  };
  if (document.documentElement) hide();
  else document.addEventListener("DOMContentLoaded", hide, { once: true });
  const tell = (m) => {
    try {
      window.__flowPlusPhone(m);
    } catch {}
  };
  // Flow saves a file by clicking a download link to a Blob it made. Those go to the phone instead of the Mac's
  // Downloads folder. The Blob is caught when its link is made, so nothing has to read it back through the page.
  const blobs = new Map();
  const make = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  URL.createObjectURL = function (o) {
    const u = make.call(URL, o);
    if (o instanceof Blob) {
      blobs.set(u, o);
      if (blobs.size > 40) blobs.delete(blobs.keys().next().value);
    }
    return u;
  };
  URL.revokeObjectURL = function (u) {
    blobs.delete(u);
    return revoke.call(URL, u);
  };
  const saves = new Map();
  let n = 0;
  const keep = (blob, name) => {
    const token = Date.now().toString(36) + n++;
    saves.set(token, blob);
    tell({ t: "save", token, name: String(name || ""), size: blob.size, type: blob.type || "" });
  };
  window.__fpSaveRead = async (token, start, end) => {
    const b = saves.get(token);
    if (!b) return null;
    const u8 = new Uint8Array(await b.slice(start, end).arrayBuffer());
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  window.__fpSaveDone = (token) => saves.delete(token);
  const fromData = (href) => {
    const m = href.match(/^data:([^,]*),(.*)$/s);
    if (!m) return null;
    const bin = m[1].endsWith(";base64") ? atob(m[2]) : decodeURIComponent(m[2]);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: m[1].replace(/;base64$/, "") });
  };
  const grab = (a) => {
    if (!(a instanceof HTMLAnchorElement) || !a.hasAttribute("download")) return false;
    const href = a.href;
    const blob = href.startsWith("blob:") ? blobs.get(href) : href.startsWith("data:") ? fromData(href) : null;
    if (!blob) {
      tell({ t: "toast", text: "That one was saved in Downloads on the Mac." });
      return false;
    }
    keep(blob, a.getAttribute("download"));
    return true;
  };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!grab(this)) return click.call(this);
  };
  addEventListener("click", (e) => {
    const a = e.target?.closest?.("a[download]");
    if (a && !e.defaultPrevented && grab(a)) e.preventDefault();
  }, true);
  if (navigator.share) {
    navigator.share = async (d) => {
      const files = [...(d?.files ?? [])];
      for (const f of files) keep(f, f.name);
      if (!files.length && d?.url) tell({ t: "link", url: String(d.url) });
    };
  }
  // Where the text boxes are, so a tap on one opens the phone's keyboard at once (iPhones open it only during a tap).
  const EDIT = "textarea,input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=number],input[type=password],[contenteditable=''],[contenteditable='true'],[contenteditable='plaintext-only']";
  const box = (r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  let last = "";
  let timer = 0;
  const report = () => {
    timer = 0;
    const W = innerWidth;
    const H = innerHeight;
    const fields = [];
    for (const e of document.querySelectorAll(EDIT)) {
      if (e.disabled || e.readOnly || (e.isContentEditable && e.parentElement?.isContentEditable)) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.bottom <= 0 || r.right <= 0 || r.top >= H || r.left >= W) continue;
      const hit = document.elementFromPoint(Math.min(W - 1, Math.max(0, r.left + r.width / 2)), Math.min(H - 1, Math.max(0, r.top + r.height / 2)));
      if (hit && hit !== e && !e.contains(hit) && !hit.contains(e)) continue; // under a menu or a dialog
      fields.push(box(r));
      if (fields.length >= 16) break;
    }
    const a = document.activeElement;
    let focus = null;
    if (a && a !== document.body && a.matches?.(EDIT)) {
      const empty = a.isContentEditable && (a.classList.contains("is-empty") || a.querySelector(".is-empty, .is-editor-empty") || !a.textContent.trim());
      const text = empty ? "" : String((a.isContentEditable ? a.innerText.replace(/\n$/, "") : a.value) ?? "");
      // Where the caret is, in letters from the start, so the phone's typing box can put its caret there too.
      let caret = text.length;
      try {
        if (!a.isContentEditable) caret = a.selectionEnd ?? caret;
        else if (!empty) {
          const sel = getSelection();
          if (sel.focusNode && a.contains(sel.focusNode)) {
            const r = document.createRange();
            r.selectNodeContents(a);
            r.setEnd(sel.focusNode, sel.focusOffset);
            caret = Math.min(text.length, r.toString().length);
          }
        }
      } catch {}
      focus = { box: box(a.getBoundingClientRect()), text: text.slice(0, 5000), caret, hint: a.getAttribute("enterkeyhint") || "", type: a.isContentEditable ? "text" : a.type || "text" };
    }
    const json = JSON.stringify([fields, focus]);
    if (json !== last) {
      last = json;
      tell({ t: "fields", fields, focus });
    }
  };
  const soon = () => {
    if (!timer) timer = setTimeout(report, 90);
  };
  for (const ev of ["focusin", "focusout", "input", "scroll", "resize", "transitionend", "animationend"]) addEventListener(ev, soon, true);
  const watch = () => new MutationObserver(soon).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden"] });
  if (document.documentElement) watch();
  else document.addEventListener("DOMContentLoaded", watch, { once: true });
  setInterval(soon, 1500);
}

// context(): the Flow Plus Chrome's context (null while it is closed). browser(): its Playwright browser. ready(): the
// helper is set up on it. busy(page): a clip started in that page is still being made (its window must stay open).
export function startLive({ log, context, browser, ready, openApp, test, flowUrl, home, cache, sendFile, busy, patience = 4000 }) {
  const SAVES = join(cache, "phone-saves");
  const UPLOADS = join(cache, "phone-uploads");
  const STATE = join(home, "phone.json");
  let state = {};
  try {
    state = JSON.parse(readFileSync(STATE, "utf8"));
  } catch {}
  let phone = null; // the connected phone
  let page = null; // the Flow page the phone shows
  let cdp = null; // Chrome's control link to that page
  let targetId = null; // Chrome's own name for that page
  let making = null;
  let idle = null;
  let size = { w: 393, h: 793, sh: 793 }; // the phone's screen in points (CSS pixels)
  let clock = 0; // the Mac's clock minus the phone's clock, for touch times
  let casting = false;
  let latest = null; // the newest picture of the page not yet sent
  let last = null; // the newest picture of the page, sent or not (a phone that connects gets it at once)
  let inFlight = 0; // pictures sent and not yet drawn by the phone
  let shown = ""; // "live" or "still": what the newest picture is
  let liveAt = 0; // when the last live picture came
  let stillAt = 0; // when the last sharp picture was taken (live pictures made before then are older)
  let stills = []; // the last few sharp pictures (Flow's frosted bars come out one of two ways, so one is not enough)
  let shooting = null; // the sharp picture Chrome is taking. off: the size was set again meanwhile, so it is of no use
  let fingers = 0; // on the phone's screen
  const drawn = drawnSize();
  let sharpTimer = null;
  let checkTimer = null;
  let inputAt = 0; // when the phone last touched or typed
  let fields = null; // the last text box report, for a phone that connects later
  let savedAt = 0;
  const choosers = new Map();
  const files = new Map();
  const say = (m) => {
    if (phone?.readyState === 1) phone.send(JSON.stringify(m));
  };

  // Old downloads and uploads go after a day.
  const sweep = () => {
    for (const dir of [SAVES, UPLOADS]) {
      try {
        for (const n of readdirSync(dir)) {
          const p = join(dir, n);
          if (Date.now() - statSync(p).mtimeMs > 86400_000) rmSync(p, { recursive: true, force: true });
        }
      } catch {}
    }
  };
  sweep();
  setInterval(sweep, 3600_000).unref();

  const remember = (url) => {
    state.url = url;
    if (Date.now() - savedAt < 2000) return;
    savedAt = Date.now();
    setTimeout(() => {
      const part = `${STATE}.${process.pid}.part`;
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(part, JSON.stringify(state));
        renameSync(part, STATE);
      } catch {} finally {
        rmSync(part, { force: true });
      }
    }, 2000);
  };

  // A new window in the Mac's bottom left corner, made in the background so the Mac's front window keeps focus. Chrome
  // always keeps a corner of a window on the screen; this way that is a small piece beside the Dock. 1040 tall fits
  // the tallest iPhone.
  async function openWindow(ctx) {
    const tag = randomBytes(6).toString("hex");
    if (test) {
      const p = await ctx.newPage();
      return p;
    }
    const s = await browser().newBrowserCDPSession();
    try {
      await s.send("Target.createTarget", { url: "about:blank#" + MARK + "-" + tag, newWindow: true, background: true, left: -12000, top: 5000, width: 480, height: 1040 });
    } finally {
      s.detach().catch(() => {});
    }
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(100)) {
      const p = ctx.pages().find((x) => x.url().endsWith(tag));
      if (p) return p;
    }
    throw new Error("The phone window did not open on the Mac.");
  }

  async function setUp(p) {
    const s = await p.context().newCDPSession(p);
    cdp = s;
    shooting = null;
    targetId = (await s.send("Target.getTargetInfo").catch(() => null))?.targetInfo?.targetId ?? null;
    s.on("Page.screencastFrame", (f) => {
      s.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      if (s !== cdp) return;
      // Chrome sends live pictures of its own while it takes a sharp picture, and one more just after. They show
      // nothing new, and sending them would replace the sharp picture and start another one.
      if ((shooting && !shooting.off) || (f.metadata?.timestamp ?? Infinity) * 1000 <= stillAt || (Date.now() - stillAt < 200 && inputAt < stillAt)) return;
      liveAt = Date.now();
      show({ data: f.data, ...drawn(f.metadata, size.w) }, "live");
      settle(false);
    });
    s.on("Page.screencastVisibilityChanged", (e) => log("phone page visible", e.visible));
    await s.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await s.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await fit();
    await p.exposeBinding("__flowPlusPhone", (src, m) => {
      if (src.page === p && src.frame === p.mainFrame() && /^https:\/\/flow\.google\.com\//.test(src.frame.url())) fromPage(p, m);
    });
    await p.addInitScript(phoneScript, MARK);
    p.on("filechooser", onChooser);
    p.on("popup", onPopup);
    p.on("framenavigated", (f) => {
      if (f === p.mainFrame() && f.url().startsWith("https://flow.google.com/")) remember(f.url());
    });
    p.on("crash", () => {
      log("phone page crashed, reloading");
      p.reload().catch(() => {});
    });
    p.on("close", () => {
      if (page !== p) return;
      page = null;
      cdp = null;
      casting = false;
      latest = null;
      last = null;
      fields = null;
      say({ t: "status", text: "Flow Plus closed on the Mac. Tap to open it again.", closed: true });
    });
  }

  async function ensurePage() {
    if (page && !page.isClosed()) return page;
    making ??= (async () => {
      if (!ready()) {
        if (test) throw new Error("Flow Plus is not open on the Mac.");
        say({ t: "status", text: "Opening Flow Plus on your Mac" });
        openApp();
        for (const end = Date.now() + 90_000; !ready(); await sleep(500)) if (Date.now() > end) throw new Error("Flow Plus did not open on the Mac.");
      }
      const p = await openWindow(context());
      page = p;
      try {
        await setUp(p);
        // The phone opens where it last was. With an account set (account.mjs), a saved address with no account path
        // in it (/u/N) belongs to Google's first account, so the phone starts on the set account's home page instead.
        const start = typeof flowUrl === "function" ? flowUrl() : flowUrl;
        const saved = /^https:\/\/flow\.google\.com\//.test(state.url ?? "") ? state.url : null;
        const onAccount = /^https:\/\/flow\.google\.com\/u\/\d+(?=\/|$|\?)/.test(saved ?? "") || !new URL(start).searchParams.has("authuser");
        const url = saved && onAccount ? saved : start;
        await p.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch((e) => log("phone page load", String(e?.message ?? e).slice(0, 200)));
        log("phone page open", p.url());
        return p;
      } catch (e) {
        page = null;
        cdp = null;
        p.close().catch(() => {});
        throw e;
      }
    })().finally(() => {
      making = null;
    });
    return making;
  }

  // The page is laid out at the phone's size, so Flow shows its phone screens and every point maps 1 to 1.
  const fit = async () => {
    const meanwhile = shooting;
    await cdp?.send("Emulation.setDeviceMetricsOverride", { width: size.w, height: size.h, deviceScaleFactor: SCALE, mobile: true, screenWidth: size.w, screenHeight: Math.max(size.h, size.sh) });
    if (meanwhile) meanwhile.off = true;
  };

  async function startCast() {
    if (casting || !cdp) return;
    casting = true;
    inFlight = 0;
    try {
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1400, maxHeight: 2800, everyNthFrame: 1 });
    } catch (e) {
      casting = false;
      throw e;
    }
    clearInterval(checkTimer);
    checkTimer = setInterval(() => {
      if (Date.now() - liveAt >= CHECK) sharpen(true);
    }, CHECK);
  }
  function stopCast() {
    clearInterval(checkTimer);
    clearTimeout(sharpTimer);
    if (!casting) return;
    casting = false;
    latest = null;
    cdp?.send("Page.stopScreencast").catch(() => {});
  }
  function show(f, kind) {
    latest = f;
    last = f;
    shown = kind;
    pump();
  }
  // The page's picture at its real sharpness. check: only if the page changed since the last sharp picture.
  //
  // While Chrome takes one, it holds the page at twice its size, and then puts back the size it found. Measured on
  // 2026-12-21: a tap meanwhile lands at half its place, a second one meanwhile leaves the page at twice its size for
  // good, and a keyboard that opens meanwhile is forgotten. On a busy Mac one can take many seconds. So there is one at a
  // time, none around a touch, and fit() sets the right size again: for a touch that comes meanwhile, when one takes too
  // long, and after one if the phone's size changed on the way.
  const settle = (check) => {
    clearTimeout(sharpTimer);
    sharpTimer = setTimeout(() => sharpen(check), SETTLE);
  };
  async function sharpen(check) {
    const s = cdp;
    if (!s || !casting || phone?.readyState !== 1) return;
    if (shooting && Date.now() - shooting.at < 30_000) return; // longer than that: Chrome lost it
    if (fingers || running || Date.now() - inputAt < 300) return settle(check);
    const mine = (shooting = { at: Date.now(), off: false });
    const began = size;
    const late = setTimeout(() => s === cdp && fit().catch(() => {}), patience);
    const shot = await s.send("Page.captureScreenshot", { format: "jpeg", quality: 80, optimizeForSpeed: true }).catch(() => null);
    clearTimeout(late);
    if (shooting === mine) shooting = null;
    if (s !== cdp) return;
    if (size !== began) await fit().catch(() => {});
    if (!casting) return;
    if (mine.off || size !== began) return settle(false);
    if (!shot?.data) return;
    stillAt = Date.now();
    const hash = createHash("sha1").update(shot.data).digest("hex");
    if (check && shown === "still" && stills.includes(hash)) return;
    stills = [hash, ...stills.slice(0, 3)];
    show({ data: shot.data, w: began.w, h: began.h }, "still");
  }
  // Only the newest picture goes out, and at most 2 are on the way, so a slow phone link shows fewer pictures, never old ones.
  function pump() {
    if (!latest || phone?.readyState !== 1 || inFlight >= 2) return;
    const f = latest;
    latest = null;
    const head = Buffer.from(JSON.stringify({ w: f.w, h: f.h }));
    const pre = Buffer.alloc(4);
    pre.writeUInt32LE(head.length, 0);
    phone.send(Buffer.concat([pre, head, Buffer.from(f.data, "base64")]));
    inFlight++;
  }

  // ---- what the phone sends ---------------------------------------------------------------------------------------
  const queue = [];
  let running = false;
  function queueInput(m) {
    const last = queue[queue.length - 1];
    // Finger moves that pile up while Chrome is busy are merged into the newest one.
    if (m.t === "touch" && m.type === "touchMove" && last?.t === "touch" && last.type === "touchMove") queue[queue.length - 1] = m;
    else queue.push(m);
    if (!running) runQueue();
  }
  async function runQueue() {
    running = true;
    while (queue.length) {
      const m = queue.shift();
      try {
        await input(m);
      } catch (e) {
        log("phone input failed", String(e?.message ?? e).slice(0, 200));
      }
    }
    running = false;
  }
  async function input(m) {
    const p = page;
    const s = cdp;
    if (!p || p.isClosed() || !s) return;
    if (m.t === "touch") {
      const type = ["touchStart", "touchMove", "touchEnd", "touchCancel"].includes(m.type) ? m.type : null;
      if (!type) return;
      const ending = type === "touchEnd" || type === "touchCancel";
      const touchPoints = ending ? [] : (Array.isArray(m.points) ? m.points : []).slice(0, 5).map((t) => ({ x: clamp(t.x, -50, 5000), y: clamp(t.y, -50, 5000), id: Math.abs(Math.trunc(Number(t.id) || 0)) % 10000, radiusX: 11, radiusY: 11, force: 1 }));
      if (!ending && !touchPoints.length) return;
      fingers = touchPoints.length;
      if (shooting && !shooting.off) await fit();
      const params = { type, touchPoints };
      if (Number.isFinite(m.ts)) params.timestamp = (m.ts + clock) / 1000;
      return s.send("Input.dispatchTouchEvent", params);
    }
    const presses = async (key, n) => {
      for (let i = 0; i < n; i++) await p.keyboard.press(key);
    };
    if (m.t === "edit") {
      // The phone's typing box changed. Flow's box gets the same change: the caret moves to the end of the changed
      // part (left), the old letters are deleted, the new ones typed, and the caret moves to where the phone's is (right).
      const left = Math.trunc(clamp(m.left, -5000, 5000));
      const right = Math.trunc(clamp(m.right, -5000, 5000));
      await presses(left > 0 ? "ArrowLeft" : "ArrowRight", Math.abs(left));
      await presses("Backspace", Math.trunc(clamp(m.del, 0, 5000)));
      if (m.ins) await p.keyboard.insertText(String(m.ins).slice(0, 20000));
      await presses(right > 0 ? "ArrowRight" : "ArrowLeft", Math.abs(right));
      return;
    }
    if (m.t === "caret") return presses(m.by < 0 ? "ArrowLeft" : "ArrowRight", Math.trunc(clamp(Math.abs(m.by), 0, 5000)));
    if (m.t === "key" && KEYS.has(m.key)) return p.keyboard.press(m.key);
  }

  async function fromPhone(ws, m) {
    if (ws !== phone || !m || typeof m !== "object") return;
    if (m.t === "ack") {
      inFlight = Math.max(0, inFlight - 1);
      return pump();
    }
    if (m.t === "hello" || m.t === "size") {
      if (Number.isFinite(m.now)) clock = Date.now() - m.now;
      const next = { w: Math.round(clamp(m.w, 240, 1100)), h: Math.round(clamp(m.h, 300, 2400)), sh: Math.round(clamp(m.sh, 300, 2600)) };
      const changed = next.w !== size.w || next.h !== size.h || next.sh !== size.sh;
      size = next;
      if (m.t === "size") return changed ? fit() : undefined;
      try {
        await ensurePage();
        if (ws !== phone) return;
        await fit();
        say({ t: "status", text: "" });
        if (fields) say(fields);
        // Chrome sends a picture only when the page changes, so a phone that takes over from another gets the last one.
        if (casting && last && !latest) {
          latest = last;
          pump();
        }
        await startCast();
      } catch (e) {
        log("phone page failed", String(e?.message ?? e).slice(0, 300));
        say({ t: "status", text: String(e?.message ?? e).slice(0, 160), closed: true });
      }
      return;
    }
    if (m.t === "touch" || m.t === "edit" || m.t === "key" || m.t === "caret") {
      inputAt = Date.now();
      return queueInput(m);
    }
    if (m.t === "unpick") return void choosers.delete(String(m.token));
  }

  // ---- what the page sends ----------------------------------------------------------------------------------------
  function fromPage(p, m) {
    if (p !== page || !m || typeof m !== "object") return;
    if (m.t === "fields") {
      fields = { t: "fields", fields: Array.isArray(m.fields) ? m.fields.slice(0, 16) : [], focus: m.focus ?? null };
      return say(fields);
    }
    if (m.t === "save") {
      return pull(p, m).catch((e) => {
        log("phone save failed", String(e?.message ?? e).slice(0, 200));
        say({ t: "toast", text: "Could not get that file." });
      });
    }
    if (m.t === "toast") return say({ t: "toast", text: String(m.text ?? "").slice(0, 200) });
    if (m.t === "link" && /^https?:\/\//.test(String(m.url))) return say({ t: "link", url: String(m.url).slice(0, 2000) });
  }

  // A file Flow saved: copied out of the page to the Mac, then the phone fetches it from /save.
  async function pull(p, m) {
    const token = String(m.token ?? "").replace(/\W/g, "").slice(0, 40);
    const total = Math.trunc(Number(m.size) || 0);
    if (!token || total <= 0 || total > 8 * 2 ** 30) return;
    const name = fileName(m.name, m.type);
    const id = randomBytes(12).toString("hex");
    mkdirSync(join(SAVES, id), { recursive: true });
    const file = join(SAVES, id, name);
    const fd = openSync(file, "w");
    let told = 0;
    try {
      say({ t: "saving", name, pct: 0 });
      for (let pos = 0; pos < total; pos += PART) {
        const b64 = await p.evaluate(([t, a, b]) => window.__fpSaveRead?.(t, a, b), [token, pos, Math.min(total, pos + PART)]);
        if (typeof b64 !== "string") throw new Error("The file went away.");
        writeSync(fd, Buffer.from(b64, "base64"));
        if (Date.now() - told > 250) {
          told = Date.now();
          say({ t: "saving", name, pct: Math.round((pos / total) * 100) });
        }
      }
    } finally {
      closeSync(fd);
      p.evaluate((t) => window.__fpSaveDone?.(t), token).catch(() => {});
    }
    files.set(id, file);
    log("phone save ready", name, statSync(file).size);
    say({ t: "save", url: "save/" + id + "/" + encodeURIComponent(name), name, size: statSync(file).size, type: typeOf(name) });
  }

  async function onChooser(fc) {
    if (!phone) return; // Flow's upload button does nothing on the Mac; the Mac's file picker is never shown there
    const token = randomBytes(12).toString("hex");
    const accept = (await fc.element().getAttribute("accept").catch(() => null)) ?? "";
    choosers.set(token, { chooser: fc, multiple: fc.isMultiple(), files: [] });
    say({ t: "pick", token, accept, multiple: fc.isMultiple() });
  }

  // A link that would open a new window (help pages, Google's account pages) opens on the phone instead.
  async function onPopup(pop) {
    let url = pop.url();
    for (let i = 0; i < 40 && (!url || url === "about:blank"); i++) {
      await sleep(100);
      url = pop.url();
    }
    pop.close().catch(() => {});
    if (/^https?:\/\//.test(url)) say({ t: "link", url });
  }

  function closeIdle() {
    if (phone || !page) return;
    if (busy(page)) {
      idle = setTimeout(closeIdle, 5 * 60_000);
      return;
    }
    closePage();
  }
  function closePage() {
    clearTimeout(idle);
    const p = page;
    page = null;
    cdp = null;
    casting = false;
    p?.close().catch(() => {});
  }

  // ---- the phone's link --------------------------------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  function onPhone(ws) {
    if (phone && phone !== ws) {
      try {
        phone.send(JSON.stringify({ t: "bye" }));
        phone.close(4000, "replaced");
      } catch {}
    }
    phone = ws;
    clearTimeout(idle);
    inFlight = 0;
    fingers = 0;
    ws.on("message", (data, binary) => {
      if (binary) return;
      let m;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      fromPhone(ws, m).catch((e) => log("phone message failed", String(e?.message ?? e).slice(0, 200)));
    });
    ws.on("close", () => {
      if (phone !== ws) return;
      phone = null;
      stopCast();
      clearTimeout(idle);
      idle = setTimeout(closeIdle, IDLE);
    });
    ws.on("error", () => {});
  }

  const json = (res, code, obj) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  // The phone server (bridge.mjs startPhone) hands these over: /save/<id>/<name> and /upload/<token>.
  async function route(req, res, url) {
    const save = url.pathname.match(/^\/save\/([0-9a-f]{24})\/[^/]+$/);
    if (save && (req.method === "GET" || req.method === "HEAD")) {
      let file = files.get(save[1]);
      if (!file) {
        try {
          file = join(SAVES, save[1], readdirSync(join(SAVES, save[1]))[0]);
        } catch {}
      }
      if (!file || !existsSync(file)) return json(res, 404, { error: "That file is gone." }), true;
      sendFile(req, res, file, url.searchParams.has("save"), typeOf(file));
      return true;
    }
    const up = url.pathname.match(/^\/upload\/([0-9a-f]{24})$/);
    if (up && req.method === "POST") {
      const c = choosers.get(up[1]);
      if (!c) return json(res, 410, { ok: false, message: "That upload is closed. Tap upload again." }), true;
      const dir = join(UPLOADS, up[1]);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, c.files.length + 1 + "-" + fileName(url.searchParams.get("name"), String(req.headers["content-type"] ?? "")));
      let got = 0;
      await pipeline(req, async function* (src) {
        for await (const chunk of src) {
          got += chunk.length;
          if (got > 4 * 2 ** 30) throw new Error("That file is too big.");
          yield chunk;
        }
      }, createWriteStream(file));
      c.files.push(file);
      if (url.searchParams.get("last") === "1") {
        choosers.delete(up[1]);
        await c.chooser.setFiles(c.multiple ? c.files : c.files.slice(0, 1));
        log("phone upload", c.files.length, "files");
      }
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return {
    route,
    upgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, onPhone);
    },
    isPhonePage: (p) => Boolean(p && p === page),
    isPhoneTarget: (id) => Boolean(id && page && id === targetId),
    link: (url) => say({ t: "link", url }), // opens on the phone
    connected: () => Boolean(phone),
    closePage,
    // Phone windows a previous helper left open (it closed before they did) are closed; the phone opens a new one.
    async sweepWindows(ctx) {
      for (const p of ctx.pages()) {
        if (p === page) continue;
        const name = await Promise.race([p.evaluate(() => window.name).catch(() => ""), sleep(3000).then(() => "")]);
        if (name === MARK || p.url().includes("#" + MARK)) await p.close().catch(() => {});
      }
    },
  };
}

