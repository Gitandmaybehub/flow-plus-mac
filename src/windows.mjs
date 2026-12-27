// Background Flow Plus windows the user never sees: the agents' one while they work and the phone's one while it is in use.
// Both sit off the screen (made at left -12000, of which Chrome keeps a sliver in the bottom left corner).
//
// What the Mac and Chrome do by themselves when Flow Plus comes to the front (measured on 2026-12-21):
//  - A hidden app that shows again gets every window moved onto the screen, the ones parked beside it too.
//  - Chrome answers a click on the Dock icon with a window of its own kind, which the agents' one is, and skips app
//    windows like his (see newtab.mjs). The agents' window then has the keyboard.
//  - With his window closed, there is nothing to see.
// So each time lsappinfo (part of macOS) says Flow Plus came to the front, the hidden windows go back off the screen and
// his own window gets the keyboard, or opens when it was closed. And when his window closes while hidden ones are left,
// Flow Plus steps back like an app he quit: the Mac hides it, the next app comes forward, and the hidden windows keep
// working.

import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OFF_SCREEN = { left: -12000, top: 5000 };

// Every app that comes to the front, one report each, until it is stopped.
const macListener = () => spawn("/usr/bin/lsappinfo", ["listen", "+becameFrontmost", "forever"], { stdio: ["ignore", "pipe", "ignore"] });
const macHide = (appId) =>
  spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); const all = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(${JSON.stringify(String(appId))}); for (let i = 0; i < all.count; i++) all.objectAtIndex(i).hide`], { stdio: "ignore" }).on("error", () => {});

// Puts a window back off the screen when it is on it. Its size stays, and no window changes place with another. Chrome
// opens the phone's tall window at the top of the screen, where a strip of it shows all the way down the left edge, so
// the top counts too: a parked window only has its title bar at the very bottom.
async function park(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
    if (bounds.left > 100 - bounds.width || bounds.top < 200) await cdp.send("Browser.setWindowBounds", { windowId, bounds: OFF_SCREEN });
  } finally {
    cdp.detach().catch(() => {});
  }
}
// A page too busy to answer counts as focused: nothing is moved then.
const hasFocus = (page) => Promise.race([page.evaluate(() => document.hasFocus()).catch(() => false), sleep(700).then(() => true)]);

// pages(): every open window. isHidden(page): is it the agents' or the phone's? open(): opens a window for him.
// Call settle() after a window opens, loads or closes, and stop() when the app is gone.
export function startWindows({ appId, pages, isHidden, open, log = () => {}, listen = macListener, hide = macHide, looks = [0, 300, 600] }) {
  let watch = null; // the running listener, only while there are hidden windows
  let inFront = false;
  let alone = false; // only hidden windows are left, and Flow Plus stepped back
  let openedAt = 0;
  let last = Promise.resolve();

  async function sorted() {
    const his = [];
    const hidden = [];
    for (const p of pages()) if (!p.isClosed()) ((await isHidden(p)) ? hidden : his).push(p);
    return { his, hidden };
  }
  const parkAll = (hidden) => Promise.all(hidden.map((p) => park(p).catch(() => {}))); // one that closes meanwhile is fine

  // One window for him, however many times this is asked while it opens.
  function openOnce() {
    if (Date.now() - openedAt < 15_000) return;
    openedAt = Date.now();
    open();
  }

  // The window he gets can only be put right after Chrome has answered the click, so this looks a few times.
  async function cameForward() {
    for (const wait of looks) {
      await sleep(wait);
      const { his, hidden } = await sorted();
      if (!hidden.length) return;
      await parkAll(hidden);
      if (!inFront) return; // he is already in another app
      if (!his.length) {
        if (Date.now() - openedAt >= 15_000) log("Flow Plus came to the front with his window closed: opened again");
        openOnce();
        continue;
      }
      const real = his.filter((p) => /^https?:/.test(p.url()));
      if (real.length && !(await Promise.all(real.map(hasFocus))).includes(true) && inFront) await real[0].bringToFront().catch(() => {});
    }
  }

  function start() {
    if (watch) return;
    const mine = (watch = listen());
    const over = () => watch === mine && (watch = null);
    mine.on("error", over);
    mine.on("exit", over);
    mine.stdout.on("data", (said) => {
      const front = [...String(said).matchAll(/"CFBundleIdentifier"="([^"]*)"/g)].at(-1)?.[1];
      if (watch !== mine || !front) return;
      inFront = front === appId;
      if (!inFront) return;
      alone = false; // the Mac shows it again
      cameForward().catch((e) => log("could not put the Flow Plus windows right", String(e?.message ?? e)));
    });
  }
  function stop() {
    const was = watch;
    watch = null;
    was?.kill();
    inFront = alone = false;
    openedAt = 0;
  }

  async function look() {
    const { his, hidden } = await sorted();
    if (!hidden.length) return stop();
    start();
    await parkAll(hidden);
    if (his.length) {
      alone = false;
      openedAt = 0;
      return;
    }
    // Stepped back already, or his window is on its way, or it came up while this looked.
    if (alone || Date.now() - openedAt < 15_000 || pages().length !== hidden.length) return;
    alone = true;
    hide(appId);
  }
  // One look at a time, so an older one never hides a window that has just opened.
  const settle = () => (last = last.then(look).catch((e) => log("could not look at the Flow Plus windows", String(e?.message ?? e))));

  return { settle, stop, openOnce };
}
