import fs from "node:fs";
import path from "node:path";
import { stingyHome, ensureHome } from "./config.js";

const EMPTY = () => ({
  version: 1,
  totals: {
    requests: 0,
    freeHits: 0,
    cacheHits: 0,
    rawTokens: 0,
    forwardedTokens: 0,
    tokensStripped: 0,
    paidSpendUsd: 0,
    shadowBillUsd: 0,
  },
  days: {},
  quotas: {},
  calibration: {},
  recent: [],
});

let memory = null;
let dirty = false;
let timer = null;
let flushHooked = false;
let statePathOverride = null;

export function stateFilePath() {
  return statePathOverride || path.join(stingyHome(), "state.json");
}

export function setStatePath(file) {
  statePathOverride = file;
  memory = null;
}

function todayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function dailyResetStart(resetUtcHour = 0, now = Date.now()) {
  const hour = Number(resetUtcHour) || 0;
  const whole = Math.floor(hour);
  const minutes = Math.round((hour - whole) * 60);
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), whole, minutes, 0, 0);
  return now >= start ? start : start - 24 * 60 * 60 * 1000;
}

function readDisk() {
  const file = stateFilePath();
  try {
    return { ...EMPTY(), ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return EMPTY();
  }
}

export function loadState({ reload = false } = {}) {
  if (!memory || reload) memory = readDisk();
  hookFlush();
  return memory;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function flushStateSync() {
  if (!memory) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  writeAtomic(stateFilePath(), memory);
  dirty = false;
}

export function scheduleSave() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    if (dirty) flushStateSync();
  }, 250);
  if (typeof timer.unref === "function") timer.unref();
}

function hookFlush() {
  if (flushHooked) return;
  flushHooked = true;
  const flush = () => {
    try {
      flushStateSync();
    } catch {
      // Best-effort on shutdown.
    }
  };
  process.on("SIGINT", flush);
  process.on("SIGTERM", flush);
  process.on("exit", flush);
}

function dayBucket(state, now = new Date()) {
  const key = todayKey(now);
  if (!state.days[key]) {
    state.days[key] = { paidSpendUsd: 0, shadowBillUsd: 0, byAgent: {}, byProfile: {} };
  }
  return state.days[key];
}

export function quotaBucket(state, key, resetUtcHour, now = Date.now()) {
  const start = dailyResetStart(resetUtcHour, now);
  const current = state.quotas[key];
  if (!current || current.dayStart !== start) {
    state.quotas[key] = {
      dayStart: start,
      rpm: [],
      tpm: [],
      rpd: 0,
      tpd: 0,
      cooldownUntil: current?.cooldownUntil && current.cooldownUntil > now ? current.cooldownUntil : 0,
    };
  }
  const bucket = state.quotas[key];
  const cutoff = now - 60_000;
  bucket.rpm = (bucket.rpm || []).filter((t) => t > cutoff);
  bucket.tpm = (bucket.tpm || []).filter((e) => e.t > cutoff);
  return bucket;
}

export function calibrationFactor(state, providerId) {
  const value = state.calibration[providerId];
  return Number.isFinite(value) ? value : 1;
}

export function updateCalibration(state, providerId, estimated, actual) {
  if (!estimated || !actual) return;
  const observed = actual / estimated;
  const prev = calibrationFactor(state, providerId);
  const next = prev * 0.8 + observed * 0.2;
  state.calibration[providerId] = Math.min(1.8, Math.max(0.6, next));
}

export function estimateInputTokens(payload, factor = 1) {
  const raw = Math.ceil(JSON.stringify(payload).length / 3);
  return Math.max(1, Math.ceil(raw * factor));
}

export function recordRequestStart(state, quotaKey, resetUtcHour, estimatedTokens, now = Date.now()) {
  const bucket = quotaBucket(state, quotaKey, resetUtcHour, now);
  bucket.rpm.push(now);
  bucket.tpm.push({ t: now, n: estimatedTokens });
  bucket.rpd += 1;
  bucket.tpd += estimatedTokens;
  scheduleSave();
}

export function setCooldown(state, quotaKey, until, resetUtcHour, now = Date.now()) {
  const bucket = quotaBucket(state, quotaKey, resetUtcHour, now);
  bucket.cooldownUntil = Math.max(bucket.cooldownUntil || 0, until);
  scheduleSave();
}

export function clearCooldowns(state) {
  for (const bucket of Object.values(state.quotas || {})) bucket.cooldownUntil = 0;
  scheduleSave();
}

export function paidSpendToday(state, agent, profile, now = new Date()) {
  const day = dayBucket(state, now);
  const agentSpend = day.byAgent[agent] || 0;
  const profileSpend = day.byProfile[profile] || 0;
  return Math.max(agentSpend, profileSpend);
}

export function recordCompletion(state, entry, now = new Date()) {
  const totals = state.totals;
  totals.requests += 1;
  if (entry.isFree) totals.freeHits += 1;
  if (entry.cachedTokens > 0) totals.cacheHits += 1;
  totals.rawTokens += entry.rawTokens || 0;
  totals.forwardedTokens += entry.forwardedTokens || 0;
  totals.tokensStripped += Math.max(0, (entry.rawTokens || 0) - (entry.forwardedTokens || 0));
  totals.paidSpendUsd += entry.costUsd || 0;
  totals.shadowBillUsd += entry.shadowUsd || 0;

  const day = dayBucket(state, now);
  day.paidSpendUsd += entry.costUsd || 0;
  day.shadowBillUsd += entry.shadowUsd || 0;
  day.byAgent[entry.agent] = (day.byAgent[entry.agent] || 0) + (entry.costUsd || 0);
  day.byProfile[entry.profile] = (day.byProfile[entry.profile] || 0) + (entry.costUsd || 0);
  if (!Array.isArray(state.recent)) state.recent = [];
  state.recent.unshift({
    at: now.toISOString(),
    agent: entry.agent || "default",
    profile: entry.profile || "auto",
    provider: entry.provider || "",
    model: entry.model || "",
    prompt: entry.promptTokens || 0,
    cached: entry.cachedTokens || 0,
    completion: entry.completionTokens || 0,
    rawTokens: entry.rawTokens || 0,
    forwardedTokens: entry.forwardedTokens || 0,
    costUsd: entry.costUsd || 0,
    shadowUsd: entry.shadowUsd || 0,
    isFree: Boolean(entry.isFree),
  });
  state.recent = state.recent.slice(0, 40);
  scheduleSave();
}

export function snapshotHealth(state, config, now = Date.now()) {
  const quotas = {};
  for (const provider of config.providers) {
    const key = provider.quotaGroup || provider.id;
    const bucket = quotaBucket(state, key, provider.resetUtcHour ?? 0, now);
    quotas[provider.id] = {
      quotaGroup: key,
      rpm: bucket.rpm.length,
      tpm: bucket.tpm.reduce((sum, e) => sum + e.n, 0),
      rpd: bucket.rpd,
      tpd: bucket.tpd,
      cooldownUntil: bucket.cooldownUntil || 0,
    };
  }
  const day = dayBucket(state, new Date(now));
  return {
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    totals: state.totals,
    today: day,
    quotas,
    calibration: state.calibration,
    recent: Array.isArray(state.recent) ? state.recent : [],
  };
}

export function resetMemoryForTests() {
  memory = null;
  dirty = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
