// Flow Plus panel. bridge.mjs adds this to every Flow page. It adds:
//  1. "API keys" to Flow's Settings: a screen to add, replace, check and remove keys.
//  2. "Voice and music" to the same place: makes voice-overs and music with the newest sound models.
//  3. Extra choices for Flow Plus models in Flow's own prompt settings panel: the model's version (Lite, Pro, Prime...),
//     which key pays (the maker's own or OpenRouter), more shapes, extra sizes, a length slider for every second,
//     sound on/off, seed, Wan prompt rewrite, and the price in dollars.
//  4. Hides Flow's "4K Upscaled" download row for Flow Plus clips (1080p is upscaled on the Mac, see bridge.mjs).
//  5. Makes Flow's Download hand out the full-quality file of Flow Plus clips (Google keeps only a smaller copy).
//  6. In a Flow Agent chat: a card with the price and Make in place of each shot written for Flow Plus (clipblock.mjs).
//  7. Links that would open a new page open in your default browser, so Flow Plus never shows a window with Chrome tabs.
//  8. Keeps the picked video model when a clip goes into the prompt (Flow would switch to Omni, for credits).
// Extra choices are saved by the bridge (~/.flow-plus/options.json) and used on the next Generate.
// Flow blocks innerHTML (Trusted Types), so everything here is built with createElement. Flow's own rows are copied
// with cloneNode so the copies keep Flow's exact look.
(() => {
  if (window.top !== window || location.hostname !== "flow.google.com" || window.__flowPlusUi) return;
  window.__flowPlusUi = true;

  // ---- the models picked for /video and /image stay picked --------------------------------------------------------
  // Flow keeps those picks in one localStorage entry that all of its windows share, and any change in a window writes
  // that window's whole set. So the agents' window (flow-mcp tags it in sessionStorage) kept putting Google's models
  // over your picks. Now a window writes only what changed in it, and the agents' window
  // has an entry of its own. That one starts empty, on Google's own models: with a paid model in it, a clip an agent
  // asks for would cost real dollars. Google can also drop a pick when a new model comes out: a dropped one is put back.
  const PICKS = "flow-prompt-box-settings";
  const store = window.localStorage;
  const { getItem, setItem } = Storage.prototype;
  const parsed = (text) => {
    try {
      return JSON.parse(text) ?? {};
    } catch {
      return {};
    }
  };
  const forAgents = () => Boolean(getItem.call(sessionStorage, "flowMcpRobot"));
  let mine = null; // the set as this window last had it
  const savePicks = (set) => [PICKS, "flow-plus-picks"].forEach((key) => setItem.call(store, key, JSON.stringify(set)));
  if (!forAgents()) {
    const kept = parsed(getItem.call(store, "flow-plus-picks"));
    const now = parsed(getItem.call(store, PICKS));
    if (Object.keys(kept).some((k) => now[k] === undefined)) savePicks({ ...kept, ...now });
  }
  Storage.prototype.getItem = function (key) {
    if (this !== store || key !== PICKS) return getItem.apply(this, arguments);
    const text = getItem.call(store, forAgents() ? "flow-plus-agents-picks" : PICKS);
    mine ??= parsed(text);
    return text;
  };
  Storage.prototype.setItem = function (key, value) {
    if (this !== store || key !== PICKS) return setItem.apply(this, arguments);
    if (forAgents()) return setItem.call(store, "flow-plus-agents-picks", value);
    const next = parsed(value);
    const now = parsed(getItem.call(store, PICKS));
    for (const [k, v] of Object.entries(next)) if (JSON.stringify(v) !== JSON.stringify(mine?.[k])) now[k] = v;
    mine = next;
    savePicks(now);
  };
  // A new default model in Settings > Agent (bridge.mjs learnPicks): /video and /image start on it too.
  window.__flowPlusPicked = ({ image, video }) => {
    const now = parsed(getItem.call(store, PICKS));
    if (image) now.imageModelFamilyId = image;
    if (video) now.videoModelFamilyId = video;
    savePicks(now);
    window.dispatchEvent(new StorageEvent("storage", { key: PICKS, storageArea: store })); // Flow reads it again
  };

  // Short maker names for buttons, so long names like "Alibaba Cloud Model Studio" are not cut off.
  const SHORT_MAKER = { "Alibaba Cloud Model Studio": "Alibaba", "Black Forest Labs": "BFL", "Google Gemini API": "Google" };
  const shortMaker = (n) => SHORT_MAKER[n] ?? n;
  const ASPECT_ICON = { "16:9": "crop_16_9", "9:16": "crop_9_16", "1:1": "crop_square", "4:3": "crop_landscape", "3:4": "crop_portrait", "21:9": "panorama" };
  let S = null; // { families, order, options, keys, lastFamily, lastSound, sounds } from the bridge
  let lastFam = null;

  const api = (cmd, arg = null) => {
    if (typeof window.__flowPlus !== "function") return Promise.reject(new Error("The Flow Plus helper is not running. Quit and reopen Flow Plus."));
    return window.__flowPlus(cmd, arg);
  };
  const refresh = async () => {
    try {
      S = await api("state");
      if (lastFam === null) lastFam = S.lastFamily ?? null;
    } catch {}
    schedule();
    return S;
  };

  // ---- links open in your default browser ----------------------------------------------------------------------
  // The engine under Flow Plus would show the new page in a window with Chrome tabs. Google's sign-in window has to
  // stay in Flow Plus. What gets past this (a link in a frame of another site) is caught in newtab.mjs.
  const webLink = (href) => {
    try {
      const url = new URL(href, location.href);
      return /^https?:$/.test(url.protocol) && url.hostname !== "accounts.google.com" ? url.href : null;
    } catch {
      return null;
    }
  };
  const openLink = (url) => api("openLink", url).catch((e) => console.warn("Flow Plus link:", e.message));
  const helperUp = () => typeof window.__flowPlus === "function";
  const windowOpen = window.open;
  window.open = function (href) {
    const url = href && helperUp() ? webLink(href) : null;
    if (!url) return windowOpen.apply(this, arguments);
    openLink(url);
    return null;
  };
  for (const kind of ["click", "auxclick"])
    window.addEventListener(kind, (e) => {
      const a = e.composedPath().find((n) => n instanceof HTMLAnchorElement && n.href);
      if (!a || e.defaultPrevented || e.button > 1 || a.hasAttribute("download") || !helperUp()) return;
      const url = a.target === "_blank" || e.button === 1 || e.metaKey || e.shiftKey ? webLink(a.href) : null;
      if (!url) return;
      e.preventDefault();
      openLink(url);
    });

  // ---- tiny DOM helpers ----------------------------------------------------------------------------------------
  function el(tag, props = {}, kids = []) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of [].concat(kids)) if (kid) e.append(kid);
    return e;
  }
  const icon = (name, cls = "") => el("mat-icon", { class: `mat-icon notranslate google-symbols mat-icon-no-color ${cls}`, "aria-hidden": "true", text: name });
  const setClass = (e, c, on) => {
    if (e && e.classList.contains(c) !== on) e.classList.toggle(c, on);
  };
  const setAttr = (e, a, v) => {
    if (e && e.getAttribute(a) !== v) e.setAttribute(a, v);
  };
  const setText = (e, t) => {
    if (e && e.textContent !== t) e.textContent = t;
  };
  // Whole cents, rounded half up ($0.045 is $0.05; toFixed alone shows $0.04, since 0.045 is stored a hair under it).
  const cents = (n) => `$${(Math.round(n * 100 + 1e-9) / 100).toFixed(2)}`;
  const money = (n) => (n > 0 && n < 0.01 ? "under $0.01" : cents(n));
  // "your OpenRouter key", "your BytePlus key"...
  const keyWords = (route) => (route === "test" ? "the free test model" : S?.keys?.[route] ? `your ${S.keys[route].name} key` : "");
  const sizeLists = () => JSON.stringify((S?.order?.video ?? []).map((id) => S.families[id]?.resolutions));

  const STYLE = `
.fp-hidden{display:none!important}
.fp-quiet .cdk-overlay-container{opacity:0!important}
.fp-quiet .mat-focus-indicator::before{display:none!important}
.fp-keys-row{cursor:pointer;border-radius:12px}
.fp-keys-row:hover{background:rgba(255,255,255,.06)}
.fp-keys-row .fp-chev{opacity:.7}
.fp-caption{font-size:12px;line-height:16px;color:rgba(227,227,227,.62);padding:2px 4px 0;display:flex;align-items:center;gap:6px}
.fp-caption mat-icon{font-size:16px;width:16px;height:16px}
.fp-length{display:flex;align-items:center;gap:12px;padding:0 14px;height:36px;box-sizing:border-box}
.fp-length input{flex:1;accent-color:#e3e3e3;cursor:pointer;margin:0}
.fp-length .fp-val{min-width:34px;text-align:right;font-weight:500;font-variant-numeric:tabular-nums}
.fp-seed{display:flex;align-items:center;gap:8px;padding:0 6px 0 14px;height:36px;box-sizing:border-box}
.fp-seed input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:inherit;font:inherit;font-variant-numeric:tabular-nums}
.fp-seed button{background:transparent;border:0;color:inherit;cursor:pointer;display:flex;padding:6px;border-radius:50%}
.fp-seed button:hover{background:rgba(255,255,255,.08)}
.fp-cost{display:block;text-align:center}
.fp-backdrop{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.fp-card{background:#1e1f20;color:#e3e3e3;border-radius:28px;width:min(560px,100%);max-height:calc(100vh - 32px);overflow:auto;padding:24px;box-sizing:border-box;box-shadow:0 12px 40px rgba(0,0,0,.55);font-family:inherit}
.fp-head{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.fp-head h2{font-size:22px;line-height:28px;font-weight:400;margin:0;flex:1}
.fp-sub{font-size:14px;line-height:20px;color:rgba(227,227,227,.7);margin:-10px 0 16px}
.fp-key{background:#2a2b2e;border-radius:16px;padding:12px 16px;margin-bottom:8px}
.fp-key:last-child{margin-bottom:0}
.fp-key-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fp-key-name{flex:1;min-width:140px;display:flex;flex-direction:column;gap:2px}
.fp-key-name b{display:block;font-weight:500;font-size:15px}
.fp-key-meta{display:flex;align-items:center;gap:6px;font-size:12px;color:rgba(227,227,227,.64);font-variant-numeric:tabular-nums}
.fp-key-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.fp-dot{width:7px;height:7px;border-radius:50%;background:#5f6368;flex:none}
.fp-dot.on{background:#6dd58c}
.fp-btn{font:inherit;font-size:13px;font-weight:500;border-radius:999px;border:0;padding:0 14px;height:34px;cursor:pointer;background:#3c3d40;color:#e3e3e3;display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.fp-btn:hover{background:#47484c}
.fp-btn.primary{background:#e3e3e3;color:#1f1f1f}
.fp-btn.primary:hover{background:#fff}
.fp-btn.danger{background:#5c2b29;color:#ffdad6}
.fp-btn.text{background:transparent;padding:0 10px}
.fp-btn.text:hover{background:rgba(255,255,255,.08)}
.fp-btn[disabled]{opacity:.5;cursor:default}
.fp-btn mat-icon{font-size:18px;width:18px;height:18px}
.fp-icon-btn{background:transparent;border:0;color:inherit;cursor:pointer;width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center}
.fp-icon-btn.sm{width:34px;height:34px;color:rgba(227,227,227,.65)}
.fp-icon-btn.sm:hover{color:#e3e3e3}
.fp-icon-btn:hover{background:rgba(255,255,255,.08)}
.fp-edit{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}
.fp-edit input{flex:1;min-width:180px;height:36px;border-radius:12px;border:1px solid #5f6368;background:#131314;color:#e3e3e3;padding:0 12px;font:inherit;font-size:14px;outline:0}
.fp-edit input:focus{border-color:#a8c7fa}
.fp-msg{font-size:13px;margin-top:8px}
.fp-msg.bad{color:#f2b8b5}
.fp-msg.good{color:#6dd58c}
.fp-routes{border-top:1px solid #3c3d40;margin-top:16px;padding-top:14px;font-size:14px;line-height:22px}
.fp-routes b{font-weight:500}
.fp-note{font-size:13px;color:rgba(227,227,227,.66);margin-top:8px}
.fp-uses{margin:4px 0 0;padding:0;list-style:none;font-size:13px;line-height:19px;color:rgba(227,227,227,.75)}
.fp-uses li{margin-top:6px}
.fp-uses b{color:#e3e3e3;font-weight:500}
.fp-field{display:flex;flex-direction:column;gap:6px;margin-top:14px;font-size:13px;color:rgba(227,227,227,.75)}
.fp-field select,.fp-field textarea{font:inherit;font-size:14px;color:#e3e3e3;background:#131314;border:1px solid #5f6368;border-radius:12px;padding:8px 12px;outline:0}
.fp-field select:focus,.fp-field textarea:focus{border-color:#a8c7fa}
.fp-field textarea{min-height:96px;resize:vertical}
.fp-seg{display:inline-flex;background:#2a2b2e;border-radius:999px;padding:3px;gap:2px;flex-wrap:wrap}
.fp-seg button{font:inherit;font-size:14px;border:0;border-radius:999px;padding:0 14px;height:32px;cursor:pointer;background:transparent;color:#e3e3e3}
.fp-seg button.on{background:#e3e3e3;color:#1f1f1f}
.fp-actions{display:flex;align-items:center;gap:12px;margin-top:16px;flex-wrap:wrap}
.fp-sounds{border-top:1px solid #3c3d40;margin-top:18px;padding-top:12px}
.fp-sound{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:13px}
.fp-sound span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fp-answer{display:flex;flex-direction:column;gap:12px}
.fp-clip{background:rgba(218,220,224,.09);border-radius:16px;padding:14px 16px;font-family:"Google Sans Text","Google Sans",sans-serif;font-size:14px;line-height:20px;color:#fff}
.fp-clip-prompt{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;overflow:hidden;overflow-wrap:anywhere;white-space:pre-line;cursor:pointer}
.fp-clip.open .fp-clip-prompt{-webkit-line-clamp:none}
.fp-clip-foot{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;margin-top:12px;min-height:36px}
.fp-clip-info{flex:1;min-width:170px;font-size:13px;line-height:18px;color:rgba(227,227,227,.72)}
.fp-clip-info div+div{margin-top:2px}
.fp-clip-info .bad{color:#f2b8b5}
.fp-clip-foot .fp-btn{border-radius:12px}
.fp-soon flow-deleted-media-card{visibility:hidden}
.fp-all{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:0 16px}
.fp-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483001;background:#e3e3e3;color:#1f1f1f;border-radius:12px;padding:12px 16px;max-width:min(560px,calc(100vw - 32px));font-size:14px;line-height:20px;box-shadow:0 6px 24px rgba(0,0,0,.4)}
`;
  function addStyle() {
    if (document.getElementById("__flowPlusStyle")) return;
    const st = el("style", { id: "__flowPlusStyle" });
    st.textContent = STYLE;
    (document.head || document.documentElement).append(st);
  }

  // ---- 1. the rows that open the two Flow Plus screens -----------------------------------------------------------
  // They sit in Flow's Settings window. A narrow window has no Settings, so there they are in the menu at the top
  // right. Flow's older layout has them in its gear menu.
  const SCREENS = [["key", "API keys", () => openKeys()], ["graphic_eq", "Voice and music", () => openSounds()]];
  function syncScreens() {
    const nav = document.querySelector("flow-settings-dialog .settings-nav");
    const item = nav?.querySelector("button.settings-nav-item:not([role=tab])");
    if (item && !nav.querySelector(".fp-screen"))
      nav.querySelector(".settings-nav-divider")?.before(...SCREENS.map((s) => screenRow(item, ".settings-nav-icon", ".settings-nav-label", s, () => nav.closest("flow-settings-dialog").querySelector("[mat-dialog-close]")?.click())));

    const old = document.querySelector("flow-tile-view-settings");
    const menu = old ? null : document.querySelector('.cdk-overlay-container .mat-mdc-menu-content a[href="/changelogs"]')?.closest(".mat-mdc-menu-content");
    const line = menu?.querySelector("flow-menu-item:has(> button)");
    if (line && !menu.querySelector(".fp-screen")) menu.prepend(...SCREENS.map((s) => screenRow(line, "mat-icon", ".label", s, () => document.querySelector(".cdk-overlay-backdrop")?.click())));

    const box = old?.querySelector(".dropdown-content");
    const tmpl = box?.querySelector(".toggle-container:not(.fp-keys-row)");
    if (tmpl && !box.querySelector(".fp-keys-row")) box.append(...SCREENS.map((s) => gearRow(tmpl, ...s)));
  }
  // A copy of one of Flow's own rows. close: puts away the window or menu it sits in.
  function screenRow(tmpl, iconAt, textAt, [iconName, text, open], close) {
    const row = tmpl.cloneNode(true);
    row.classList.add("fp-screen");
    row.querySelector(iconAt).textContent = iconName;
    row.querySelector(textAt).textContent = text;
    row.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      close();
      open();
    });
    return row;
  }
  function gearRow(tmpl, iconName, text, open) {
    const row = tmpl.cloneNode(true);
    row.classList.add("fp-keys-row");
    row.querySelector("mat-slide-toggle")?.remove();
    const ic = row.querySelector(".label-with-icon mat-icon");
    if (ic) ic.textContent = iconName;
    const label = row.querySelector(".label-with-icon span");
    if (label) label.textContent = text;
    const chev = (ic ?? icon("")).cloneNode(true);
    chev.textContent = "chevron_right";
    chev.classList.add("fp-chev");
    row.append(chev);
    row.setAttribute("role", "menuitem");
    row.tabIndex = 0;
    const go = (e) => {
      e.preventDefault();
      e.stopPropagation();
      document.querySelector(".cdk-overlay-backdrop")?.click(); // close Flow's menu
      open();
    };
    row.addEventListener("click", go);
    row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && go(e));
    return row;
  }

  // ---- 1b. the keys screen ---------------------------------------------------------------------------------------
  let dialog = null;
  function openDialog(label, onClose) {
    addStyle();
    dialog?.close();
    const back = el("div", { class: "fp-backdrop" });
    const card = el("div", { class: "fp-card", role: "dialog", "aria-modal": "true", "aria-label": label });
    back.append(card);
    const close = () => {
      back.remove();
      document.removeEventListener("keydown", onKey, true);
      dialog = null;
      onClose?.();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    back.addEventListener("mousedown", (e) => e.target === back && close());
    document.addEventListener("keydown", onKey, true);
    dialog = { close };
    document.body.append(back);
    return { card, close };
  }

  async function openKeys() {
    const { card, close } = openDialog("Flow Plus API keys");
    const ui = { editing: null, confirm: null, msg: {}, busy: null, note: "", editAccount: false, accountMsg: null };
    await refresh();

    function render() {
      card.replaceChildren();
      card.append(
        el("div", { class: "fp-head" }, [
          el("h2", { text: "API keys" }),
          el("button", { class: "fp-icon-btn", "aria-label": "Close", onclick: close }, icon("close")),
        ]),
      );
      for (const p of Object.keys(S?.keys ?? {})) {
        const k = S?.keys?.[p];
        if (!k) continue;
        const box = el("div", { class: "fp-key" });
        const btns = [];
        if (ui.editing !== p && ui.confirm !== p) {
          btns.push(el("button", { class: "fp-icon-btn sm", title: `Get ${k.name} key`, "aria-label": `Get ${k.name} key`, onclick: () => api("openUrl", p) }, icon("open_in_new")));
          if (k.saved && !k.fromEnv) btns.push(el("button", { class: "fp-btn", onclick: () => ((ui.confirm = p), (ui.msg[p] = null), render()) }, "Remove"));
          btns.push(el("button", { class: `fp-btn ${k.saved ? "" : "primary"}`, onclick: () => ((ui.editing = p), (ui.msg[p] = null), render()) }, k.saved ? "Replace" : "Add"));
        }
        const meta = k.saved
          ? el("div", { class: "fp-key-meta" }, [el("span", { class: "fp-dot on" }), `••••${k.last4}${k.fromEnv ? " · env" : ""}`])
          : null;
        box.append(
          el("div", { class: "fp-key-top" }, [
            el("div", { class: "fp-key-name" }, [el("b", { text: k.name }), meta]),
            btns.length ? el("div", { class: "fp-key-actions" }, btns) : null,
          ]),
        );
        if (ui.editing === p) {
          const input = el("input", { type: "password", placeholder: "Paste key", autocomplete: "off", spellcheck: "false", "aria-label": `${k.name} key` });
          const save = el("button", { class: "fp-btn primary" }, ui.busy === p ? "Checking..." : "Save");
          const doSave = async () => {
            const v = input.value.trim();
            if (!v) return input.focus();
            ui.busy = p;
            save.disabled = true;
            save.textContent = "Checking...";
            const before = sizeLists();
            try {
              const r = await api("setKey", { provider: p, value: v });
              ui.msg[p] = { good: r.ok, text: r.message };
              if (r.ok) ui.editing = null;
              S = r.state ?? S;
            } catch (e) {
              ui.msg[p] = { good: false, text: e.message };
            }
            ui.busy = null;
            if (before !== sizeLists()) ui.note = "Reload Flow (Cmd+R) to update sizes.";
            render();
            schedule();
          };
          save.addEventListener("click", doSave);
          input.addEventListener("keydown", (e) => e.key === "Enter" && doSave());
          box.append(el("div", { class: "fp-edit" }, [input, save, el("button", { class: "fp-btn text", onclick: () => ((ui.editing = null), render()) }, "Cancel")]));
          setTimeout(() => input.focus(), 0);
        }
        if (ui.confirm === p) {
          box.append(
            el("div", { class: "fp-edit" }, [
              el("span", { class: "fp-msg", text: `Remove ${k.name} key?` }),
              el("button", {
                class: "fp-btn danger",
                onclick: async () => {
                  const before = sizeLists();
                  try {
                    S = (await api("removeKey", p)) ?? S;
                    ui.msg[p] = { good: true, text: "Removed." };
                  } catch (e) {
                    ui.msg[p] = { good: false, text: e.message };
                  }
                  ui.confirm = null;
                  if (before !== sizeLists()) ui.note = "Reload Flow (Cmd+R) to update sizes.";
                  render();
                  schedule();
                },
              }, "Remove"),
              el("button", { class: "fp-btn text", onclick: () => ((ui.confirm = null), render()) }, "Keep"),
            ]),
          );
        }
        if (ui.msg[p]) box.append(el("div", { class: `fp-msg ${ui.msg[p].good ? "good" : "bad"}`, text: ui.msg[p].text }));
        card.append(box);
      }
      const acctBox = el("div", { class: "fp-key" });
      const acctVal = S?.googleAccount || "";
      const acctBtns = [];
      if (!ui.editAccount) {
        if (acctVal)
          acctBtns.push(el("button", {
            class: "fp-btn",
            onclick: async () => {
              try {
                const r = await api("setAccount", "");
                ui.accountMsg = { good: r.ok, text: r.message };
                S = r.state ?? S;
              } catch (e) {
                ui.accountMsg = { good: false, text: e.message };
              }
              render();
            },
          }, "Clear"));
        acctBtns.push(el("button", { class: "fp-btn", onclick: () => ((ui.editAccount = true), (ui.accountMsg = null), render()) }, acctVal ? "Change" : "Set"));
      }
      acctBox.append(
        el("div", { class: "fp-key-top" }, [
          el("div", { class: "fp-key-name" }, [
            el("b", { text: "Google account" }),
            acctVal ? el("div", { class: "fp-key-meta" }, [el("span", { class: "fp-dot on" }), acctVal]) : null,
          ]),
          acctBtns.length ? el("div", { class: "fp-key-actions" }, acctBtns) : null,
        ]),
      );
      if (ui.editAccount) {
        const input = el("input", { type: "email", value: acctVal, placeholder: "you@example.com", autocomplete: "off", spellcheck: "false", "aria-label": "Google account email" });
        const save = el("button", { class: "fp-btn primary" }, "Save");
        const doSave = async () => {
          try {
            const r = await api("setAccount", input.value.trim());
            ui.accountMsg = { good: r.ok, text: r.message };
            if (r.ok) ui.editAccount = false;
            S = r.state ?? S;
          } catch (e) {
            ui.accountMsg = { good: false, text: e.message };
          }
          render();
        };
        save.addEventListener("click", doSave);
        input.addEventListener("keydown", (e) => e.key === "Enter" && doSave());
        acctBox.append(el("div", { class: "fp-edit" }, [input, save, el("button", { class: "fp-btn text", onclick: () => ((ui.editAccount = false), render()) }, "Cancel")]));
        setTimeout(() => input.focus(), 0);
      }
      if (ui.accountMsg) acctBox.append(el("div", { class: `fp-msg ${ui.accountMsg.good ? "good" : "bad"}`, text: ui.accountMsg.text }));
      card.append(acctBox);
      if (ui.note) card.append(el("div", { class: "fp-note", text: ui.note }));
    }
    render();
  }

  // ---- 2. voice and music ------------------------------------------------------------------------------------------
  let player = null;
  async function openSounds() {
    const { card, close } = openDialog("Flow Plus voice and music", () => player?.pause());
    await refresh();
    const ui = { type: S?.lastSound && S.families[S.lastSound]?.type === "music" ? "music" : "speech", busy: false, msg: null, text: "", playing: null };
    const famOf = () => {
      const list = S?.order?.[ui.type] ?? [];
      return list.includes(S?.lastSound) ? S.lastSound : list[0];
    };

    const select = (label, choices, value, onPick) => {
      const sel = el("select", { "aria-label": label }, choices.map((c) => el("option", { value: c.value, text: c.label })));
      sel.value = value;
      sel.addEventListener("change", () => onPick(sel.value));
      return el("label", { class: "fp-field" }, [label, sel]);
    };
    const seg = (choices, value, onPick) =>
      el("div", { class: "fp-seg" }, choices.map((c) => el("button", { class: c.value === value ? "on" : "", onclick: () => onPick(c.value) }, c.label)));
    const pick = async (fam, name, value) => {
      S.options[fam] = { ...(S.options[fam] ?? {}), [name]: value };
      await api("setOption", { family: fam, name, value }).catch(() => {});
      await refresh();
      render();
    };

    function render() {
      card.replaceChildren();
      const fam = famOf();
      const info = fam ? S.families[fam] : null;
      const o = (fam && S.options[fam]) || {};
      card.append(
        el("div", { class: "fp-head" }, [el("h2", { text: "Voice and music" }), el("button", { class: "fp-icon-btn", "aria-label": "Close", onclick: close }, icon("close"))]),
        el("p", { class: "fp-sub", text: "Files save to Movies, Flow Plus, Sounds. Drag them into your video editor or onto a scene." }),
        seg([{ value: "speech", label: "Voice-over" }, { value: "music", label: "Music" }], ui.type, (v) => {
          ui.type = v;
          ui.msg = null;
          render();
        }),
      );
      if (!info) {
        card.append(el("p", { class: "fp-note", text: "No model of this kind in the list right now." }));
        return;
      }
      const list = S.order[ui.type].map((id) => ({ value: id, label: S.families[id].name }));
      card.append(
        select("Model", list, fam, (v) => {
          S.lastSound = v;
          render();
        }),
      );
      if (info.tiers.length > 1) card.append(select("Version", info.tiers, info.tier, (v) => pick(fam, "tier", v)));
      if (ui.type === "speech" && info.voices?.length) {
        const voices = info.voices.map((v) => ({ value: v, label: v.replace(/[_-]/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()) }));
        card.append(select("Voice", voices, info.voices.includes(o.voice) ? o.voice : info.voices[0], (v) => pick(fam, "voice", v)));
      }
      if (info.canPickRoute) {
        card.append(
          el("div", { class: "fp-field" }, [
            "Pay with",
            seg([{ value: "maker", label: `${shortMaker(info.makerName)} key` }, { value: "openrouter", label: "OpenRouter key" }], info.route === "openrouter" ? "openrouter" : "maker", (v) => pick(fam, "route", v)),
          ]),
        );
      }
      const area = el("textarea", { placeholder: ui.type === "music" ? "Describe the music: style, mood, instruments, length" : "What should the voice say?", "aria-label": "Text" });
      area.value = ui.text;
      const cost = el("span", { class: "fp-note" });
      const showCost = () => {
        ui.text = area.value;
        const who = keyWords(info.route);
        const est = info.perChar ? ` About ${money(info.perChar * Math.max(1, area.value.length))}.` : "";
        cost.textContent = who ? `Paid on ${who}.${ui.type === "speech" ? est : ""}` : "No key yet: add one in Settings, API keys.";
      };
      area.addEventListener("input", showCost);
      showCost();
      const make = el("button", { class: "fp-btn primary", disabled: ui.busy }, ui.busy ? "Making..." : ui.type === "music" ? "Make music" : "Make voice-over");
      make.addEventListener("click", async () => {
        if (!area.value.trim()) return area.focus();
        ui.busy = true;
        ui.msg = null;
        render();
        try {
          const r = await api("makeSound", { family: fam, text: area.value });
          ui.msg = { good: r.ok, text: r.message };
          if (r.state) S = r.state;
          if (r.ok && card.isConnected) play(r.name); // closed while it was made: nothing left to stop it with
        } catch (e) {
          ui.msg = { good: false, text: e.message };
        }
        ui.busy = false;
        render();
      });
      card.append(el("label", { class: "fp-field" }, [ui.type === "music" ? "Music" : "Script", area]), el("div", { class: "fp-actions" }, [make, cost]));
      if (ui.msg) card.append(el("div", { class: `fp-msg ${ui.msg.good ? "good" : "bad"}`, text: ui.msg.text }));
      if (S.sounds?.length) {
        const box = el("div", { class: "fp-sounds" }, el("b", { text: "Recent" }));
        for (const s of S.sounds)
          box.append(
            el("div", { class: "fp-sound" }, [
              el("button", { class: "fp-icon-btn", "aria-label": ui.playing === s.name ? "Stop" : "Play", onclick: () => play(s.name) }, icon(ui.playing === s.name ? "stop" : "play_arrow")),
              el("span", { text: s.name, title: s.name }),
              el("button", { class: "fp-btn text", onclick: () => api("showSound", s.name) }, "Show in Finder"),
            ]),
          );
        card.append(box);
      }
    }
    function play(name) {
      player?.pause();
      if (ui.playing === name) {
        ui.playing = null;
        return render();
      }
      player = new Audio(`/__flowplus/sound/${encodeURIComponent(name)}`);
      player.addEventListener("ended", () => ((ui.playing = null), render()));
      player.play().catch((e) => ((ui.msg = { good: false, text: `Could not play it here (${e.message}). Use Show in Finder.` }), (ui.playing = null), render()));
      ui.playing = name;
      render();
    }
    render();
  }

  // A short message at the bottom of Flow (the bridge uses it when a Flow Plus job fails).
  window.__flowPlusToast = (text) => {
    addStyle();
    document.querySelector(".fp-toast")?.remove();
    const t = el("div", { class: "fp-toast", role: "status", text });
    document.body.append(t);
    setTimeout(() => t.remove(), 9000);
  };

  // ---- the cards in a Flow Agent chat ----------------------------------------------------------------------------
  // While a Flow Plus model is the default, Flow's agent writes each shot as "[Flow Plus clip] prompt: ... [end]" (the
  // note in the project's Memory asks for it, clipblock.mjs). The answer is shown again with a card in place of each one:
  // the prompt, the model, the price and Make. Flow's own copy stays in the page, hidden, because Flow writes the whole
  // answer again with every word that comes in.
  const BLOCK = /\[Flow Plus (?:clip|picture)\]([\s\S]*?)(\[end\]|$)/gi;
  const PROMPT_SO_FAR = /prompt\W*:[*_]*\s*([\s\S]*?)(?=\n[\s*_-]*(?:seconds|shape|start picture|end picture|references|clip to change|pictures to use)[*_]*\s*:|\[(?:e|en|end\]?)?$|$)/i;
  const answers = new WeakMap(); // Flow's copy of an answer -> { first, view, cards }
  const cardOf = new WeakMap(); // a card on the page -> { box, text, info, busy, error }
  const openChat = () => location.pathname.match(/\/project\/([0-9a-f-]{36})\/chat\/([0-9a-f-]{36})/i)?.slice(1) ?? [];
  const chatCards = () => [...document.querySelectorAll("flow-chat-feed .fp-clip")].map((e) => cardOf.get(e)).filter((c) => c?.text);

  // An answer's words, and which text node every letter sits in. Lists lose their numbers on the page, so those go back in.
  function wordsOf(root) {
    const at = [];
    let text = "";
    const walk = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) {
          at.push({ from: text.length, node: n });
          text += n.data;
        } else if (n.nodeName === "BR") text += "\n";
        else if (n.nodeType === 1) {
          const line = /^(P|LI|UL|OL|DIV|PRE|H[1-6]|BLOCKQUOTE|TR)$/.test(n.nodeName) ? "\n" : "";
          text += line;
          if (n.nodeName === "LI" && n.parentNode.nodeName === "OL") text += `${(n.parentNode.start || 1) + [...n.parentNode.children].indexOf(n)}. `;
          walk(n);
          text += line;
        }
      }
    };
    walk(root);
    const place = (i) => {
      const t = at.findLast((x) => x.from <= i);
      return t ? [t.node, Math.min(i - t.from, t.node.length)] : [root, 0];
    };
    return { text, place };
  }
  // Part of an answer without the empty lines and boxes a cut leaves behind. null: nothing in it.
  function piece(root, from, to) {
    const range = document.createRange();
    range.setStart(...from);
    range.setEnd(...to);
    const part = range.cloneContents();
    const empty = (n) => !n.textContent.trim() && !(n.nodeType === 1 && (n.matches("img,hr") || n.querySelector("img,hr")));
    const tidy = (node) => {
      for (const n of [...node.childNodes]) {
        if (n.nodeType !== 1 || n.nodeName === "BR") continue;
        tidy(n);
        if (empty(n)) n.remove();
      }
      while (node.lastChild && empty(node.lastChild)) node.lastChild.remove();
      while (node.firstChild && empty(node.firstChild)) node.firstChild.remove();
    };
    tidy(part);
    if (!part.firstChild) return null;
    const box = el("div", { class: "markdown-container" });
    if ([...part.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) box.append(el("p", {}, [part])); // cut out of one line
    else box.append(part);
    return el("flow-markdown-content", { class: "fp-words" }, box);
  }
  // Where the blocks sit in an answer: finished ones, one still being written, or the first letters of a marker.
  function findBlocks(text) {
    const found = [...text.matchAll(BLOCK)].map((m) => ({ from: m.index, to: m.index + m[0].length, text: m[0], done: Boolean(m[2]) }));
    const last = text.trimEnd();
    const i = last.lastIndexOf("[");
    const tail = i < 0 ? "" : last.slice(i).toLowerCase();
    if (tail && !(found.at(-1)?.to > i) && ["[flow plus clip]", "[flow plus picture]"].some((m) => m.startsWith(tail))) found.push({ from: i, to: text.length, text: "", done: false });
    return found;
  }
  function syncAnswers() {
    for (const box of document.querySelectorAll("flow-chat-feed flow-a2ui-text > flow-markdown-content:not(.fp-words) > .markdown-container")) {
      const seen = answers.get(box);
      if (seen && seen.first === box.firstChild) continue; // Flow has not written it again
      const { text, place } = wordsOf(box);
      const blocks = findBlocks(text);
      const a = seen ?? { view: null, cards: [] };
      a.first = box.firstChild;
      answers.set(box, a);
      setClass(box.parentNode, "fp-hidden", blocks.length > 0);
      if (!blocks.length) {
        a.view?.remove();
        a.view = null;
        a.cards = [];
        continue;
      }
      addStyle();
      if (!a.view) box.parentNode.after((a.view = el("div", { class: "fp-answer" })));
      for (const w of a.view.querySelectorAll(":scope > .fp-words")) w.remove();
      const shown = blocks.filter((b) => b.text);
      a.cards.splice(shown.length).forEach((c) => c.box.remove());
      shown.forEach((b, n) => {
        const c = (a.cards[n] ??= newCard(a));
        if (!c.box.isConnected) a.view.append(c.box);
        const words = b.done ? b.text : null;
        if (c.text !== words) Object.assign(c, { text: words, info: null });
        c.soFar = b.text.match(PROMPT_SO_FAR)?.[1].trim() ?? "";
        drawCard(c);
      });
      let from = [box, 0];
      blocks.forEach((b, n) => {
        const words = piece(box, from, place(b.from));
        if (words) a.view.insertBefore(words, a.cards[n]?.box ?? null);
        from = place(b.to);
      });
      const rest = piece(box, from, [box, box.childNodes.length]);
      if (rest) a.view.insertBefore(rest, a.view.querySelector(":scope > .fp-all"));
    }
  }
  function newCard(answer) {
    const prompt = el("div", { class: "fp-clip-prompt", onclick: () => getSelection().isCollapsed && box.classList.toggle("open") });
    const foot = el("div", { class: "fp-clip-foot" });
    const box = el("div", { class: "fp-clip" }, [prompt, foot]);
    const card = { answer, box, prompt, foot, text: null, info: null, busy: false, error: null, soFar: "" };
    cardOf.set(box, card);
    return card;
  }
  const priceWords = (list) => {
    if (list.every((i) => i.route === "test")) return "Free test model, no charge";
    const [lo, hi] = [0, 1].map((n) => list.reduce((sum, i) => sum + (i.price?.[n] ?? 0), 0));
    const who = new Set(list.map((i) => keyWords(i.route)));
    const price = !list.every((i) => i.price) ? "" : hi < 0.01 ? "Under $0.01, " : `About ${cents(lo)}${cents(hi) !== cents(lo) ? ` to ${cents(hi)}` : ""}, `;
    return `${price}paid on ${who.size === 1 ? [...who][0] : "your own keys"}`.replace(/^p/, "P");
  };
  const ready = (c) => Boolean(c.info && !c.info.made && !c.info.problem && !c.busy && keyWords(c.info.route));
  const hasTile = (info) => info.tiles.some((id) => document.querySelector(`flow-chat-feed .media-card[data-tile-id="${CSS.escape(id)}"]`));
  function drawCard(c) {
    const { info } = c;
    setText(c.prompt, info?.prompt ?? c.soFar);
    if (info?.made && (info.settled || hasTile(info))) c.done = true; // its own tile shows it from here on
    setClass(c.box, "fp-hidden", Boolean(c.done));
    const key = JSON.stringify([info, c.busy, c.error, Boolean(S)]);
    if (c.drawn !== key) {
      c.drawn = key;
      c.foot.replaceChildren(...(info ? cardFoot(c, info) : []));
    }
    drawAll(c.answer);
  }
  function cardFoot(c, info) {
    const about = [info.model, info.seconds && `${info.seconds}s`, info.shape, info.size, info.count > 1 && `x${info.count}`].filter(Boolean).join(" \u00b7 ");
    const making = info.made || c.busy;
    const noKey = !info.problem && !making && !keyWords(info.route);
    const line = c.error ?? info.problem ?? (making ? "" : noKey ? "No key yet" : priceWords([info]));
    return [
      el("div", { class: "fp-clip-info" }, [about && el("div", { text: about }), line && el("div", { class: c.error ? "bad" : "", text: line })]),
      info.problem ? null
        : noKey ? el("button", { class: "fp-btn", onclick: openKeys }, "Add key")
        : el("button", { class: "fp-btn primary", disabled: making, onclick: () => makeCards([c]) }, making ? "Making..." : "Make"),
    ].filter(Boolean);
  }
  // Two or more shots waiting in one answer: one button for all of them.
  function drawAll(answer) {
    const open = answer.cards.filter(ready);
    let row = answer.view.querySelector(":scope > .fp-all");
    if (open.length < 2) return row?.remove();
    if (!row) answer.view.append((row = el("div", { class: "fp-all" }, [el("div", { class: "fp-clip-info" }), el("button", { class: "fp-btn primary", onclick: () => makeCards(answer.cards.filter(ready)) })])));
    setText(row.firstChild, priceWords(open.map((c) => c.info)));
    setText(row.lastChild, `Make all ${open.length}`);
  }
  // What the cards say comes from the helper: the model, the length, the size and the price, or that it is made already.
  const like = () => {
    const picks = parsed(getItem.call(store, PICKS));
    return { size: picks.videoResolution, seconds: picks.videoDuration };
  };
  let cardsFor = null; // what the cards were last asked for
  let asking = null;
  async function syncCards(again = false) {
    const list = chatCards();
    const [projectId, chatId] = openChat();
    if (!list.length || !chatId) return;
    list.filter((c) => c.info?.made && !c.done).forEach(drawCard);
    const key = JSON.stringify([chatId, list.map((c) => c.text), getItem.call(store, PICKS), S?.options, S?.keys]);
    if (!again && (key === asking || (key === cardsFor && list.every((c) => c.info)))) return;
    asking = key;
    const infos = await api("cards", { chatId, projectId, texts: list.map((c) => c.text), like: like() }).catch((e) => console.warn("Flow Plus cards:", e.message));
    if (asking !== key) return;
    asking = null;
    if (!infos) return;
    cardsFor = key;
    list.forEach((c, i) => {
      c.info = infos[i];
      drawCard(c);
    });
  }
  async function makeCards(cards) {
    const all = chatCards();
    const [projectId, chatId] = openChat();
    for (const c of cards) {
      Object.assign(c, { busy: true, error: null });
      drawCard(c);
    }
    let error = null;
    await api("makeCards", { chatId, projectId, texts: all.map((c) => c.text), which: cards.map((c) => all.indexOf(c)), like: like() }).catch((e) => (error = e.message));
    for (const c of cards) {
      Object.assign(c, { busy: false, error });
      if (!error) c.info = { ...c.info, made: true, tiles: [] };
      drawCard(c);
    }
    syncCards(true);
  }
  // The open chat once more, as it is saved now, without loading the page: Flow asks for a chat every time it comes to it.
  // What is typed in the prompt stays. Until it is done a new tile reads "deleted" for a moment, so that is not shown.
  // soon: it is about to happen.
  let hushed = 0;
  const hush = (ms) => {
    clearTimeout(hushed);
    document.documentElement.classList.add("fp-soon");
    hushed = setTimeout(() => document.documentElement.classList.remove("fp-soon"), ms);
  };
  window.__flowPlusShowChat = async (soon) => {
    if (!openChat().length) return;
    hush(soon ? 12_000 : 3000);
    if (soon) return;
    const feed = document.querySelector("flow-chat-feed");
    const chat = location.href;
    const project = chat.replace(/\/chat\/[0-9a-f-]{36}/i, "");
    const go = (url) => {
      history.replaceState(history.state, "", url);
      window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    };
    go(project);
    for (let i = 0; i < 60 && feed?.isConnected; i++) await new Promise((r) => setTimeout(r, 25)); // Flow has to let go of the chat first
    if (location.href === project) go(chat);
    hush(800);
  };

  // ---- 2. the prompt settings panel ------------------------------------------------------------------------------
  const RES_RANK = { "360p": 0, "480p": 1, "720p": 2, "768p": 3, "1080p": 4, "2K": 5, "4K": 6 };
  const optionsFor = (fam) => S?.options?.[fam] ?? {};
  function setOption(fam, name, value) {
    if (!S) return;
    S.options[fam] = { ...optionsFor(fam), [name]: value };
    // A new version or key changes sizes and prices, so those come back from the bridge.
    api("setOption", { family: fam, name, value })
      .then(() => (name === "tier" || name === "route" ? refresh() : null))
      .catch((e) => console.warn("Flow Plus:", e.message));
    schedule();
  }

  // Extra buttons inside one of Flow's own rows (shapes, 480p). Flow's internal choice stays as it was; while an
  // extra button is picked, the bridge uses it instead, and Flow's own buttons look unpicked.
  function syncExtras(content, rowLabel, name, fam, values, picked, where) {
    const row = content.querySelector(`flow-toggles[aria-label="${rowLabel}"]`);
    const group = row?.querySelector("mat-button-toggle-group");
    if (!group) return;
    const natives = [...group.querySelectorAll("mat-button-toggle:not(.fp-extra)")];
    if (!natives.length) return;
    const nativeVals = natives.map((t) => t.querySelector(".toggle-text")?.textContent.trim());
    const want = values.filter((v) => !nativeVals.includes(v));
    let extras = [...group.querySelectorAll("mat-button-toggle.fp-extra")];
    if (extras.map((t) => t.dataset.fpValue).join() !== want.join()) {
      extras.forEach((t) => t.remove());
      extras = want.map((v) => {
        const t = natives[0].cloneNode(true);
        t.classList.add("fp-extra");
        t.classList.remove("mat-button-toggle-checked", "cdk-focused", "cdk-mouse-focused", "cdk-keyboard-focused");
        t.removeAttribute("id");
        t.dataset.fpValue = v;
        const b = t.querySelector("button");
        b.removeAttribute("id");
        b.removeAttribute("name");
        b.tabIndex = -1;
        setText(t.querySelector(".toggle-text"), v);
        const ic = t.querySelector("mat-icon");
        if (ic) ic.textContent = ASPECT_ICON[v] ?? "crop_free";
        b.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          setOption(fam, name, v);
        });
        return t;
      });
      // Sizes go in size order: smaller than Flow's own before them (480p), bigger after (4K).
      const before = where === "start" ? extras.filter((t) => !(RES_RANK[t.dataset.fpValue] > RES_RANK[nativeVals[0]])) : [];
      group.prepend(...before);
      group.append(...extras.filter((t) => !before.includes(t)));
    }
    if (!group.dataset.fpWired) {
      group.dataset.fpWired = "1";
      // Picking one of Flow's own buttons drops the extra choice.
      group.addEventListener(
        "click",
        (e) => {
          const t = e.target.closest("mat-button-toggle");
          if (t && !t.classList.contains("fp-extra")) {
            const f = currentFamily();
            if (f && optionsFor(f)[name]) setOption(f, name, null);
            setTimeout(schedule, 50);
          }
        },
        true,
      );
    }
    const active = want.includes(picked) ? picked : null;
    for (const t of natives) setClass(t, "mat-button-toggle-checked", !active && t.querySelector("button")?.getAttribute("aria-checked") === "true");
    for (const t of extras) {
      setClass(t, "mat-button-toggle-checked", t.dataset.fpValue === active);
      setAttr(t.querySelector("button"), "aria-checked", String(t.dataset.fpValue === active));
    }
  }

  // With only an OpenRouter key, Seedance has just one Flow size (720p) and Flow hides the size row. Then this row
  // stands in for it: 480p (extra) or 720p (Flow's own, already picked inside Flow).
  function syncOwnRes(content, fam, info, o) {
    let row = content.querySelector(".fp-res");
    const hasFlowRow = content.querySelector('flow-toggles[aria-label="Video resolution"]');
    const countRow = content.querySelector('flow-toggles[aria-label="Output count"]');
    if (!fam || !info || hasFlowRow || !countRow || (info.resolutions ?? []).length !== 1) return row?.remove();
    const picked = info.extraResolutions.includes(o.resolution) ? o.resolution : info.resolutions[0];
    const key = JSON.stringify([fam, picked, info.resolutions]);
    if (row?.dataset.key === key) return;
    const fresh = choiceRow(content, countRow, "Video resolution (Flow Plus)", [...info.extraResolutions, ...info.resolutions].map((v) => ({ value: v, label: v })), picked, (v) =>
      setOption(fam, "resolution", info.extraResolutions.includes(v) ? v : null),
    );
    fresh.classList.add("fp-res");
    fresh.dataset.key = key;
    if (row) row.replaceWith(fresh);
    else (content.querySelector('flow-toggles[aria-label="Video duration"]') ?? countRow).before(fresh);
  }

  function removeExtras(content) {
    for (const t of content.querySelectorAll("mat-button-toggle.fp-extra")) t.remove();
    for (const g of content.querySelectorAll("mat-button-toggle-group"))
      for (const t of g.querySelectorAll("mat-button-toggle"))
        setClass(t, "mat-button-toggle-checked", t.querySelector("button")?.getAttribute("aria-checked") === "true");
  }

  // Flow's length row would need up to 29 buttons, so it is hidden and driven by a slider instead. Moving the slider
  // clicks Flow's own (hidden) button, so Flow itself picks the length, exactly like a normal click.
  function syncLength(content, on) {
    const row = content.querySelector('flow-toggles[aria-label="Video duration"]');
    let slider = content.querySelector(".fp-length");
    if (!row) return slider?.remove();
    const btns = [...row.querySelectorAll("button[role=radio]")];
    const vals = btns.map((b) => parseInt(b.textContent, 10)).filter((n) => !Number.isNaN(n));
    if (!on || vals.length < 8) {
      setClass(row, "fp-hidden", false);
      return slider?.remove();
    }
    setClass(row, "fp-hidden", true);
    const group = row.querySelector("mat-button-toggle-group");
    if (!slider) {
      const tmplIcon = content.querySelector('flow-toggles[aria-label="Aspect ratio"] mat-icon');
      const ic = tmplIcon ? tmplIcon.cloneNode(true) : icon("timer");
      ic.textContent = "timer";
      const input = el("input", { type: "range", step: "1", "aria-label": "Video length in seconds" });
      const val = el("span", { class: "fp-val" });
      slider = el("div", { class: "fp-length" }, [ic, input, val]);
      input.addEventListener("input", () => (val.textContent = `${input.value}s`));
      input.addEventListener("change", () => {
        const want = Number(input.value);
        const list = [...row.querySelectorAll("button[role=radio]")];
        const best = list.reduce((a, b) => (Math.abs(parseInt(b.textContent, 10) - want) < Math.abs(parseInt(a.textContent, 10) - want) ? b : a));
        best.click();
        setTimeout(schedule, 50);
      });
      row.after(slider);
    }
    if (group) {
      const cs = getComputedStyle(group);
      slider.style.background = cs.backgroundColor;
      slider.style.borderRadius = cs.borderRadius;
    }
    const input = slider.querySelector("input");
    const cur = btns.find((b) => b.getAttribute("aria-checked") === "true");
    const v = cur ? parseInt(cur.textContent, 10) : vals[0];
    setAttr(input, "min", String(Math.min(...vals)));
    setAttr(input, "max", String(Math.max(...vals)));
    if (document.activeElement !== input && input.value !== String(v)) input.value = String(v);
    if (document.activeElement !== input) setText(slider.querySelector(".fp-val"), `${v}s`);
  }

  // A row of Flow-style buttons, copied from Flow's own count row so it looks the same.
  function choiceRow(content, countRow, label, choices, current, onPick) {
    const row = countRow.cloneNode(true);
    row.setAttribute("aria-label", label);
    row.classList.add("fp-row");
    const group = row.querySelector("mat-button-toggle-group");
    const tmpl = group.querySelector("mat-button-toggle");
    group.replaceChildren();
    for (const c of choices) {
      const t = tmpl.cloneNode(true);
      t.removeAttribute("id");
      const on = c.value === current;
      setClass(t, "mat-button-toggle-checked", on);
      const b = t.querySelector("button");
      b.removeAttribute("id");
      b.removeAttribute("name");
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
      const lbl = t.querySelector(".toggle-label");
      lbl.replaceChildren();
      if (c.icon) {
        const tic = content.querySelector('flow-toggles[aria-label="Mode"] mat-icon')?.cloneNode(true) ?? icon("");
        tic.textContent = c.icon;
        lbl.append(tic);
      }
      lbl.append(el("span", { class: "toggle-text", text: c.label }));
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onPick(c.value);
      });
      group.append(t);
    }
    return row;
  }

  // Rows Flow has no place for: version, which key pays, sound, Wan prompt rewrite, seed. Built from a copy of Flow's
  // count row.
  function syncBlock(content, fam, info, o) {
    const countRow = content.querySelector('flow-toggles[aria-label="Output count"]');
    let block = content.querySelector(".fp-block");
    const video = info?.type === "video";
    if (!fam || !info || !countRow || (!video && info.tiers.length < 2 && !info.canPickRoute && !info.resolutions?.length)) {
      content.querySelector(".fp-divider")?.remove();
      return block?.remove();
    }
    const key = JSON.stringify([fam, info.tier, info.tiers, info.route, info.canPickRoute, info.audio, info.promptExtend, o.audio, o.promptExtend, o.seed, video ? null : [info.resolutions, o.resolution]]);
    if (block?.dataset.key === key) return;
    const fresh = el("div", { class: "fp-block" });
    fresh.dataset.key = key;
    const caption = el("div", { class: "fp-caption" }, [icon("add_circle"), "Flow Plus"]);
    fresh.append(caption);

    const toggleRow = (label, choices, current, onPick) => choiceRow(content, countRow, label, choices, current, onPick);

    if (info.tiers.length > 1) fresh.append(toggleRow("Version", info.tiers, info.tier, (v) => setOption(fam, "tier", v)));
    if (info.canPickRoute)
      fresh.append(
        toggleRow("Pay with", [{ value: "maker", label: shortMaker(info.makerName), icon: "key" }, { value: "openrouter", label: "OpenRouter", icon: "hub" }],
          info.route === "openrouter" ? "openrouter" : "maker", (v) => setOption(fam, "route", v)),
      );
    if (!video) {
      const sizes = info.resolutions ?? [];
      if (sizes.length > 1)
        fresh.append(toggleRow("Picture size", sizes.map((v) => ({ value: v, label: v })), sizes.includes(o.resolution) ? o.resolution : sizes[0], (v) => setOption(fam, "resolution", v)));
      return placeBlock(content, countRow, block, fresh);
    }
    const sound = o.audio !== false;
    if (info.audio)
      fresh.append(
        toggleRow("Sound", [{ value: true, label: "Sound", icon: "volume_up" }, { value: false, label: "Silent", icon: "volume_off" }], sound, (v) => setOption(fam, "audio", v)),
      );
    if (info.promptExtend)
      fresh.append(
        toggleRow("Prompt rewrite", [{ value: true, label: "AI rewrite", icon: "auto_fix_high" }, { value: false, label: "Exact prompt", icon: "edit_note" }], o.promptExtend !== false, (v) =>
          setOption(fam, "promptExtend", v),
        ),
      );
    const fixed = Number.isInteger(o.seed);
    if (info.seed) fresh.append(
      toggleRow("Seed", [{ value: false, label: "Random seed", icon: "casino" }, { value: true, label: "Fixed seed", icon: "pin" }], fixed, (v) =>
        setOption(fam, "seed", v ? (fixed ? o.seed : Math.floor(Math.random() * 2147483647)) : null),
      ),
    );
    if (fixed && info.seed) {
      const input = el("input", { type: "number", min: "0", max: "2147483647", step: "1", value: String(o.seed), "aria-label": "Seed number" });
      const save = () => {
        const n = Math.max(0, Math.min(2147483647, Math.floor(Number(input.value))));
        if (Number.isInteger(n) && n !== o.seed) setOption(fam, "seed", n);
      };
      input.addEventListener("change", save);
      input.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), save()));
      const dice = el("button", { title: "New random number", "aria-label": "New random seed", onclick: () => setOption(fam, "seed", Math.floor(Math.random() * 2147483647)) }, icon("refresh"));
      const seedRow = el("div", { class: "fp-seed" }, [el("span", { text: "Seed" }), input, dice]);
      const cs = getComputedStyle(countRow.querySelector("mat-button-toggle-group"));
      seedRow.style.background = cs.backgroundColor;
      seedRow.style.borderRadius = cs.borderRadius;
      fresh.append(seedRow);
    }
    placeBlock(content, countRow, block, fresh);
  }
  function placeBlock(content, countRow, block, fresh) {
    // Same spacing as Flow's own rows.
    const gap = getComputedStyle(content).rowGap;
    fresh.style.display = "flex";
    fresh.style.flexDirection = "column";
    fresh.style.gap = gap && gap !== "normal" ? gap : "8px";
    if (block) block.replaceWith(fresh);
    else {
      const div = content.querySelector("mat-divider")?.cloneNode(true);
      if (div) {
        div.classList.add("fp-divider");
        countRow.after(div);
        div.after(fresh);
      } else countRow.after(fresh);
    }
  }

  // Price in dollars instead of Flow's "0 credits".
  function syncCost(content, fam, info, o, clipSeconds = 0) {
    const native = content.querySelector("flow-credit-cost-label:not(.fp-cost-label)");
    let mine = content.querySelector(".fp-cost-label");
    if (!fam || !info || !native) {
      setClass(native, "fp-hidden", false);
      return mine?.remove();
    }
    setClass(native, "fp-hidden", true);
    if (!mine) {
      mine = native.cloneNode(true);
      mine.classList.add("fp-cost-label");
      mine.classList.remove("fp-hidden");
      native.after(mine);
    }
    const checked = (label) => content.querySelector(`flow-toggles[aria-label="${label}"] button[aria-checked="true"]`)?.textContent.trim() ?? "";
    const count = parseInt(checked("Output count").replace(/\D/g, ""), 10) || 1;
    const who = keyWords(info.route);
    let price = "";
    if (info.type === "video") {
      const res = o.resolution && info.extraResolutions.includes(o.resolution) ? o.resolution : checked("Video resolution") || info.resolutions?.[0] || "720p";
      // Flow's own length slider ("Length 8 Sec") replaced its length buttons for some models. A clip in the prompt
      // shows "Length based on ingredient · 6s" instead (seen live 2026-11-22).
      const secs = clipSeconds || parseInt(checked("Video duration"), 10) || parseInt(content.innerText.match(/Length\s*(?:based on ingredient\s*[·:|.\-–]?\s*)?(\d+)\s*(?:Sec|s)\b/i)?.[1], 10) || 0;
      const per = (info.prices?.[res] ?? info.prices?.[info.madeIn])?.[o.audio === false ? "silent" : "sound"] ?? 0;
      // A clip in the prompt is billed with the input video too: the one live run (4s, 720p, 2026-11-22) cost 1.5 times
      // the text price, so show that as the top of the range until more runs say otherwise.
      const clip = clipSeconds || /based on ingredient/i.test(content.innerText);
      price = per ? `About ${money(per * secs * count)}${clip ? ` to ${money(per * secs * count * 1.5)}` : ""}, ` : "";
    } else {
      // The size picked in the Picture size row right now (same rule as the bridge), so a new size shows its price at
      // once. Some prices are a range: Grok's quality and Seedream's high resolution price are not Flow Plus choices.
      const sizes = info.resolutions ?? [];
      const c = info.costs?.[sizes.includes(o.resolution) ? o.resolution : sizes[0] ?? ""];
      if (c) {
        const [lo, hi] = [c[0] * count, c[1] * count];
        price = hi < 0.01 ? "Under $0.01, " : `About ${cents(lo)}${cents(hi) !== cents(lo) ? ` to ${cents(hi)}` : ""}, `;
      }
    }
    const text = info.route === "test" ? "Free test model, no charge" : who ? `${price}paid on ${who}`.replace(/^p/, "P") : "No key yet: add one in Settings, API keys";
    const span = mine.querySelector(".credit-cost-label") ?? mine;
    if (span.textContent !== text) span.replaceChildren(el("span", { text }));
  }

  const familyNamed = (name) => [...(S.order?.video ?? []), ...(S.order?.image ?? [])].find((id) => S.families[id]?.name === name) ?? null;
  const currentFamily = () => {
    const content = document.querySelector("flow-prompt-box-settings .settings-content");
    const trigger = content?.querySelector(".model-select-trigger-content");
    // Only the button's own text, not the arrow icon's name ("arrow_drop_down").
    const name = trigger ? [...trigger.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join("").trim() : "";
    return name && S ? familyNamed(name) : null;
  };

  function syncSettings() {
    const content = document.querySelector("flow-prompt-box-settings .settings-content");
    if (!content) return;
    const fam = currentFamily();
    if (content.querySelector(".model-select-trigger-content") && fam !== lastFam) {
      lastFam = fam;
      api("lastFamily", fam).catch(() => {});
    }
    const info = fam ? S?.families?.[fam] : null;
    if (!info) {
      removeExtras(content);
      syncLength(content, false);
      content.querySelector(".fp-block")?.remove();
      content.querySelector(".fp-divider")?.remove();
      content.querySelector(".fp-res")?.remove();
      syncCost(content, null);
      return;
    }
    addStyle();
    const o = optionsFor(fam);
    if (info.type === "video") {
      syncExtras(content, "Aspect ratio", "aspect", fam, info.extraAspects, o.aspect, "end");
      syncExtras(content, "Video resolution", "resolution", fam, info.extraResolutions, o.resolution, "start");
      syncOwnRes(content, fam, info, o);
      syncLength(content, true);
    } else {
      removeExtras(content);
      syncLength(content, false);
      content.querySelector(".fp-res")?.remove();
    }
    syncBlock(content, fam, info, o);
    syncCost(content, fam, info, o);
  }
  // A clip's own page has the model menu without the settings around it. Flow writes its price under the names.
  function syncPageMenu() {
    const menu = document.querySelector(".cdk-overlay-container .flow-model-picker-panel");
    const page = menu && S && pageTrigger();
    if (!page) return;
    const fam = familyNamed(modelName(page));
    const seconds = Math.round(document.querySelector("flow-scene-editor-canvas video")?.duration || 0);
    syncCost(menu, fam, S.families[fam], fam && optionsFor(fam), seconds);
  }

  // The summary chip under the prompt ("Video · 720p · 6s ▭ x1") shows the extra shape / 480p while one is picked.
  function patchNode(node, make) {
    if (node.__fpSet !== node.data) node.__fpOrig = node.data; // Flow wrote a new value
    const want = make(node.__fpOrig);
    if (node.data !== want) node.data = want;
    node.__fpSet = want;
  }
  function syncChip() {
    const chip = document.querySelector(".settings-summary");
    if (!chip) return;
    const info = lastFam && S?.families?.[lastFam]?.type === "video" ? S.families[lastFam] : null;
    const o = info ? optionsFor(lastFam) : {};
    const res = info && info.extraResolutions.includes(o.resolution) ? o.resolution : null;
    const asp = info && info.extraAspects.includes(o.aspect) ? o.aspect : null;
    for (const n of chip.childNodes) if (n.nodeType === 3) patchNode(n, (t) => (res ? t.replace(/\b\d{3,4}p\b/, res) : t));
    const ic = chip.querySelector("mat-icon")?.firstChild;
    if (ic?.nodeType === 3) patchNode(ic, (t) => (asp ? ASPECT_ICON[asp] : t));
  }

  // ---- Flow Plus clips in Flow's Download menu -------------------------------------------------------------------
  // Flow Plus clips show as Flow's own clips, so Reuse prompt works (flowproto.mjs fixClips). Google's upscaler refuses
  // them, so the helper upscales them on the Mac instead (bridge.mjs upscaleForFlow). Its 4K row stays hidden: 4K is
  // Flow's Ultra plan only. The clips' picture link tokens (the part after /asb/) come from the bridge, asked again on
  // every click so a fresh page never misses them. The clip is the tile last clicked, or on a clip's own page the
  // selected step.
  const TILES = "flow-grid-tile-container, flow-editor-history-step-video, flow-editor-history-step-image";
  let clipLinks = new Set();
  // The tile itself, not the clicked part: the playing video inside it is swapped out when a menu opens.
  let lastTile = null;
  document.addEventListener("pointerdown", (e) => {
    if (e.target.closest?.(".cdk-overlay-container")) return;
    lastTile = e.target.closest?.(TILES) ?? null;
    api("clipLinks").then((list) => {
      clipLinks = new Set(list);
      syncDownloads();
    }, () => {});
  }, true);
  function syncDownloads() {
    const rows = [...document.querySelectorAll(".cdk-overlay-container flow-menu-item")].filter((r) => /\bUpscaled\b/.test(r.textContent) && /4K/.test(r.textContent));
    if (!rows.length) return;
    const tile = lastTile?.isConnected ? lastTile : null;
    // The picture, or the video that replaces it while the tile plays.
    const media = (tile ?? document.querySelector("flow-tile-container.selected"))?.querySelector('img[src*="/asb/"], video[src*="/asb/"]');
    const mine = clipLinks.has(media?.src.split("/asb/")[1].split(/[=?#]/)[0]);
    for (const r of rows) setClass(r, "fp-hidden", mine);
  }

  // ---- Reuse prompt on a Flow Plus picture ----------------------------------------------------------------------
  // Flow brings back the prompt, the shape and the input pictures by itself (flowproto.mjs fixPictures), but it keeps
  // the model that is picked: Google's list has no number for a Flow Plus model. So the picture's own model is picked
  // here, in Flow's own model menu, with the version and picture size it was made with.
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => {
    for (let t = 0; t <= ms; t += 50) {
      const v = fn();
      if (v) return v;
      await wait(50);
    }
    return null;
  };
  const settingsButton = () => document.querySelector("button.settings-trigger-button");
  const pageTrigger = () => document.querySelector("button.model-picker-trigger"); // a clip's own page has it in the prompt box
  const modelTrigger = () => pageTrigger() ?? document.querySelector("flow-prompt-box-settings .settings-content .model-select-trigger-content");
  const modelName = (trigger) => trigger.querySelector(".mdc-button__label")?.textContent.trim() ?? [...trigger.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join("").trim();
  const modelRows = () => [...document.querySelectorAll(".cdk-overlay-container button[role=menuitem]")];
  const rowName = (row) => row.innerText.trim().split("\n")[0].trim();
  async function pickModel(name) {
    const wasOpen = Boolean(modelTrigger());
    addStyle();
    document.documentElement.classList.add("fp-quiet"); // the menus open and close unseen
    try {
      if (!wasOpen) settingsButton()?.click();
      const trigger = await until(modelTrigger, 2000);
      if (!trigger) return false;
      if (modelName(trigger) === name) return true;
      (trigger.closest("button") ?? trigger).click();
      const row = await until(() => modelRows().find((r) => rowName(r) === name), 800);
      if (!row || row.disabled || row.getAttribute("aria-disabled") === "true") {
        document.querySelector(".cdk-overlay-backdrop:last-of-type")?.click();
        return false;
      }
      row.click();
      return Boolean(await until(() => modelTrigger() && modelName(modelTrigger()) === name, 2000));
    } finally {
      await wait(60);
      if (!wasOpen && modelTrigger()) settingsButton()?.click();
      setTimeout(() => document.documentElement.classList.remove("fp-quiet"), 250);
    }
  }
  // ---- a clip in the prompt keeps the picked model ----------------------------------------------------------------
  // With a clip in a video prompt, and on a clip's own page, Flow drops the picked model: it takes the one that made the
  // clip, or Omni, which spends Flow credits (seen live 2026-12-21, in the chat layout and the narrow one). On the
  // clip's own page it does that again after every change that is sent. So the pick is made there again, each time: the
  // model he picked with the clip in, or else his usual one, when that one can change a clip.
  let clipIn = null; // { key: the clips in the prompt, or the page of one clip, name: the model he picked there, ... }
  let pressed = false; // the mouse button is down: a drag must not lose its end
  const menuOpen = () => document.querySelector(".cdk-overlay-container [role=menu]");
  function keepPick() {
    const page = pageTrigger();
    const key = page ? location.pathname : [...document.querySelectorAll("flow-video-ingredient-chip img")].map((img) => img.src).join();
    const chip = page ?? (key && settingsButton()); // a plain chat message has none: no model is picked for it
    if (!chip) return (clipIn = null);
    if (!S || forAgents()) return;
    if (clipIn?.key !== key) clipIn = { key, name: clipIn?.name, picked: false, failed: 0, since: 0, count: 0 };
    const now = clipIn;
    if (now.busy || now.failed > 1 || pressed || menuOpen()) return;
    if (!S.clipModels) { // this page asked before Flow's model list came in
      now.busy = true;
      now.failed++;
      return void refresh().finally(() => ((now.busy = false), S.clipModels && keepPick()));
    }
    const name = now.name ?? S.clipModels[parsed(getItem.call(store, PICKS)).videoModelFamilyId];
    if (!name) return;
    // The button names the model, but in the narrow layout it says "Video · 720p · 4s". A picture prompt is left alone.
    const words = page ? modelName(page) : chip.textContent;
    const shown = Object.values(S.clipModels).filter((n) => words.includes(n)).sort((a, b) => b.length - a.length)[0];
    if (shown ? shown === name : now.picked || !/^\s*Video\b/.test(words)) return;
    if (Date.now() - now.since > 10000) Object.assign(now, { since: Date.now(), count: 0 });
    if (++now.count > 8) return (now.failed = 2); // Flow keeps taking it back: leave it, the box shows what will be used
    now.busy = true;
    besideTyping(() => pickModel(name))
      .then((picked) => (picked ? Object.assign(now, { picked, failed: 0 }) : now.failed++), (e) => console.warn("Flow Plus model:", e))
      .finally(() => ((now.busy = false), keepPick()));
  }
  document.addEventListener("click", (e) => {
    const row = clipIn && e.isTrusted && e.target.closest?.(".cdk-overlay-container button[role=menuitem]");
    if (row && modelTrigger()?.closest("button").getAttribute("aria-expanded") === "true") clipIn.name = rowName(row);
  }, true);
  for (const type of ["pointerdown", "pointerup", "pointercancel"]) {
    window.addEventListener(type, (e) => {
      pressed = type === "pointerdown" && e.button === 0;
      if (clipIn && !pressed) setTimeout(keepPick);
    }, true);
  }
  // The menus take the cursor out of the prompt for a moment. It goes back where it was, with what was typed meanwhile,
  // and a click waits until the menus are shut. Enter does nothing in that moment: Flow sends on a real key press only.
  async function besideTyping(work) {
    const box = document.activeElement;
    const typing = Boolean(box?.isContentEditable);
    const range = typing && getSelection()?.rangeCount ? getSelection().getRangeAt(0).cloneRange() : null;
    const keys = [];
    let shut = false;
    let clicked = null;
    let away = false; // he clicked something: the cursor stays there
    const hold = (e) => {
      if (!e.isTrusted || e.metaKey || e.ctrlKey) return;
      if (e.type !== "keydown") away = true;
      if (shut && away) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === "keydown") keys.push(e.key);
      if (e.type === "click") clicked = e.target;
    };
    const HELD = ["keydown", "pointerdown", "mousedown", "pointerup", "mouseup", "click"];
    for (const type of HELD) window.addEventListener(type, hold, true);
    try {
      const done = await work();
      shut = true;
      if (clicked?.isConnected) clicked.click();
      await wait(150); // Flow puts the cursor on its own button first
      return done;
    } finally {
      for (const type of HELD) window.removeEventListener(type, hold, true);
      if (typing && box.isConnected && (keys.length || !away)) {
        box.focus();
        if (range && box.contains(range.startContainer)) {
          getSelection()?.removeAllRanges();
          getSelection()?.addRange(range);
        }
        for (const key of keys) {
          if (key.length === 1) document.execCommand("insertText", false, key);
          else if (key === "Backspace") document.execCommand("delete");
        }
      } else if (!typing && !away) {
        document.activeElement?.blur(); // Flow leaves the cursor, and a blue ring, on the button of the menu
        if (box?.isConnected) box.focus();
      }
    }
  }
  async function reusePicture(id) {
    const made = await api("picture", id);
    const info = made && (S ?? (await refresh()))?.families?.[made.family];
    if (!info) return;
    // Flow fills the prompt box first (it may switch from Video to Image on the way); the model is picked after that.
    const start = (t) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    await until(() => start(document.querySelector('[role="textbox"]')?.innerText) === start(made.prompt), 3000);
    await wait(120);
    const picked = await pickModel(info.name);
    // Back to typing in the prompt, where Flow's own Reuse prompt leaves the cursor (the menus took it).
    await wait(150);
    const box = document.querySelector('[role="textbox"]');
    if (box && document.activeElement !== box) {
      box.focus();
      getSelection()?.selectAllChildren(box);
      getSelection()?.collapseToEnd();
    }
    if (!picked) return;
    const tier = made.tier ?? "";
    if (tier !== (optionsFor(made.family).tier ?? "") && (info.tiers ?? []).some((t) => t.value === tier)) {
      await api("setOption", { family: made.family, name: "tier", value: tier });
      await refresh();
    }
    const sizes = S?.families?.[made.family]?.resolutions ?? [];
    if (made.resolution && sizes.includes(made.resolution) && optionsFor(made.family).resolution !== made.resolution) setOption(made.family, "resolution", made.resolution);
  }
  document.addEventListener("click", (e) => {
    // The button on a tile or next to an opened picture, or the row in a tile's More options menu.
    const button = e.target.closest?.('button[aria-label="Reuse prompt"], .cdk-overlay-container [role="menuitem"]');
    if (!button) return;
    let img = null;
    if (button.matches('[role="menuitem"]')) {
      if (!/Reuse prompt/.test(button.textContent)) return;
      img = (lastTile?.isConnected ? lastTile : null)?.querySelector("img[data-media-id]");
    } else for (let box = button.parentElement, n = 0; box && !img && n < 12; box = box.parentElement, n++) img = box.querySelector("img[data-media-id]");
    const id = img?.getAttribute("data-media-id");
    if (id) reusePicture(id).catch((err) => console.warn("Flow Plus reuse:", err));
  }, true);

  // ---- Flow's Download gets the full-quality file --------------------------------------------------------------
  // Google keeps only a smaller copy of each Flow Plus clip (uploads come back 1280 pixels wide at about 2 Mbps: a
  // 1080 x 1920 Wan clip of 76 MB downloaded as 1280 x 2274 and 1.8 MB, 2026-11-05). The helper keeps the file the model
  // made (bridge.mjs keepOriginal). Flow's Download fetches the clip's video link, makes a file of it and saves it under
  // its own name, so right after a click on the "Original size" row that one fetch gets the full-quality file instead.
  // Files come from the helper in 8 MB parts (one big reply is too much for Chrome's link to the helper), and so do the
  // Mac's Upscaled files.
  let armed = 0;
  document.addEventListener("click", (e) => {
    const row = e.target.closest?.(".cdk-overlay-container flow-menu-item");
    if (row && /Original size/.test(row.textContent)) armed = Date.now();
  }, true);
  const pageFetch = window.fetch;
  const readParts = async (src) => {
    const chunks = [];
    for (let i = 0, parts = 1; i < parts; i++) {
      const r = await pageFetch(`${src}?part=${i}`, { cache: "no-store" });
      if (!r.ok) throw new Error(`Flow Plus could not read the clip (${r.status}).`);
      parts = Number(r.headers.get("x-parts") || 1);
      chunks.push(await r.blob());
    }
    return new Response(new Blob(chunks, { type: "video/mp4" }), { status: 200, headers: { "content-type": "video/mp4" } });
  };
  window.fetch = function (input, init) {
    const url = String(typeof input === "string" ? input : input?.url ?? input?.href ?? "");
    const upscaled = !/[?&]part=/.test(url) && url.match(/^https:\/\/flow\.google\.com\/__flowplus\/upscaled\/([\w-]+)/);
    const clip = Date.now() - armed < 30000 && url.match(/^https:\/\/flow-content\.google\/video\/([0-9a-f-]{36})[?=]/);
    if (!upscaled && !clip) return pageFetch.apply(this, arguments);
    return (async () => {
      try {
        if (upscaled) return await readParts(`/__flowplus/upscaled/${upscaled[1]}`);
        if (await api("original", clip[1]).catch(() => 0)) {
          armed = 0;
          return await readParts(`/__flowplus/original/${clip[1]}`);
        }
      } catch (e) {
        console.warn("Flow Plus download:", e);
        window.__flowPlusToast?.(`Flow Plus: ${e.message}`);
        if (upscaled) throw e;
      }
      return pageFetch.call(this, input, init);
    })();
  };

  // ---- keep everything in step with Flow -------------------------------------------------------------------------
  let timer = 0;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      try {
        syncScreens();
        syncSettings();
        syncPageMenu();
        syncChip();
        syncCards();
      } catch (e) {
        console.warn("Flow Plus panel:", e);
      }
    }, 30);
  }
  const start = () => {
    addStyle();
    // Download rows and chat answers are looked at right away, before they are drawn, so nothing flashes.
    new MutationObserver(() => {
      syncDownloads();
      syncAnswers();
      schedule();
      keepPick(); // at once: Enter right after adding a clip must not go out with the wrong model
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-checked", "aria-expanded"] });
    refresh();
  };
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
  window.__flowPlusOpenKeys = openKeys; // for tests
  window.__flowPlusOpenSounds = openSounds;
})();
