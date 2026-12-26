// Session-pinned API key pools. A provider may list several keys (accounts) in `apiKeyEnvs`, next to `apiKeyEnv`.
// A session keeps the key it was first given, so its provider-side prompt cache stays warm. A key that answers
// 401, 403, 429 or 5xx cools down for 60 seconds, which only steers new sessions and sessions whose cache is cold.
import crypto from "node:crypto";

export const CREDENTIAL_COOLDOWN_MS = 60 * 1000;
const PIN_MAX = 2000;
const COOL_MAX = 500;
const HOUR_MS = 60 * 60 * 1000;

const pins = new Map();
const cooling = new Map();

export function resetCredentialPools() {
  pins.clear();
  cooling.clear();
}

export function poolSizes() {
  return { pins: pins.size, cooling: cooling.size };
}

export function poolEnvNames(provider) {
  const names = [provider?.apiKeyEnv, ...(Array.isArray(provider?.apiKeyEnvs) ? provider.apiKeyEnvs : [])];
  return [...new Set(names.filter(Boolean))];
}

const usable = (provider) => poolEnvNames(provider).filter((name) => process.env[name]);

export function isPooled(provider) {
  return Array.isArray(provider?.apiKeyEnvs) && provider.apiKeyEnvs.length > 0 && usable(provider).length > 1;
}

export function isCredentialFailure(status) {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status < 600);
}

// The session, not the agent lane: subagents and forks read the parent's cache only on the same account.
// `fallback` identifies a conversation whose client names no session.
export function sessionKeyFor(body, headers = {}, fallback = "") {
  let fromUserId = "";
  const userId = body?.metadata?.user_id;
  if (typeof userId === "string") {
    try {
      fromUserId = String(JSON.parse(userId).session_id || "");
    } catch {
      fromUserId = /session_([0-9a-f-]{36})/.exec(userId)?.[1] || "";
    }
  }
  const session = headers["x-claude-code-session-id"] || fromUserId || headers["x-codex-parent-thread-id"]
    || headers.session_id || headers["session-id"] || headers["x-session-id"] || body?.session_id || body?.prompt_cache_key;
  return String(session || fallback || "");
}

// How long the provider may still hold the prefix. Erring long only means a session stays put longer.
export function warmWindowMs(provider, body, settings) {
  const oneHour = JSON.stringify(body?.system ?? "").includes('"ttl":"1h"') || JSON.stringify(body?.messages?.at?.(-1) ?? "").includes('"ttl":"1h"');
  if (provider?.dialect !== "anthropic") return 30 * 60 * 1000;
  const base = oneHour ? HOUR_MS : 5 * 60 * 1000;
  const warm = settings?.cacheKeepWarm;
  // Pings keep the entry alive for as long as they run.
  return warm?.enabled ? base + (warm.maxPings ?? 11) * (warm.intervalMs ?? 270_000) : base;
}

const isCooling = (providerId, env, now) => (cooling.get(`${providerId}\n${env}`) || 0) > now;

// A stable order per session, so a restart hands a session the same key again.
function ranked(providerId, session, envs) {
  const score = (env) => crypto.createHash("sha256").update(JSON.stringify([session, providerId, env])).digest("hex");
  return envs.map((env) => [score(env), env]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, env]) => env);
}

function savePin(id, pin) {
  pins.delete(id);
  pins.set(id, pin);
  while (pins.size > PIN_MAX) pins.delete(pins.keys().next().value);
}

// Returns null for a provider without a pool. Otherwise a lease on one key: `provider` is a copy pointing at it.
export function leaseCredential(provider, session, { warmMs = 5 * 60 * 1000, now = Date.now } = {}) {
  if (!isPooled(provider)) return null;
  const id = `${provider.id}\n${session}`;
  const envs = usable(provider);
  const order = ranked(provider.id, session, envs);
  const free = (skip) => order.find((env) => !skip.has(env) && !isCooling(provider.id, env, now()));
  const held = pins.get(id);
  const kept = held && envs.includes(held.env);
  const warm = Boolean(kept) && now() < held.warmUntil;
  const tried = new Set();
  let env = kept ? held.env : free(tried) || order[0];
  // Only a cold or new session may leave a cooling key.
  if (kept && !warm && isCooling(provider.id, env, now())) env = free(tried) || env;
  savePin(id, { env, warmUntil: kept && env === held.env ? held.warmUntil : 0 });

  const lease = {
    warm,
    get env() {
      return env;
    },
    get provider() {
      return { ...provider, apiKeyEnv: env };
    },
    // Every key is cooling and this session has no cache to protect, so the provider can be passed over.
    get exhausted() {
      return !warm && envs.every((name) => isCooling(provider.id, name, now()));
    },
    // A warm session takes the upstream's error instead of moving to another key or provider.
    holds(status) {
      return warm && isCredentialFailure(status);
    },
    report(status) {
      if (status >= 200 && status < 300) {
        savePin(id, { env, warmUntil: now() + warmMs });
      } else if (isCredentialFailure(status)) {
        const key = `${provider.id}\n${env}`;
        cooling.delete(key);
        cooling.set(key, now() + CREDENTIAL_COOLDOWN_MS);
        while (cooling.size > COOL_MAX) cooling.delete(cooling.keys().next().value);
      }
    },
    // Moves a session that has no warm cache to another healthy key. False when it may not or cannot move.
    rotate() {
      if (warm) return false;
      tried.add(env);
      const next = free(tried);
      if (!next) return false;
      env = next;
      savePin(id, { env, warmUntil: 0 });
      return true;
    },
  };
  return lease;
}
