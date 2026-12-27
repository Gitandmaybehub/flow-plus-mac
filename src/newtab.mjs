// Closes the plain "New Tab" window Chrome opens when the Flow Plus Dock icon is clicked while Flow Plus runs.
//
// Why Chrome opens it: on a Dock click Chrome looks only for its own browser windows and skips app windows, which is
// what the Flow Plus window is (Chrome's chrome/browser/app_controller_mac.mm, applicationShouldHandleReopen and
// GetBrowserWindows). Finding none, it opens a new browser window with a New Tab page. Cmd+N and Cmd+T do the same.
// Chrome has no setting to turn that off, so Flow Plus closes the tab the moment Chrome reports it, then shows its
// own window. Waiting for Playwright to set the tab up first, as before, left it on the screen for about a third of a
// second (measured on 2026-12-16). Closed here, it is gone in about a tenth of a second, and a 60 frames a second
// screen recording showed no frame of it.
//
// The same watch keeps links out of Flow Plus. The page script (ui.js) hands a link to his own browser before anything
// opens. One that gets past it (a link in a frame of another site, or "Open link in new tab") would show in a window
// with Chrome tabs: that window is closed here and the link opens in his browser.

export const isNewTab = (url) => /^(chrome:\/\/(newtab|new-tab-page)|chrome-search:\/\/local-ntp)/.test(String(url ?? ""));

// cdp: a browser-wide Chrome DevTools session (Playwright's newBrowserCDPSession). show: brings the Flow Plus window
// forward, or opens one. It runs after a New Tab is closed. A New Tab that is the only window waits for show() to
// open a Flow Plus window first, so Flow Plus is never left with no window (closing the last one quits it).
// link(url, openerId): opens a web address in his own browser. It returns false to leave that window alone.
export async function closeNewTabs(cdp, { show = async () => {}, link = () => false, log = () => {}, waitMs = 10_000 } = {}) {
  const others = new Set(); // every other page Chrome has open
  const looked = new Set(); // pages that were open before, or whose first web address was seen
  let started = false;
  const handled = new Set();
  const waiting = [];
  const close = (id) =>
    cdp.send("Target.closeTarget", { targetId: id }).catch((e) => log("could not close a New Tab window", String(e?.message ?? e)));
  const showSafely = () => Promise.resolve().then(show).catch((e) => log("could not show the Flow Plus window", String(e?.message ?? e)));

  // A new window that starts on another site, or that a Flow page opened. Google's sign-in window has to stay.
  const strayLink = ({ targetId: id, url, openerId }) => {
    if (!started) looked.add(id);
    if (looked.has(id) || !/^https?:/.test(url)) return false;
    looked.add(id);
    const site = new URL(url).hostname;
    if (site === "accounts.google.com" || (site === "flow.google.com" && !openerId)) return false;
    return link(url, openerId) !== false;
  };

  const seen = (info) => {
    if (info?.type !== "page") return;
    const id = info.targetId;
    if (!handled.has(id) && strayLink(info)) {
      handled.add(id);
      others.delete(id);
      close(id);
      return;
    }
    if (!isNewTab(info.url)) {
      if (!handled.has(id)) others.add(id);
      if (waiting.length) waiting.splice(0).forEach((done) => done());
      return;
    }
    others.delete(id);
    if (handled.has(id)) return;
    handled.add(id);
    if (others.size) {
      close(id).then(showSafely);
      return;
    }
    // The only window: open the Flow Plus window, then close this one once that is there.
    const opened = new Promise((done) => {
      waiting.push(done);
      setTimeout(done, waitMs).unref?.();
    });
    showSafely();
    opened.then(() => close(id));
  };

  cdp.on("Target.targetCreated", (e) => seen(e.targetInfo));
  cdp.on("Target.targetInfoChanged", (e) => seen(e.targetInfo));
  cdp.on("Target.targetDestroyed", (e) => {
    for (const set of [others, handled, looked]) set.delete(e.targetId);
  });
  // Chrome also reports the pages already open, so a New Tab left from before is closed too.
  await cdp.send("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }] });
  started = true;
}
