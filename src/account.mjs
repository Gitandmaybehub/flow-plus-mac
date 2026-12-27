// Optional preferred Google account Flow Plus opens Flow on. Useful when more than one Google account is signed in
// (for example, a Google AI Pro or Ultra account alongside a personal account). Set "googleAccount" in
// ~/.flow-plus/config.json (or FLOWPLUS_GOOGLE_ACCOUNT; empty turns it off).
// Flow takes an account by address in ?authuser=<email> and switches to that account's own path (/u/1/...). When that
// account is not signed in, Flow quietly opens the first signed-in account instead.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function googleAccount(home) {
  let set = process.env.FLOWPLUS_GOOGLE_ACCOUNT;
  if (set === undefined) {
    try {
      set = JSON.parse(readFileSync(join(home, "config.json"), "utf8"))?.googleAccount;
    } catch {}
  }
  set = String(set ?? "").trim();
  return EMAIL.test(set) ? set : "";
}

export function saveGoogleAccount(home, email) {
  const val = String(email ?? "").trim();
  if (val && !EMAIL.test(val)) return { ok: false, message: "Enter a full email address (for example: you@example.com)." };
  const file = join(home, "config.json");
  let cfg = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cfg = parsed;
  } catch {}
  if (val) cfg.googleAccount = val;
  else delete cfg.googleAccount;
  mkdirSync(home, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  renameSync(part, file);
  return { ok: true, account: val, message: val ? `Saved ${val}. Reopen Flow Plus to switch accounts.` : "Cleared. Flow Plus will use Flow's default signed-in account." };
}

// A Flow address that opens on that account. An address that already names an account (/u/N/ or authuser) is kept.
export function withAccount(url, account) {
  if (!account) return url;
  const u = new URL(url);
  if (/^\/u\/\d+(?=\/|$)/.test(u.pathname) || u.searchParams.has("authuser")) return url;
  u.searchParams.set("authuser", account);
  return u.toString();
}

// Where a clip is uploaded into a Flow project, for the account the page is on. Flow's upload address has no account
// path, so a page on /u/1 must name its account as ?authuser=1. Without it the upload goes to the first account and
// Flow answers 403 "User does not have access to project".
export function videoUploadPath(projectId, pageUrl) {
  const n = String(pageUrl ?? "").match(/^https?:\/\/[^/]+\/u\/(\d+)(?=[/?#]|$)/)?.[1];
  return `/upload/v1/flow/upload/video/${projectId}${n ? `?authuser=${n}` : ""}`;
}
