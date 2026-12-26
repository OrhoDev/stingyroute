// Likely scheduled wakes for runtimes that send no session header: a new prompt after a long idle gap from the same
// client, model and credential. A label for the dashboard only. It never changes or reroutes a request.
import crypto from "node:crypto";
import { redactLogText } from "./redact.js";
import { runtimeIdentity } from "./runtimes.js";

export const WAKE_KEY_MAX = 200;
export const WAKE_RECENT_MAX = 20;
export const DEFAULT_WAKE_IDLE_MINUTES = 20;
export const HEARTBEAT_CLIENTS = new Set(["openclaw", "cline", "openhands"]);

const seen = new Map();
let recent = [];
let total = 0;

let store = null;
let loaded = false;

export function setWakeStore(next) {
  store = next;
  loaded = false;
}

export function resetWakes() {
  seen.clear();
  recent = [];
  total = 0;
  loaded = false;
}

const dump = () => ({ seen: [...seen], recent, total });

function ready() {
  if (loaded || !store) return;
  loaded = true;
  const kept = store.load();
  for (const pair of (Array.isArray(kept?.seen) ? kept.seen : []).slice(-WAKE_KEY_MAX)) {
    if (Array.isArray(pair) && typeof pair[0] === "string" && Number.isFinite(pair[1])) seen.set(pair[0], pair[1]);
  }
  if (Array.isArray(kept?.recent)) recent = kept.recent.filter((row) => row && typeof row === "object").slice(0, WAKE_RECENT_MAX);
  total = Number(kept?.total) || 0;
}

export function normalizeRuntimes(value) {
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error("settings.runtimes must be an object");
  const minutes = value?.wakeIdleMinutes ?? DEFAULT_WAKE_IDLE_MINUTES;
  if (!(Number.isInteger(minutes) && minutes >= 0 && minutes <= 100_000)) {
    throw new Error("settings.runtimes.wakeIdleMinutes must be a whole number from 0 to 100000");
  }
  return { wakeIdleMinutes: minutes };
}

// A request that answers tool calls belongs to a turn already running, however long the tool took.
function continuesTurn(body) {
  const history = body?.messages ?? body?.input ?? body?.contents;
  const last = Array.isArray(history) ? history.at(-1) : null;
  if (!last) return false;
  if (last.role === "tool" || last.type === "function_call_output") return true;
  const parts = Array.isArray(last.content) ? last.content : Array.isArray(last.parts) ? last.parts : [];
  return parts.some((part) => part?.type === "tool_result" || part?.functionResponse);
}

// Returns true when this request looks like a scheduled wake. The credential is only kept as a hash.
export function noteWake(headers = {}, body = {}, settings = {}, { model = body?.model, now = Date.now() } = {}) {
  const minutes = settings.runtimes?.wakeIdleMinutes ?? DEFAULT_WAKE_IDLE_MINUTES;
  const found = runtimeIdentity(headers);
  if (!minutes || !found || found.session || !HEARTBEAT_CLIENTS.has(found.client)) return false;
  const credential = String(headers.authorization || headers["x-api-key"] || headers["x-goog-api-key"] || "");
  const key = crypto.createHash("sha256").update(JSON.stringify([found.client, String(model || ""), credential])).digest("hex").slice(0, 32);
  ready();
  const last = seen.get(key);
  seen.delete(key);
  seen.set(key, now);
  while (seen.size > WAKE_KEY_MAX) seen.delete(seen.keys().next().value);
  store?.save(dump);
  if (last === undefined || now - last < minutes * 60_000 || continuesTurn(body)) return false;
  total += 1;
  recent = [{ at: new Date(now).toISOString(), client: found.client, model: redactLogText(String(model || "")).slice(0, 120), idleMinutes: Math.round((now - last) / 60_000) }, ...recent].slice(0, WAKE_RECENT_MAX);
  return true;
}

export function wakeSnapshot() {
  ready();
  return { total, recent };
}
