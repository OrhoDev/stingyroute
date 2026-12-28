import { resetAffinity } from "./affinity.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { stingyHome, ensureHome, atomicWriteJson } from "./config.js";
import { redactLogText } from "./redact.js";
import { chargeCurrentLane, noteLaneLoop, resetAgentGuard } from "./agent-guard.js";
import { resetFleet } from "./fleet.js";
import { resetComputerUse } from "./computer-use.js";
import { resetLedger } from "./ledger.js";
import { emptyOutput, outputStats, recordOutputTurn, resetOutputRows } from "./output-waste.js";
import { mcpStats, requestContext, resetMcpBloat } from "./mcp-bloat.js";
import { cuStats, noteCuUsage, resetCuTelemetry } from "./cu-telemetry.js";
import { recordToolTurn, resetToolCost, toolCostStats } from "./tool-cost.js";
import { fallbackPrice } from "./pricing.js";
import { CACHE_KEY_RPM_LIMIT, resetCacheBoosterPins } from "./cache-boosters.js";
import { estimateTokensFromBody } from "./tokens.js";

const EMPTY = () => ({
  version: 1,
  totals: {
    requests: 0,
    freeHits: 0,
    cacheHits: 0,
    rawTokens: 0,
    forwardedTokens: 0,
    tokensStripped: 0,
    totalPromptTokens: 0,
    totalCachedTokens: 0,
    allPromptTokens: 0,
    allCachedTokens: 0,
    totalPaidPromptTokens: 0,
    totalPaidCachedTokens: 0,
    cachedRequestCount: 0,
    paidSpendUsd: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
    shadowBillUsd: 0,
    domCuts: 0,
    base64Cuts: 0,
    secretsRedacted: 0,
    loopsBlocked: 0,
    compactionEvents: 0,
    compactionLivelocks: 0,
    compactionShortCircuits: 0,
    logNoiseStrippedTokens: 0,
    tailDedupTextTokens: 0,
    tailDedupImagesCount: 0,
    cacheReadSavingsUsd: 0,
    cacheWritePremiumUsd: 0,
    netCacheRoiUsd: 0,
    cacheWriteTokens: 0,
    imageCacheHits: 0,
    imageCacheMisses: 0,
    imageTokensSavedEst: 0,
    memorySupersededCount: 0,
    memoryErrorsCollapsedCount: 0,
    memorySweepTokensSaved: 0,
    hookCallsCount: 0,
    hookTokensSaved: 0,
    schemaTokensSaved: 0,
    toolsPrunedCount: 0,
    toolsPrunedTokens: 0,
    domDeepCleanedTokens: 0,
    botChallengesCollapsed: 0,
    jsonTablePackedTokens: 0,
    systemDedupTokens: 0,
    narrationTrimmedTokens: 0,
    claudeSubRequests: 0,
    claudeSubInputTokens: 0,
    claudeSubCacheReadTokens: 0,
    claudeSubCacheWriteTokens: 0,
    claudeSubOutputTokens: 0,
    claudeSubTokensStripped: 0,
    codexSubRequests: 0,
    codexSubInputTokens: 0,
    codexSubCacheReadTokens: 0,
    codexSubCacheWriteTokens: 0,
    codexSubOutputTokens: 0,
    codexSubTokensStripped: 0,
    subOffloadedCount: 0,
    subOffloadedTokens: 0,
    strippedSavedUsd: 0,
    strippedPricedTokens: 0,
    offloadedTokens: 0,
    offloadedSavedUsd: 0,
    subCacheSavedUsd: 0,
    subCachePricedTokens: 0,
    boosterPromoteGpt62Instructions: 0,
    boosterStabilizeToolOrder: 0,
    boosterAnthropicAutoCache: 0,
    boosterOpenrouterSessionPin: 0,
    boosterInjectPromptCacheKey: 0,
  },
  cacheKeyWarnings: [],
  prefixAnatomy: null,
  output: emptyOutput(),
  days: {},
  models: {},
  quotas: {},
  calibration: {},
  recent: [],
  costLedger: {},
});

const LEDGER_MAX = 500;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;

function pruneCostLedger(state, now = Date.now()) {
  if (!state.costLedger || typeof state.costLedger !== "object") state.costLedger = {};
  for (const [id, entry] of Object.entries(state.costLedger)) {
    if (!entry || now - Number(entry.atMs || 0) > LEDGER_TTL_MS) delete state.costLedger[id];
  }
  const ids = Object.keys(state.costLedger);
  if (ids.length <= LEDGER_MAX) return;
  ids.sort((a, b) => Number(state.costLedger[a].atMs || 0) - Number(state.costLedger[b].atMs || 0));
  for (const id of ids.slice(0, ids.length - LEDGER_MAX)) delete state.costLedger[id];
}

let memory = null;
let dirty = false;
let timer = null;
let flushHooked = false;
let statePathOverride = null;
const SAVE_DELAY_MIN_MS = 250;
const SAVE_DELAY_MAX_MS = 4000;
const DAY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
let saveDelayMs = SAVE_DELAY_MIN_MS;

const PREFIX_TTL_MS = 10 * 60 * 1000;
const PREFIX_MAX = 500;
const prefixCache = new Map();

export function resetPrefixCache() {
  prefixCache.clear();
}

function prunePrefixCache(now = Date.now()) {
  for (const [key, entry] of prefixCache) {
    if (now - (entry.lastSeenMs || 0) > PREFIX_TTL_MS) prefixCache.delete(key);
  }
  while (prefixCache.size > PREFIX_MAX) {
    const oldest = prefixCache.keys().next().value;
    prefixCache.delete(oldest);
  }
}

export function touchStaticPrefix(hash, now = Date.now()) {
  prunePrefixCache(now);
  let entry = prefixCache.get(hash);
  if (!entry || now - (entry.lastSeenMs || 0) > PREFIX_TTL_MS) {
    entry = { count: 0, enabled: false, lastSeenMs: now };
  } else {
    prefixCache.delete(hash);
  }
  entry.count += 1;
  entry.lastSeenMs = now;
  prefixCache.set(hash, entry);
  prunePrefixCache(now);
  return entry;
}

export function markStaticPrefixEnabled(hash) {
  const entry = prefixCache.get(hash);
  if (entry) entry.enabled = true;
  return entry || null;
}

export function stateFilePath() {
  return statePathOverride || path.join(stingyHome(), "state.json");
}

export function stateLockPath() {
  return path.join(path.dirname(stateFilePath()), "state.lock");
}

function lockHolderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err.code === "EPERM";
  }
}

function processStartToken(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  try {
    if (process.platform === "win32") {
      return execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`],
        { encoding: "utf8", timeout: 4000, windowsHide: true },
      ).trim();
    }
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return start || "";
    }
    // macOS and other Unix systems have no /proc; the ps start time identifies the process.
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 4000,
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
  } catch {
    return "";
  }
}

// Null when there is no file.
function readLock(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  const [pidLine, tokenLine] = text.split(/\r?\n/);
  return { pid: Number(pidLine) || 0, token: tokenLine || "" };
}

function lockPayload() {
  const token = processStartToken(process.pid);
  return token ? `${process.pid}\n${token}` : String(process.pid);
}

// How long an unreadable lock may still be in the middle of being written, and how long to wait out a rival.
const LOCK_WRITE_GRACE_MS = 2000;
const LOCK_WAIT_MS = 15000;

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockHolderRunning(held) {
  if (!lockHolderAlive(held.pid)) return false;
  const liveToken = held.token ? processStartToken(held.pid) : "";
  // A live PID with a different start token is a reused PID, not the original writer.
  return !held.token || !liveToken || liveToken === held.token;
}

// Creates the file with its contents in one step, so a rival never reads a half-written lock.
// Returns false if the file already exists.
function createLockFile(file, payload) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, payload);
  try {
    fs.linkSync(temp, file);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
  } finally {
    fs.rmSync(temp, { force: true });
  }
  // Some filesystems have no hard links. The grace period covers the moment the file is still empty.
  try {
    fs.writeFileSync(file, payload, { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

// Removing a stale lock takes a guard, or a slow rival could remove the fresh lock that replaced it.
// A guard left by a crash is not removed to get past it (that has the same race); the next number is used.
function replaceStaleLock(file, payload) {
  const guards = [];
  for (let n = 0; ; n += 1) {
    const guard = `${file}.takeover${n}`;
    guards.push(guard);
    if (createLockFile(guard, payload)) break;
    const owner = readLock(guard);
    // A rival is replacing the lock, or just did. The caller looks again.
    if (!owner || !owner.pid || lockHolderRunning(owner)) return false;
  }
  try {
    const held = readLock(file);
    if (held && lockHolderRunning(held)) return false;
    fs.rmSync(file, { force: true });
    return createLockFile(file, payload);
  } finally {
    // Once a live lock is in place, ours or a rival's, leftover guards are safe to clear.
    const current = readLock(file);
    const settled = current && lockHolderRunning(current);
    for (const guard of settled ? guards : guards.slice(-1)) fs.rmSync(guard, { force: true });
  }
}

// Only one process may write a home folder's state.json. The lock names its holder,
// so a lock left behind by a crashed process can be replaced.
export function acquireStateLock() {
  const file = stateLockPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = lockPayload();
  // The monotonic clock: a wall clock that jumps forward would cut the grace period short.
  const started = performance.now();
  while (performance.now() - started < LOCK_WAIT_MS) {
    if (createLockFile(file, payload)) return;
    const held = readLock(file);
    if (!held) continue;
    if (held.pid === process.pid) return;
    if (lockHolderRunning(held)) {
      throw new Error(`Another StingyRoute process (pid ${held.pid}) is already writing ${stateFilePath()}. Stop it first.`);
    }
    const beingWritten = !held.pid && performance.now() - started < LOCK_WRITE_GRACE_MS;
    if (!beingWritten && replaceStaleLock(file, payload)) return;
    pause(20);
  }
  throw new Error(`Could not take the state lock at ${file}. If no StingyRoute process is running, delete ${file}* and retry.`);
}

export function releaseStateLock() {
  const file = stateLockPath();
  try {
    if (readLock(file).pid === process.pid) fs.unlinkSync(file);
  } catch {
    // No lock, or it is already gone.
  }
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
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return EMPTY();
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  let parsed;
  try {
    // Windows editors often save a UTF-8 BOM, which JSON.parse rejects.
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    parsed = undefined;
  }
  // Never fall back to an empty ledger here: the next save would overwrite the real spend.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} is damaged. Fix the JSON or move the file aside, then start again.`);
  }
  const base = EMPTY();
  return migrateState({
    ...base,
    ...parsed,
    totals: { ...base.totals, ...(parsed.totals && typeof parsed.totals === "object" ? parsed.totals : {}) },
    output: { ...base.output, ...(parsed.output && typeof parsed.output === "object" ? parsed.output : {}) },
    models: parsed.models && typeof parsed.models === "object" ? parsed.models : {},
    days: parsed.days && typeof parsed.days === "object" ? fillDayBuckets(parsed.days) : {},
    quotas: parsed.quotas && typeof parsed.quotas === "object" ? parsed.quotas : {},
    calibration: parsed.calibration && typeof parsed.calibration === "object" ? parsed.calibration : {},
    recent: Array.isArray(parsed.recent) ? parsed.recent : [],
    prefixAnatomy: parsed.prefixAnatomy && typeof parsed.prefixAnatomy === "object" ? parsed.prefixAnatomy : null,
    cacheKeyWarnings: Array.isArray(parsed.cacheKeyWarnings) ? parsed.cacheKeyWarnings : [],
    costLedger: parsed.costLedger && typeof parsed.costLedger === "object" ? parsed.costLedger : {},
  }, parsed.totals || {});
}

export function cacheHitRate(cached, prompt) {
  const den = Number(prompt || 0);
  if (!den) return null;
  return Number(cached || 0) / den;
}

export function cacheMetrics(totals = {}) {
  const allPromptTokens = Number(totals.allPromptTokens ?? totals.totalPromptTokens ?? 0);
  const allCachedTokens = Number(totals.allCachedTokens ?? totals.totalCachedTokens ?? 0);
  const totalPaidPromptTokens = Number(totals.totalPaidPromptTokens || 0);
  const totalPaidCachedTokens = Number(totals.totalPaidCachedTokens || 0);
  const cachedRequestCount = Number(totals.cachedRequestCount || totals.cacheHits || 0);
  return {
    cacheHitRate: cacheHitRate(totalPaidCachedTokens, totalPaidPromptTokens),
    allCacheHitRate: cacheHitRate(allCachedTokens, allPromptTokens),
    totalCachedTokens: allCachedTokens,
    totalPromptTokens: allPromptTokens,
    allCachedTokens,
    allPromptTokens,
    totalPaidCachedTokens,
    totalPaidPromptTokens,
    cachedRequestCount,
  };
}

function migrateState(state, rawTotals = state.totals || {}) {
  const totals = { ...EMPTY().totals, ...(state.totals || {}) };
  const needsBackfill = rawTotals.totalPaidPromptTokens == null && rawTotals.totalPromptTokens == null;
  if (needsBackfill) {
    let allPromptTokens = 0;
    let allCachedTokens = 0;
    let totalPaidPromptTokens = 0;
    let totalPaidCachedTokens = 0;
    for (const row of state.recent || []) {
      if (row.status && row.status !== "ok") continue;
      const prompt = Number(row.prompt || 0);
      const cached = Number(row.cached || 0);
      allPromptTokens += prompt;
      allCachedTokens += cached;
      if (!row.isFree) {
        totalPaidPromptTokens += prompt;
        totalPaidCachedTokens += cached;
      }
    }
    totals.totalPromptTokens = allPromptTokens;
    totals.totalCachedTokens = allCachedTokens;
    totals.allPromptTokens = allPromptTokens;
    totals.allCachedTokens = allCachedTokens;
    totals.totalPaidPromptTokens = totalPaidPromptTokens;
    totals.totalPaidCachedTokens = totalPaidCachedTokens;
  } else {
    totals.totalPromptTokens = Number(totals.totalPromptTokens ?? totals.allPromptTokens ?? 0);
    totals.totalCachedTokens = Number(totals.totalCachedTokens ?? totals.allCachedTokens ?? 0);
    totals.allPromptTokens = Number(totals.allPromptTokens ?? totals.totalPromptTokens ?? 0);
    totals.allCachedTokens = Number(totals.allCachedTokens ?? totals.totalCachedTokens ?? 0);
    totals.totalPaidPromptTokens = Number(totals.totalPaidPromptTokens || 0);
    totals.totalPaidCachedTokens = Number(totals.totalPaidCachedTokens || 0);
  }
  totals.cachedRequestCount = Number(rawTotals.cachedRequestCount ?? rawTotals.cacheHits ?? totals.cacheHits ?? 0);
  state.totals = totals;
  return state;
}

export function loadState({ reload = false, persist = true } = {}) {
  if (!memory || reload) memory = readDisk();
  if (persist) hookFlush();
  return memory;
}

function writeAtomic(file, data) {
  atomicWriteJson(file, data);
}

function pruneOldDays(state, now = Date.now()) {
  if (!state?.days || typeof state.days !== "object" || Array.isArray(state.days)) return;
  const cutoff = new Date(now - DAY_RETENTION_MS).toISOString().slice(0, 10);
  for (const key of Object.keys(state.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < cutoff) delete state.days[key];
  }
}

function armSaveTimer(delay) {
  timer = setTimeout(() => {
    timer = null;
    if (!dirty) return;
    try {
      flushStateSync();
      saveDelayMs = SAVE_DELAY_MIN_MS;
    } catch {
      dirty = true;
      saveDelayMs = Math.min(SAVE_DELAY_MAX_MS, Math.max(SAVE_DELAY_MIN_MS, saveDelayMs * 2));
      armSaveTimer(saveDelayMs);
    }
  }, delay);
  if (typeof timer.unref === "function") timer.unref();
}

export function flushStateSync() {
  if (!memory) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  pruneOldDays(memory);
  writeAtomic(stateFilePath(), memory);
  dirty = false;
  saveDelayMs = SAVE_DELAY_MIN_MS;
}

export function scheduleSave() {
  dirty = true;
  if (timer) return;
  armSaveTimer(saveDelayMs);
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

function emptyDay() {
  return { paidSpendUsd: 0, shadowBillUsd: 0, byAgent: {}, byProfile: {}, byProfileAgent: {} };
}

// Who spent it on each profile, so an agent with its own budget can be left out of the shared one.
function addProfileAgent(day, profile, agent, usd) {
  const rows = day.byProfileAgent[profile] || {};
  day.byProfileAgent[profile] = rows;
  rows[agent] = (rows[agent] || 0) + usd;
}

function ensureDayShape(day) {
  if (!day || typeof day !== "object" || Array.isArray(day)) return emptyDay();
  if (!day.byAgent || typeof day.byAgent !== "object" || Array.isArray(day.byAgent)) day.byAgent = {};
  if (!day.byProfile || typeof day.byProfile !== "object" || Array.isArray(day.byProfile)) day.byProfile = {};
  if (!day.byProfileAgent || typeof day.byProfileAgent !== "object" || Array.isArray(day.byProfileAgent)) day.byProfileAgent = {};
  return day;
}

function fillDayBuckets(days) {
  for (const key of Object.keys(days)) days[key] = ensureDayShape(days[key]);
  return days;
}

function dayBucket(state, now = new Date()) {
  const key = todayKey(now);
  if (!state.days[key]) state.days[key] = emptyDay();
  else state.days[key] = ensureDayShape(state.days[key]);
  // The totals as the day began, so today's figures are the difference. Only the newest day needs them.
  if (!state.days[key].base) {
    for (const [other, day] of Object.entries(state.days)) if (other < key) delete day.base;
    state.days[key].base = { ...state.totals };
  }
  return state.days[key];
}

// Today's spend records.
export const spendDay = (state, now) => dayBucket(state, now);

// Call before adding to the totals, or the first event of a day lands in that day's starting figures.
export function startDay(state, now = new Date()) {
  dayBucket(state, now);
}

function totalsSince(totals, base) {
  const out = {};
  for (const [name, value] of Object.entries(totals)) {
    if (typeof value === "number") out[name] = value - (Number(base[name]) || 0);
  }
  return out;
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
  bucket.rpm = (bucket.rpm || []).filter((t) => t > cutoff).slice(-10000);
  bucket.tpm = (bucket.tpm || []).filter((e) => e.t > cutoff).slice(-10000);
  return bucket;
}

export function calibrationFactor(state, providerId) {
  const value = state.calibration[providerId];
  return Number.isFinite(value) ? value : 1;
}

export function updateCalibration(state, providerId, estimated, actual) {
  if (!estimated || !actual) return;
  const prev = calibrationFactor(state, providerId);
  // `estimated` already includes the current factor, so undo it to observe the true ratio.
  const observed = (actual / estimated) * prev;
  const next = prev * 0.8 + observed * 0.2;
  state.calibration[providerId] = Math.min(1.8, Math.max(0.6, next));
}

export function estimateInputTokens(payload, factor = 1) {
  return Math.max(1, Math.ceil(estimateTokensFromBody(payload) * factor));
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

// Paid requests still in flight, per agent and per profile, with the most each can cost.
// Kept in memory only: after a restart nothing is in flight, so this never reaches state.json.
const reservations = { byAgent: new Map(), byProfile: new Map() };
const reservedAmounts = new Set();
const releaseWaiters = new Set();

function addReserved(map, key, amount) {
  const next = (map.get(key) || 0) + amount;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

export function reservedBudgetKeyCount() {
  return reservations.byAgent.size + reservations.byProfile.size;
}

export function paidRequestInFlight(agent, profile) {
  return (reservations.byAgent.get(agent) || 0) > 0 || (reservations.byProfile.get(profile) || 0) > 0;
}

// Paid requests in flight, each with its agent, profile and highest cost. Infinity when it has no estimate.
export const budgetHolds = () => reservedAmounts;

// Resolves when any paid request finishes, the time is up, or the client leaves.
export function budgetReleased(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      releaseWaiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    releaseWaiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

// Without `usd` the request holds the rest of the budget.
export function reserveBudget(agent, profile, usd = Infinity) {
  const hold = { agent, profile, usd };
  reservedAmounts.add(hold);
  addReserved(reservations.byAgent, agent, 1);
  addReserved(reservations.byProfile, profile, 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    addReserved(reservations.byAgent, agent, -1);
    addReserved(reservations.byProfile, profile, -1);
    reservedAmounts.delete(hold);
    for (const wake of [...releaseWaiters]) wake();
  };
}

function pushRecent(state, row) {
  if (!Array.isArray(state.recent)) state.recent = [];
  state.recent.unshift(row);
  state.recent = state.recent.slice(0, 50);
}

function safeSpendUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function addSavings(totals, savings) {
  for (const name of ["strippedSavedUsd", "strippedPricedTokens", "offloadedTokens", "offloadedSavedUsd", "subCacheSavedUsd", "subCachePricedTokens"]) {
    totals[name] = (totals[name] || 0) + (savings?.[name] || 0);
  }
}

function addSpend(state, entry, now) {
  startDay(state, now);
  const totals = state.totals;
  const cost = safeSpendUsd(entry.costUsd);
  chargeCurrentLane(cost);
  totals.paidSpendUsd += cost;
  if (entry.costSource === "reported" || entry.costSource === "reconciled") {
    totals.reportedCostUsd = (totals.reportedCostUsd || 0) + cost;
  } else if (!entry.isFree) {
    totals.estimatedCostUsd = (totals.estimatedCostUsd || 0) + cost;
  }
  const day = dayBucket(state, now);
  day.paidSpendUsd += cost;
  day.byAgent[entry.agent] = (day.byAgent[entry.agent] || 0) + cost;
  day.byProfile[entry.profile] = (day.byProfile[entry.profile] || 0) + cost;
  addProfileAgent(day, entry.profile, entry.agent, cost);
}

function rememberEstimate(state, entry, now) {
  if (!entry.generationId || entry.isFree || entry.costSource === "reported") return;
  pruneCostLedger(state, now.getTime());
  state.costLedger[entry.generationId] = {
    dayKey: todayKey(now),
    agent: entry.agent || "default",
    profile: entry.profile || "auto",
    providerId: entry.provider || "",
    estimatedUsd: entry.costUsd || 0,
    reconciled: false,
    atMs: now.getTime(),
  };
}

const MODEL_ROW_MAX = 100;

// Usage per provider and model, for all time and per day. Subscription clients name their own models,
// so the number of rows is capped and the least recently used one is dropped.
function addModelUsage(state, entry, usage, now) {
  const provider = String(entry.provider || "");
  const model = redactLogText(String(entry.model || "")).slice(0, 200);
  if (!provider && !model) return;
  const day = dayBucket(state, now);
  state.models = state.models || {};
  day.models = day.models || {};
  for (const rows of [state.models, day.models]) {
    const key = `${provider}|${model}`;
    const row = rows[key] || { provider, model, requests: 0, freeRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };
    rows[key] = row;
    for (const [name, value] of Object.entries(usage)) row[name] += value || 0;
    row.lastAt = now.toISOString();
    const keys = Object.keys(rows);
    if (keys.length > MODEL_ROW_MAX) {
      delete rows[keys.reduce((a, b) => (rows[a].lastAt <= rows[b].lastAt ? a : b))];
    }
  }
}

const modelRows = (rows) => Object.values(rows || {}).sort((a, b) => b.requests - a.requests);

export function recordOutput(state, identity, turn, config) {
  startDay(state);
  state.output = state.output || emptyOutput();
  noteCuUsage(requestContext(), turn, { providers: config?.providers, fallback: fallbackPrice(config?.runtime) });
  const attributed = recordToolTurn(identity, turn, { providers: config?.providers, fallback: fallbackPrice(config?.runtime) });
  // A read_blob result is output StingyRoute cut and the agent asked for again, so savings are shown net of it.
  const retrievalUsd = (attributed?.calls || []).reduce((sum, call) => sum + (/(^|__|\.)read_blob$/.test(call.name) ? call.directUsd : 0), 0);
  if (retrievalUsd) state.totals.retrievalUsd = (state.totals.retrievalUsd || 0) + retrievalUsd;
  if (recordOutputTurn(state.output, identity, turn, { providers: config?.providers, fallback: fallbackPrice(config?.runtime) })) scheduleSave();
}

// Spend from an attempt that produced no answer. It counts against budgets but is
// not a completed request, so request, free-hit and token totals stay untouched.
export function recordFailedAttempt(state, entry, now = new Date()) {
  addSpend(state, entry, now);
  if (entry.offloaded && entry.costUsd) {
    state.totals.offloadedSavedUsd = (state.totals.offloadedSavedUsd || 0) - safeSpendUsd(entry.costUsd);
  }
  if (entry.costUsd) addModelUsage(state, entry, { costUsd: safeSpendUsd(entry.costUsd) }, now);
  pushRecent(state, {
    at: now.toISOString(),
    status: "failed",
    agent: entry.agent || "default",
    profile: entry.profile || "auto",
    provider: entry.provider || "",
    model: entry.model || "",
    prompt: entry.promptTokens || 0,
    cached: 0,
    completion: entry.completionTokens || 0,
    rawTokens: 0,
    forwardedTokens: 0,
    costUsd: entry.costUsd || 0,
    costSource: entry.costSource || "estimated",
    generationId: entry.generationId || "",
    shadowUsd: 0,
    isFree: Boolean(entry.isFree),
    skipReasons: [],
    failovers: [],
    route: [entry.provider].filter(Boolean),
    routingMode: entry.routingMode || "",
    routeType: entry.routeType || "",
  });
  rememberEstimate(state, entry, now);
  scheduleSave();
}

// A cache warming ping is billed but is not a request anyone made, so it only counts against budgets.
export function recordKeepWarmSpend(state, entry, now = new Date()) {
  addSpend(state, entry, now);
  if (!entry.isFree) state.totals.keepWarmSpendUsd = (state.totals.keepWarmSpendUsd || 0) + safeSpendUsd(entry.costUsd);
  scheduleSave();
}

export function recordCompletion(state, entry, now = new Date()) {
  startDay(state, now);
  const totals = state.totals;
  totals.requests += 1;
  if (entry.isFree) totals.freeHits += 1;
  if (entry.cachedTokens > 0) {
    totals.cacheHits += 1;
    totals.cachedRequestCount = (totals.cachedRequestCount || 0) + 1;
  }
  totals.rawTokens += entry.rawTokens || 0;
  totals.forwardedTokens += entry.forwardedTokens || 0;
  totals.totalPromptTokens = (totals.totalPromptTokens || 0) + (entry.promptTokens || 0);
  totals.totalCachedTokens = (totals.totalCachedTokens || 0) + (entry.cachedTokens || 0);
  totals.allPromptTokens = totals.totalPromptTokens;
  totals.allCachedTokens = totals.totalCachedTokens;
  if (!entry.isFree) {
    totals.totalPaidPromptTokens = (totals.totalPaidPromptTokens || 0) + (entry.promptTokens || 0);
    totals.totalPaidCachedTokens = (totals.totalPaidCachedTokens || 0) + (entry.cachedTokens || 0);
  }
  totals.tokensStripped += Math.max(0, (entry.rawTokens || 0) - (entry.forwardedTokens || 0));
  totals.domCuts = (totals.domCuts || 0) + (entry.domCuts || 0);
  totals.base64Cuts = (totals.base64Cuts || 0) + (entry.base64Cuts || 0);
  totals.secretsRedacted = (totals.secretsRedacted || 0) + (entry.secretsRedacted || 0);
  totals.logNoiseStrippedTokens = (totals.logNoiseStrippedTokens || 0) + (entry.logNoiseStrippedTokens || 0);
  totals.tailDedupTextTokens = (totals.tailDedupTextTokens || 0) + (entry.tailDedupTextTokens || 0);
  totals.tailDedupImagesCount = (totals.tailDedupImagesCount || 0) + (entry.tailDedupImagesCount || 0);
  totals.cacheReadSavingsUsd = (totals.cacheReadSavingsUsd || 0) + (entry.cacheReadSavingsUsd || 0);
  totals.cacheWritePremiumUsd = (totals.cacheWritePremiumUsd || 0) + (entry.cacheWritePremiumUsd || 0);
  totals.netCacheRoiUsd = (totals.netCacheRoiUsd || 0) + (entry.netCacheRoiUsd || 0);
  totals.cacheWriteTokens = (totals.cacheWriteTokens || 0) + (entry.cacheWriteTokens || 0);
  totals.imageCacheHits = (totals.imageCacheHits || 0) + (entry.imageCacheHits || 0);
  totals.imageCacheMisses = (totals.imageCacheMisses || 0) + (entry.imageCacheMisses || 0);
  totals.imageTokensSavedEst = (totals.imageTokensSavedEst || 0) + (entry.imageTokensSavedEst || 0);
  totals.memorySupersededCount = (totals.memorySupersededCount || 0) + (entry.memorySupersededCount || 0);
  totals.memoryErrorsCollapsedCount = (totals.memoryErrorsCollapsedCount || 0) + (entry.memoryErrorsCollapsedCount || 0);
  totals.memorySweepTokensSaved = (totals.memorySweepTokensSaved || 0) + (entry.memorySweepTokensSaved || 0);
  totals.schemaTokensSaved = (totals.schemaTokensSaved || 0) + (entry.schemaTokensSaved || 0);
  totals.toolsPrunedCount = (totals.toolsPrunedCount || 0) + (entry.toolsPrunedCount || 0);
  totals.toolsPrunedTokens = (totals.toolsPrunedTokens || 0) + (entry.toolsPrunedTokens || 0);
  totals.domDeepCleanedTokens = (totals.domDeepCleanedTokens || 0) + (entry.domDeepCleanedTokens || 0);
  totals.botChallengesCollapsed = (totals.botChallengesCollapsed || 0) + (entry.botChallengesCollapsed || 0);
  totals.jsonTablePackedTokens = (totals.jsonTablePackedTokens || 0) + (entry.jsonTablePackedTokens || 0);
  totals.systemDedupTokens = (totals.systemDedupTokens || 0) + (entry.systemDedupTokens || 0);
  totals.narrationTrimmedTokens = (totals.narrationTrimmedTokens || 0) + (entry.narrationTrimmedTokens || 0);
  if (entry.prefixAnatomy) state.prefixAnatomy = entry.prefixAnatomy;
  addSpend(state, entry, now);
  addModelUsage(state, entry, {
    requests: 1,
    freeRequests: entry.isFree ? 1 : 0,
    inputTokens: entry.promptTokens,
    cachedTokens: entry.cachedTokens,
    outputTokens: entry.completionTokens,
    costUsd: safeSpendUsd(entry.costUsd),
  }, now);
  addSavings(totals, entry.savings);
  totals.shadowBillUsd += entry.shadowUsd || 0;
  if (entry.shadowBasis === "model") totals.shadowModelUsd = (totals.shadowModelUsd || 0) + (entry.shadowUsd || 0);
  if (entry.shadowBasis === "override") totals.shadowOverrideUsd = (totals.shadowOverrideUsd || 0) + (entry.shadowUsd || 0);
  dayBucket(state, now).shadowBillUsd += entry.shadowUsd || 0;
  const recentAt = now.toISOString();
  pushRecent(state, {
    at: recentAt,
    status: "ok",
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
    costSource: entry.costSource || (entry.isFree ? "estimated" : "estimated"),
    generationId: entry.generationId || "",
    shadowUsd: entry.shadowUsd || 0,
    isFree: Boolean(entry.isFree),
    skipReasons: Array.isArray(entry.skipReasons) ? entry.skipReasons : [],
    failovers: Array.isArray(entry.failovers) ? entry.failovers : [],
    route: Array.isArray(entry.route) ? entry.route : [entry.provider].filter(Boolean),
    outputStyle: entry.outputStyle && entry.outputStyle !== "off" ? entry.outputStyle : "off",
    routingMode: entry.routingMode || "",
    routeType: entry.routeType || "",
    logNoiseStrippedTokens: entry.logNoiseStrippedTokens || 0,
    tailDedupTextTokens: entry.tailDedupTextTokens || 0,
    tailDedupImagesCount: entry.tailDedupImagesCount || 0,
    cacheSkipReason: entry.cacheSkipReason || "",
    cacheWriteTokens: entry.cacheWriteTokens || 0,
    cacheReadSavingsUsd: entry.cacheReadSavingsUsd || 0,
    cacheWritePremiumUsd: entry.cacheWritePremiumUsd || 0,
    netCacheRoiUsd: entry.netCacheRoiUsd || 0,
    nearCliff: Boolean(entry.nearCliff),
    imageCacheHits: entry.imageCacheHits || 0,
    imageCacheMisses: entry.imageCacheMisses || 0,
    imageTokensSavedEst: entry.imageTokensSavedEst || 0,
    memorySupersededCount: entry.memorySupersededCount || 0,
    memoryErrorsCollapsedCount: entry.memoryErrorsCollapsedCount || 0,
    memorySweepTokensSaved: entry.memorySweepTokensSaved || 0,
  });
  rememberEstimate(state, entry, now);
  scheduleSave();
  return recentAt;
}

export function reconcileRecentCost(state, { generationId, actualCost, now = new Date() }) {
  if (!generationId || typeof actualCost !== "number" || !Number.isFinite(actualCost) || actualCost < 0) return false;
  pruneCostLedger(state, now.getTime());
  const ledger = state.costLedger?.[generationId];
  const row = (state.recent || []).find((item) => item.generationId === generationId && item.costSource !== "reconciled");
  if (ledger?.reconciled) return false;
  if (!ledger && !row) return false;
  const previous = Number(ledger?.estimatedUsd ?? row?.costUsd ?? 0);
  const delta = actualCost - previous;
  if (row) {
    row.costUsd = actualCost;
    row.costSource = "reconciled";
  }
  state.totals.paidSpendUsd = (state.totals.paidSpendUsd || 0) + delta;
  state.totals.estimatedCostUsd = Math.max(0, (state.totals.estimatedCostUsd || 0) - previous);
  state.totals.reportedCostUsd = (state.totals.reportedCostUsd || 0) + actualCost;
  const dayKey = ledger?.dayKey || (row?.at ? String(row.at).slice(0, 10) : todayKey(now));
  if (!state.days[dayKey]) state.days[dayKey] = emptyDay();
  const day = ensureDayShape(state.days[dayKey]);
  state.days[dayKey] = day;
  day.paidSpendUsd = (day.paidSpendUsd || 0) + delta;
  const agent = ledger?.agent || row?.agent;
  const profile = ledger?.profile || row?.profile;
  if (agent) day.byAgent[agent] = (day.byAgent[agent] || 0) + delta;
  if (profile) day.byProfile[profile] = (day.byProfile[profile] || 0) + delta;
  if (profile && agent) addProfileAgent(day, profile, agent, delta);
  if (ledger) {
    ledger.reconciled = true;
    ledger.estimatedUsd = actualCost;
  }
  scheduleSave();
  return true;
}

// Subscription turns cost no API money and stay out of the request, spend and cache-rate totals.
export function recordSubscriptionTurn(state, entry, now = new Date()) {
  startDay(state, now);
  const totals = state.totals;
  const prefix = entry.mode === "codex-sub" ? "codexSub" : "claudeSub";
  const add = (name, value) => {
    totals[prefix + name] = (totals[prefix + name] || 0) + (value || 0);
  };
  add("Requests", 1);
  add("InputTokens", entry.inputTokens);
  add("CacheReadTokens", entry.cacheReadTokens);
  add("CacheWriteTokens", entry.cacheWriteTokens);
  add("OutputTokens", entry.outputTokens);
  add("TokensStripped", entry.tokensStripped);
  addSavings(totals, entry.savings);
  const prompt = (entry.inputTokens || 0) + (entry.cacheReadTokens || 0) + (entry.cacheWriteTokens || 0);
  addModelUsage(state, { provider: entry.mode, model: entry.model }, {
    requests: 1,
    inputTokens: prompt,
    cachedTokens: entry.cacheReadTokens,
    outputTokens: entry.outputTokens,
  }, now);
  pushRecent(state, {
    at: now.toISOString(),
    status: "subscription",
    mode: entry.mode,
    agent: "default",
    profile: entry.mode,
    provider: entry.mode,
    model: entry.model || "",
    prompt,
    cached: entry.cacheReadTokens || 0,
    completion: entry.outputTokens || 0,
    rawTokens: prompt + (entry.tokensStripped || 0),
    forwardedTokens: prompt,
    cacheWriteTokens: entry.cacheWriteTokens || 0,
    cacheHitRate: cacheHitRate(entry.cacheReadTokens, prompt),
    tokensStripped: entry.tokensStripped || 0,
    costUsd: 0,
    shadowUsd: 0,
    isFree: false,
    skipReasons: [],
    failovers: [],
    route: [entry.mode],
  });
  scheduleSave();
}

export function recordSubscriptionOffload(state, tokens) {
  startDay(state);
  state.totals.subOffloadedCount = (state.totals.subOffloadedCount || 0) + 1;
  state.totals.subOffloadedTokens = (state.totals.subOffloadedTokens || 0) + (tokens || 0);
  scheduleSave();
}

const BOOSTER_NAMES = ["promoteGpt62Instructions", "stabilizeToolOrder", "anthropicAutoCache", "openrouterSessionPin", "injectPromptCacheKey", "anthropicSystemSplit"];
const boosterTotal = (name) => `booster${name[0].toUpperCase()}${name.slice(1)}`;

// Counts requests a cache booster changed, at most once per booster per request.
export function recordCacheBooster(state, name) {
  const field = boosterTotal(name);
  state.totals[field] = (state.totals[field] || 0) + 1;
  scheduleSave();
}

const CACHE_KEY_WARNINGS_MAX = 20;

// Advisory only: keeps one row per key, newest first, with the highest rate seen.
export function recordCacheKeyRpm(state, cacheKey, rpm, now = Date.now()) {
  if (rpm <= CACHE_KEY_RPM_LIMIT) return;
  const key = redactLogText(String(cacheKey)).slice(0, 80);
  const rows = Array.isArray(state.cacheKeyWarnings) ? state.cacheKeyWarnings : [];
  const old = rows.find((row) => row.key === key);
  const row = { key, rpm, peakRpm: Math.max(rpm, old?.peakRpm || 0), limit: CACHE_KEY_RPM_LIMIT, at: new Date(now).toISOString() };
  state.cacheKeyWarnings = [row, ...rows.filter((other) => other !== old)].slice(0, CACHE_KEY_WARNINGS_MAX);
  scheduleSave();
}

export function recordSafeguardRequest(state) {
  state.totals.safeguardRequests = (state.totals.safeguardRequests || 0) + 1;
  scheduleSave();
}

export function recordSafeguardResponse(state) {
  state.totals.safeguardResponses = (state.totals.safeguardResponses || 0) + 1;
  scheduleSave();
}

export function recordFallbackCheck(state) {
  state.totals.fallbackCheckRequests = (state.totals.fallbackCheckRequests || 0) + 1;
  scheduleSave();
}

export function recordLoopBlock(state) {
  noteLaneLoop();
  state.totals.loopsBlocked = (state.totals.loopsBlocked || 0) + 1;
  scheduleSave();
}

// Counts only: a visual loop clears when the user types, so it must not add up to the lane's runaway-loop cooldown.
export function recordVisualLoopBlock(state) {
  state.totals.loopsBlocked = (state.totals.loopsBlocked || 0) + 1;
  scheduleSave();
}

export function recordCompactionGuard(state, { compacted, detected, blocked }) {
  if (!compacted && !detected) return;
  const totals = state.totals;
  if (compacted) totals.compactionEvents = (totals.compactionEvents || 0) + 1;
  if (detected) totals.compactionLivelocks = (totals.compactionLivelocks || 0) + 1;
  if (blocked) noteLaneLoop();
  if (blocked) totals.compactionShortCircuits = (totals.compactionShortCircuits || 0) + 1;
  scheduleSave();
}

export function recordBudgetCap(state, entry, now = new Date()) {
  pushRecent(state, {
    at: now.toISOString(),
    status: "budget_capped",
    agent: entry.agent || "default",
    profile: entry.profile || "auto",
    provider: "",
    model: "",
    prompt: 0,
    cached: 0,
    completion: 0,
    rawTokens: 0,
    forwardedTokens: 0,
    costUsd: 0,
    shadowUsd: 0,
    isFree: false,
    skipReasons: Array.isArray(entry.skipReasons) ? entry.skipReasons : [],
    failovers: [],
    route: [],
    routingMode: entry.routingMode || "",
    routeType: entry.routeType || "",
  });
  scheduleSave();
}

// Cache Bust X-Ray and subagent grouping. Both are diagnostics held in memory only, so state.json does not grow.
const BUST_EVENT_MAX = 50;
const THREAD_MAX = 200;
// Below this a shortfall is noise: providers cache in blocks, and tiny prefixes are not cached at all.
const BUST_MIN_LOST_TOKENS = 1024;
const BUST_MIN_LOST_SHARE = 0.2;
const TTL_5M_MS = 5 * 60 * 1000;
const TTL_1H_MS = 60 * 60 * 1000;
// Codex sets no TTL. OpenAI says an idle prefix usually lasts 5 to 10 minutes, so only a longer gap counts.
const CODEX_TTL_MS = 10 * 60 * 1000;
const cacheThreads = new Map();
let cacheBusts = [];

const PROMPT_GROUP_MAX = 50;
const AGENT_TYPE_MAX = 20;
const promptGroups = new Map();
const agentTypes = new Map();

function shortHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 16);
}

// Clients move cache_control markers from turn to turn without changing what is cached.
function unmarked(block) {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const { cache_control: _marker, ...rest } = block;
  if (Array.isArray(rest.content)) rest.content = rest.content.map(unmarked);
  return rest;
}

function asBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.map(unmarked) : content;
}

// Claude Code puts a billing line in the system prompt that differs per request and is not part of the cache key.
function systemBlocks(system) {
  const blocks = asBlocks(system);
  if (!Array.isArray(blocks)) return blocks ?? null;
  return blocks.filter((block) => !String(block?.text || "").startsWith("x-anthropic-billing-header:"));
}

function hasHourTtl(value) {
  if (Array.isArray(value)) return value.some(hasHourTtl);
  if (!value || typeof value !== "object") return false;
  return value.cache_control?.ttl === "1h" || hasHourTtl(value.content);
}

// Hashes of the three parts of a request that make up its cached prefix.
export function prefixFingerprint(mode, body) {
  const codex = mode === "codex-sub";
  const history = codex ? body.input : body.messages;
  const messages = (Array.isArray(history) ? history : []).map((item) => shortHash(
    item && typeof item === "object" && item.content !== undefined ? { ...item, content: asBlocks(item.content) } : item,
  ));
  const hour = !codex && (body.cache_control?.ttl === "1h" || [body.tools, body.system, history].some(hasHourTtl));
  return {
    model: String(body.model || "").slice(0, 200),
    system: shortHash(codex ? body.instructions ?? null : systemBlocks(body.system)),
    tools: shortHash(Array.isArray(body.tools) ? body.tools.map(unmarked) : null),
    messages,
    ttlMs: codex ? CODEX_TTL_MS : hour ? TTL_1H_MS : TTL_5M_MS,
  };
}

// A thread is known by its first message. When that message itself was rewritten, the later ones still identify it.
function findThread(scope, messages) {
  const exact = `${scope}|${messages[0]}`;
  if (cacheThreads.has(exact)) return [exact, cacheThreads.get(exact)];
  for (const [key, thread] of cacheThreads) {
    if (thread.scope !== scope) continue;
    const overlap = Math.min(messages.length, thread.messages.length);
    let same = 0;
    for (let i = 1; i < overlap; i += 1) if (messages[i] === thread.messages[i]) same += 1;
    if (same >= 2 && same * 2 >= overlap - 1) return [key, thread];
  }
  return [exact, null];
}

// Ordered by what would break the cache first: the model, then the prefix front to back, then time.
function bustReason(before, after, gapMs) {
  if (before.model !== after.model) return "model_changed";
  if (before.tools !== after.tools) return "tools_changed";
  if (before.system !== after.system) return "system_changed";
  if (before.messages.some((hash, i) => i < after.messages.length && after.messages[i] !== hash)) return "prefix_mutated";
  if (gapMs > before.ttlMs) return "ttl_expired";
  return "unknown";
}

// Compares one answered turn with the previous turn of the same conversation. `now` is when the request arrived.
// Returns the bust event, or null when the cache held or there is nothing to compare with.
export function recordCacheTurn({ session = "", lane = "main", subagent = false, fingerprint, inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 }, now = Date.now()) {
  if (!fingerprint?.messages.length) return null;
  // A response without usage says nothing about the cache.
  if (!(inputTokens || cacheReadTokens || cacheWriteTokens)) return null;
  const scope = `${session}|${lane}`;
  const [oldKey, before] = findThread(scope, fingerprint.messages);
  const conversation = before?.conversation
    || [session.slice(0, 8), lane.slice(0, 24), fingerprint.messages[0].slice(0, 8)].filter(Boolean).join("/");
  cacheThreads.delete(oldKey);
  cacheThreads.set(`${scope}|${fingerprint.messages[0]}`, { ...fingerprint, scope, conversation, at: now, cached: cacheReadTokens + cacheWriteTokens });
  while (cacheThreads.size > THREAD_MAX) cacheThreads.delete(cacheThreads.keys().next().value);
  if (!before) return null;

  // Everything the last turn read or wrote should be read this time. A write spike that matters shows up here too,
  // because rewriting cached content means it was not read; writing only new content is normal growth.
  const lost = before.cached - cacheReadTokens;
  if (lost < BUST_MIN_LOST_TOKENS || lost < before.cached * BUST_MIN_LOST_SHARE) return null;
  // A shorter prompt cannot waste more than it had to process again.
  const wastedTokens = Math.min(lost, inputTokens + cacheWriteTokens);
  if (wastedTokens < BUST_MIN_LOST_TOKENS) return null;
  const event = {
    at: new Date(now).toISOString(),
    reason: bustReason(before, fingerprint, now - before.at),
    wastedTokens,
    conversation,
    model: fingerprint.model,
    subagent,
  };
  cacheBusts.unshift(event);
  cacheBusts.length = Math.min(cacheBusts.length, BUST_EVENT_MAX);
  return event;
}

function emptyCounts() {
  return { requests: 0, tokens: 0, offloaded: 0 };
}

function addCounts(target, tokens, offloaded) {
  target.requests += 1;
  target.tokens += tokens || 0;
  if (offloaded) target.offloaded += 1;
}

function agentLabel(agentType, requestClass) {
  if (agentType) return agentType.slice(0, 40);
  if (requestClass === "auxiliary" || requestClass === "compaction") return "auxiliary";
  return requestClass === "subagent" ? "subagent" : "main";
}

// Counts one turn by its Claude Code gateway hint headers. Without any of them there is nothing to group by.
export function recordHintTurn({ promptId = "", agentType = "", requestClass = "" }, { tokens = 0, offloaded = false } = {}, now = Date.now()) {
  if (!promptId && !agentType && !requestClass) return;
  let type = agentLabel(agentType, requestClass);
  // Agent types are user-defined names, so their number is capped.
  if (!agentTypes.has(type) && agentTypes.size >= AGENT_TYPE_MAX) type = "other";
  if (!agentTypes.has(type)) agentTypes.set(type, emptyCounts());
  addCounts(agentTypes.get(type), tokens, offloaded);
  if (!promptId) return;
  const id = promptId.slice(0, 80);
  const group = promptGroups.get(id) || { ...emptyCounts(), types: new Map() };
  promptGroups.delete(id);
  promptGroups.set(id, group);
  while (promptGroups.size > PROMPT_GROUP_MAX) promptGroups.delete(promptGroups.keys().next().value);
  group.at = new Date(now).toISOString();
  addCounts(group, tokens, offloaded);
  if (!group.types.has(type)) group.types.set(type, emptyCounts());
  addCounts(group.types.get(type), tokens, offloaded);
}

const typeRows = (types) => [...types].map(([type, counts]) => ({ type, ...counts }));

export function subagentStats() {
  return {
    byType: typeRows(agentTypes),
    // Newest first.
    prompts: [...promptGroups].reverse().map(([promptId, { types, ...group }]) => ({ promptId, ...group, byType: typeRows(types) })),
  };
}

function resetDiagnostics() {
  cacheThreads.clear();
  cacheBusts = [];
  promptGroups.clear();
  agentTypes.clear();
  resetFleet();
  resetLedger();
  resetOutputRows();
  resetMcpBloat();
  resetToolCost();
  resetCuTelemetry();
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
      resetUtcHour: provider.resetUtcHour ?? 0,
      dayStart: bucket.dayStart,
      resetAt: bucket.dayStart + 24 * 60 * 60 * 1000,
    };
  }
  const { base, ...day } = dayBucket(state, new Date(now));
  const totals = { ...EMPTY().totals, ...(state.totals || {}), ...cacheMetrics(state.totals || {}) };
  return {
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    totals,
    today: day,
    todayTotals: totalsSince(state.totals || {}, base),
    modelUsage: { today: modelRows(day.models), all: modelRows(state.models) },
    quotas,
    calibration: state.calibration,
    recent: Array.isArray(state.recent) ? state.recent : [],
    prefixAnatomy: state.prefixAnatomy || null,
    cacheBusts: [...cacheBusts],
    cacheBoosters: Object.fromEntries(BOOSTER_NAMES.map((name) => [name, totals[boosterTotal(name)] || 0])),
    subagents: subagentStats(),
    output: outputStats(state.output),
    mcp: mcpStats(config.providers),
    toolCost: toolCostStats(),
    computerUse: cuStats(),
    cacheKeyWarnings: Array.isArray(state.cacheKeyWarnings) ? state.cacheKeyWarnings : [],
  };
}

export function resetMemoryForTests() {
  memory = null;
  dirty = false;
  saveDelayMs = SAVE_DELAY_MIN_MS;
  reservations.byAgent.clear();
  reservations.byProfile.clear();
  resetPrefixCache();
  resetDiagnostics();
  resetCacheBoosterPins();
  resetAffinity();
  resetAgentGuard();
  resetComputerUse();
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
