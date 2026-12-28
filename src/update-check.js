// Says when a newer StingyRoute is on npm. It asks the public npm registry at most once a day and sends nothing about you.
// Off with settings.updateCheck false, STINGYROUTE_NO_UPDATE_CHECK=1 or NO_UPDATE_NOTIFIER=1.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, ensureHome, stingyHome } from "./config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URL_LATEST = "https://registry.npmjs.org/stingyroute/latest";
const DAY_MS = 24 * 60 * 60 * 1000;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

const file = () => path.join(stingyHome(), "update-check.json");
const installed = () => JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

function stored() {
  try {
    const value = JSON.parse(fs.readFileSync(file(), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function save(value) {
  ensureHome();
  atomicWriteJson(file(), value);
}

export function isNewer(candidate, current) {
  if (!VERSION.test(candidate) || !VERSION.test(current)) return false;
  const [a, b] = [candidate, current].map((version) => version.split(".").map(Number));
  const at = a.findIndex((part, i) => part !== b[i]);
  return at >= 0 && a[at] > b[at];
}

const enabled = (settings, env) => settings?.updateCheck !== false && !env.STINGYROUTE_NO_UPDATE_CHECK && !env.NO_UPDATE_NOTIFIER && !env.CI;

// Never throws and never holds anything up: no answer simply means no notice.
export async function checkForUpdate({ settings, env = process.env, now = Date.now(), fetchImpl = fetch } = {}) {
  try {
    if (!enabled(settings, env)) return;
    const before = stored();
    if (now - Number(before.checkedAt || 0) < DAY_MS) return;
    // Written first, so that a computer without internet does not try again at every start.
    save({ ...before, checkedAt: now });
    const res = await fetchImpl(URL_LATEST, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
    const { version } = await res.json();
    if (VERSION.test(version)) save({ ...stored(), latest: version });
  } catch {
    // Offline, or npm is down.
  }
}

// The notice, or "". With `daily` it is given at most once a day.
export function updateNotice({ settings, env = process.env, now = Date.now(), current = installed(), daily = false } = {}) {
  if (!enabled(settings, env)) return "";
  const state = stored();
  if (!isNewer(state.latest, current)) return "";
  if (daily) {
    if (now - Number(state.toldAt || 0) < DAY_MS) return "";
    save({ ...state, toldAt: now });
  }
  // People without Node.js of their own have this file instead of npx.
  const launcher = process.platform === "win32" ? "stingyroute.cmd" : "stingyroute";
  const command = fs.existsSync(path.join(stingyHome(), launcher)) ? path.join(stingyHome(), launcher.replace(".cmd", "")) : "npx stingyroute@latest";
  return `StingyRoute ${state.latest} is out (you have ${current}). To update, run in a terminal: ${command}`;
}
