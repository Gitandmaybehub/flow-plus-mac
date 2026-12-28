#!/usr/bin/env node
// API keys live in the Mac's Keychain (service "flow-plus"), never in files.
//   node src/keys.mjs                -> shows which keys are saved
//   node src/keys.mjs set openrouter -> saves your OpenRouter key in macOS Keychain (one key for every model)
//   node src/keys.mjs set byteplus   -> saves a maker's direct key (used first for that maker's models)
//   node src/keys.mjs remove byteplus
//   providers: openrouter, byteplus, alibaba, xai, bfl, openai, elevenlabs, minimax, google
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVICE = process.env.FLOWPLUS_KEY_SERVICE ?? "flow-plus"; // tests use another name so they never touch real keys
// OpenRouter first: one key works for every model. The makers' own keys are used first for their own models.
export const PROVIDERS = {
  openrouter: { label: "OpenRouter (every model)", env: "FLOWPLUS_OPENROUTER_KEY", getUrl: "https://openrouter.ai/settings/keys" },
  byteplus: { label: "BytePlus (Seedance, Seedream)", env: "FLOWPLUS_BYTEPLUS_KEY", getUrl: "https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey" },
  alibaba: { label: "Alibaba Cloud Model Studio (Wan, Qwen)", env: "FLOWPLUS_ALIBABA_KEY", getUrl: "https://modelstudio.console.alibabacloud.com/?tab=playground#/api-key" },
  xai: { label: "xAI (Grok Imagine, Grok Voice)", env: "FLOWPLUS_XAI_KEY", getUrl: "https://console.x.ai" },
  bfl: { label: "Black Forest Labs (FLUX)", env: "FLOWPLUS_BFL_KEY", getUrl: "https://dashboard.bfl.ai" },
  openai: { label: "OpenAI (GPT Image)", env: "FLOWPLUS_OPENAI_KEY", getUrl: "https://platform.openai.com/api-keys" },
  elevenlabs: { label: "ElevenLabs (Eleven voices)", env: "FLOWPLUS_ELEVENLABS_KEY", getUrl: "https://elevenlabs.io/app/settings/api-keys" },
  minimax: { label: "MiniMax (Hailuo, MiniMax Speech)", env: "FLOWPLUS_MINIMAX_KEY", getUrl: "https://www.minimax.io/platform" },
  google: { label: "Google Gemini API (Lyria music, Gemini voices)", env: "FLOWPLUS_GOOGLE_KEY", getUrl: "https://aistudio.google.com/apikey" },
};

// OpenRouter keys start with "sk-or-", so one box can take either kind of key.
export const keySlot = (provider, value) => (value.startsWith("sk-or-") ? "openrouter" : provider);

// Read keys are remembered for 30 seconds: the panel asks about every model at once, and each Keychain read is slow.
const seen = new Map();
export function getKey(provider) {
  const env = process.env[PROVIDERS[provider]?.env];
  if (env) return env.trim();
  const hit = seen.get(provider);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  let value = "";
  try {
    value = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", provider, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch (e) {
    // 44 means no key is saved. Anything else is a read that went wrong: not remembered, so the next one can work.
    if (e.status !== 44) return "";
  }
  seen.set(provider, { value, at: Date.now() });
  return value;
}

export function setKey(provider, value) {
  // The key goes to `security -i` on stdin (hex, so no quoting), never on the command line where other processes can read it.
  if (!/^[\w.-]+$/.test(SERVICE) || !/^[\w.-]+$/.test(provider)) throw new Error("Bad key slot.");
  const hex = Buffer.from(String(value), "utf8").toString("hex");
  execFileSync("security", ["-i"], { input: `add-generic-password -U -s "${SERVICE}" -a "${provider}" -X ${hex}\n`, stdio: ["pipe", "ignore", "ignore"], timeout: 10_000 });
  seen.delete(provider);
}

export function deleteKey(provider) {
  try {
    execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", provider], { stdio: "ignore", timeout: 10_000 });
  } catch {}
  seen.delete(provider);
}

// For the keys screen: saved or not, and the last 4 characters (never the whole key).
export function keyInfo(provider) {
  const k = getKey(provider);
  return { saved: Boolean(k), last4: k ? k.slice(-4) : "", fromEnv: Boolean(process.env[PROVIDERS[provider].env]) };
}

// Native Mac dialog with a hidden text field. Returns "" when cancelled.
export function askKey(provider) {
  const label = PROVIDERS[provider].label;
  const script = `display dialog "Paste your ${label} API key. It is saved in your Mac's Keychain." default answer "" with hidden answer with title "Flow Plus" buttons {"Skip", "Save"} default button "Save"
if button returned of result is "Save" then return text returned of result
return ""`;
  try {
    return execFileSync("osascript", ["-e", script], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// Same dialog without blocking (the bridge keeps serving Flow while it is open). Takes the model's own key or an
// OpenRouter key; save it with setKey(keySlot(provider, value), value).
export function askKeyAsync(provider) {
  const label = PROVIDERS[provider].label;
  const script = `display dialog "Paste your ${label} API key, or an OpenRouter key (starts with sk-or-). It is saved in your Mac's Keychain." default answer "" with hidden answer with title "Flow Plus" buttons {"Cancel", "Save"} default button "Save"
return text returned of result`;
  return new Promise((resolve) => execFile("osascript", ["-e", script], { encoding: "utf8" }, (err, out) => resolve(err ? "" : String(out).trim())));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, provider] = process.argv.slice(2);
  if (cmd === "set" && PROVIDERS[provider]) {
    const v = askKey(provider);
    if (v) {
      const slot = keySlot(provider, v);
      setKey(slot, v);
      console.log(`Saved the ${PROVIDERS[slot].label} key.`);
    } else console.log("Nothing saved.");
  } else if (cmd === "remove" && PROVIDERS[provider]) {
    deleteKey(provider);
    console.log(`Removed the ${PROVIDERS[provider].label} key.`);
  } else {
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const info = keyInfo(id);
      console.log(`${p.label}: ${info.saved ? `saved (...${info.last4})` : "missing"}  (npm run keys -- set ${id})`);
    }
  }
}
