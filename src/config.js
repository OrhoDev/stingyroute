import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { isOpenRouterUrl } from "./adapters/http.js";
import { DEFAULT_AGENT_BUDGETS, mergeAgentBudgets, normalizeAgentBudgets } from "./agent-budget-config.js";
import { DEFAULT_SUBAGENT_LIMITS, mergeSubagentLimits, normalizeSubagentLimits } from "./subagent-limits.js";
import { DEFAULT_AGENT_GUARD, normalizeAgentGuard } from "./agent-guard.js";
import { DEFAULT_COMPUTER_USE, normalizeComputerUse } from "./computer-use-config.js";
import { DEFAULT_WAKE_IDLE_MINUTES, normalizeRuntimes } from "./wake.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_CACHE_BOOSTERS = Object.freeze({
  promoteGpt62Instructions: true,
  // Subscription passthrough is otherwise byte-faithful, so changing its layout is a separate opt-in.
  promoteGpt62InstructionsPassthrough: false,
  anthropicSystemSplit: true,
  anthropicSystemSplitPassthrough: false,
  stabilizeToolOrder: true,
  anthropicAutoCache: true,
  // A cache write on a one-off call is never read back, so marking one-shot screenshot requests is an opt-in.
  oneShotScreenshotCache: false,
  openrouterSessionPin: true,
  injectPromptCacheKey: true,
  injectPromptCacheKeyPassthrough: false,
});

export const DEFAULT_CACHE_KEEP_WARM = Object.freeze({
  // API-key traffic on /v1/messages.
  enabled: false,
  // Claude subscription passthrough (OAuth). Pings count against plan limits, so it is a separate opt-in.
  subscription: false,
  intervalMs: 270_000,
  maxPings: 11,
  // Only applies to traffic that one of the two switches above covers.
  adaptiveTtl: true,
});

export function normalizeCacheKeepWarm(value) {
  const label = "settings.cacheKeepWarm";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_CACHE_KEEP_WARM };
  for (const name of Object.keys(out)) {
    const next = value?.[name];
    if (next == null) continue;
    if (typeof next !== typeof out[name]) throw new Error(`${label}.${name} must be a ${typeof out[name]}`);
    out[name] = next;
  }
  // Longer than this and the entry is gone before the ping arrives.
  if (!Number.isInteger(out.intervalMs) || out.intervalMs < 1 || out.intervalMs > 290_000) {
    throw new Error(`${label}.intervalMs must be a whole number from 1 to 290000`);
  }
  if (!Number.isInteger(out.maxPings) || out.maxPings < 0 || out.maxPings > 100) {
    throw new Error(`${label}.maxPings must be a whole number from 0 to 100`);
  }
  return out;
}

const MAX_POOL_KEYS = 16;

export function normalizeCacheBoosters(value) {
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error("settings.cacheBoosters must be an object");
  const out = { ...DEFAULT_CACHE_BOOSTERS };
  for (const name of Object.keys(out)) {
    const flag = value?.[name];
    if (flag == null) continue;
    if (typeof flag !== "boolean") throw new Error(`settings.cacheBoosters.${name} must be a boolean`);
    out[name] = flag;
  }
  return out;
}

export const DEFAULT_CACHE_AWARE_ROUTING = Object.freeze({ classificationMode: "user_turn", breakEven: true, stallEscalation: true });
const CLASSIFICATION_MODES = new Set(["user_turn", "per_request"]);

export function normalizeCacheAwareRouting(value) {
  const label = "settings.cacheAwareRouting";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_CACHE_AWARE_ROUTING, ...(value || {}) };
  if (!CLASSIFICATION_MODES.has(out.classificationMode)) throw new Error(`${label}.classificationMode must be "user_turn" or "per_request"`);
  for (const name of ["breakEven", "stallEscalation"]) {
    if (typeof out[name] !== "boolean") throw new Error(`${label}.${name} must be a boolean`);
  }
  return out;
}

// API-key traffic only. `target` is the profile whose waterfall serves offloaded lanes.
export const DEFAULT_AUX_OFFLOAD = Object.freeze({
  enabled: false,
  target: "free",
  explorer: true,
  auxiliary: true,
  // A compaction summary becomes the main conversation's context, so a cheap model writing it is a separate choice.
  compaction: false,
});

export function normalizeAuxOffload(value) {
  const label = "settings.auxOffload";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_AUX_OFFLOAD };
  for (const name of Object.keys(out)) {
    const next = value?.[name];
    if (next == null) continue;
    if (typeof next !== typeof out[name]) throw new Error(`${label}.${name} must be a ${typeof out[name]}`);
    out[name] = next;
  }
  if (!out.target.trim()) throw new Error(`${label}.target must name a profile`);
  return out;
}

function checkAuxOffloadTarget(settings, profiles) {
  const { enabled, target } = settings.auxOffload;
  if (enabled && !Object.hasOwn(profiles, target)) throw new Error(`settings.auxOffload.target references unknown profile ${target}`);
}

// API-key traffic only. Applies to side lanes from their first request.
export const DEFAULT_LANE_CAPS = Object.freeze({
  enabled: false,
  effort: "low",
  maxTokens: null,
  auxiliary: true,
  explorer: true,
  heartbeat: true,
});
const LANE_EFFORTS = new Set(["low", "medium"]);

export function normalizeLaneCaps(value) {
  const label = "settings.laneCaps";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_LANE_CAPS };
  for (const name of ["enabled", "auxiliary", "explorer", "heartbeat"]) {
    const next = value?.[name];
    if (next == null) continue;
    if (typeof next !== "boolean") throw new Error(`${label}.${name} must be a boolean`);
    out[name] = next;
  }
  // null is a choice for these two: leave that field alone.
  if (value?.effort !== undefined) out.effort = value.effort;
  if (value?.maxTokens !== undefined) out.maxTokens = value.maxTokens;
  if (out.effort !== null && !LANE_EFFORTS.has(out.effort)) throw new Error(`${label}.effort must be "low", "medium", or null`);
  if (out.maxTokens !== null && !(Number.isInteger(out.maxTokens) && out.maxTokens > 0)) {
    throw new Error(`${label}.maxTokens must be a positive whole number or null`);
  }
  return out;
}

export const DEFAULT_CHEAP_DIGESTS = Object.freeze({
  enabled: false,
  profile: "free",
  allowPaid: false,
  timeoutMs: 20_000,
  dailyMaxCalls: 50,
  dailyBudgetUsd: 0.1,
  minFileLines: 350,
  minWebTokens: 4000,
  maxDigestTokens: 700,
  maxInputChars: 200_000,
  retrievalRate: 0.5,
  retrievalOverheadTokens: 1500,
  mainInputPer1M: 2,
  // Subagent types that cannot edit, so code they read may be digested.
  codeAgentTypes: Object.freeze(["Explore", "Plan"]),
});

export function normalizeCheapDigests(value) {
  const label = "settings.cheapDigests";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_CHEAP_DIGESTS };
  for (const name of Object.keys(out)) {
    const next = value?.[name];
    if (next == null) continue;
    if (name === "codeAgentTypes") {
      if (!Array.isArray(next) || next.some((item) => typeof item !== "string" || !item)) throw new Error(`${label}.${name} must be an array of strings`);
    } else if (typeof next !== typeof out[name]) {
      throw new Error(`${label}.${name} must be a ${typeof out[name]}`);
    } else if (typeof next === "number" && !(Number.isFinite(next) && next >= 0)) {
      throw new Error(`${label}.${name} must be a non-negative number`);
    }
    out[name] = next;
  }
  if (!out.profile) throw new Error(`${label}.profile must be a non-empty string`);
  // The hook blocks the agent while it waits.
  if (out.timeoutMs < 1 || out.timeoutMs > 50_000) throw new Error(`${label}.timeoutMs must be from 1 to 50000`);
  if (!(out.mainInputPer1M > 0)) throw new Error(`${label}.mainInputPer1M must be above 0`);
  out.codeAgentTypes = [...out.codeAgentTypes];
  return out;
}

export const DEFAULT_SETTINGS = {
  redactSecretsOnFreeTiers: true,
  historyTruncation: "free-only",
  keepRecentToolMessages: 2,
  olderToolMaxChars: 600,
  singleToolMaxChars: 12000,
  loopThreshold: 3,
  // Re-reading one file after compaction: "observe" only records it, "hint" also answers, "off" disables.
  compactionGuard: "observe",
  compactionRereadThreshold: 3,
  compactionRereadWindow: 40,
  loopAllowlist: ["wait", "sleep", "scroll", "scroll_down", "scroll_up", "next_page", "poll", "check_status"],
  defaultCooldownSeconds: 60,
  dailyQuotaCooldownSeconds: 3600,
  requestTimeoutMs: 60000,
  safeTrailingRuntimeNote: true,
  maxRequestCostUsd: null,
  imageCacheMaxEntries: 500,
  visionSidecarProfile: "cheap-vision",
  memorySweep: "free-only",
  compactAtTokens: 80000,
  schemaMaxDescChars: null,
  reconcileOpenRouterCosts: true,
  globalFreeTierMode: "profile",
  allowFreeVisionSidecar: true,
  allowFreeVisionSidecarOnPaidOnly: false,
  unknownModelBehavior: "error",
  passthroughRouting: true,
  // Off by default: adds the session ledger to the first turn after a compaction or a long idle gap.
  sessionLedgerInject: false,
  sessionLedgerColdAfterMs: 3_600_000,
  passthroughCompression: "light",
  lineDedup: false,
  passthroughOutputStyle: "off",
  cacheSafeMode: "auto",
  cacheBoosters: DEFAULT_CACHE_BOOSTERS,
  agentGuard: DEFAULT_AGENT_GUARD,
  agentBudgets: DEFAULT_AGENT_BUDGETS,
  subagentLimits: DEFAULT_SUBAGENT_LIMITS,
  // Asks npm once a day whether there is a newer version.
  updateCheck: true,
  // Conversation size in tokens at which Claude Code users are told that it has become long. 0 is off.
  longChatWarning: 150_000,
  // Claude Code shows a popup that says in plain words what will change, before the first edit of each request.
  explainFirst: false,
  // Agents that use the proxy ask in their chat before something that is hard to undo. An agent nobody watches stops there.
  askInChat: false,
  runtimes: Object.freeze({ wakeIdleMinutes: DEFAULT_WAKE_IDLE_MINUTES }),
  cacheKeepWarm: DEFAULT_CACHE_KEEP_WARM,
  cacheAwareRouting: DEFAULT_CACHE_AWARE_ROUTING,
  auxOffload: DEFAULT_AUX_OFFLOAD,
  laneCaps: DEFAULT_LANE_CAPS,
  cheapDigests: DEFAULT_CHEAP_DIGESTS,
  computerUse: DEFAULT_COMPUTER_USE,
  subscriptionPassthrough: {
    claude: false,
    codex: false,
    cacheSafeOnly: true,
    // Compaction carries the whole conversation, so it stays on the subscription unless listed by hand.
    offloadHints: { enabled: false, classes: ["auxiliary"], agentTypes: ["Explore"], targetModel: "auto" },
    // Share of the Claude 5h window (such as 0.8) past which the turns above are offloaded. null is off.
    autoOffloadAtUtilization: null,
  },
};

const OFFLOAD_CLASSES = new Set(["subagent", "workflow", "compaction", "auxiliary"]);

function plainObject(value, label) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

// Fills defaults and rejects wrong types. Every switch is opt-in, so only a real `true` turns one on.
export function normalizeSubscriptionPassthrough(value) {
  const label = "settings.subscriptionPassthrough";
  const defaults = DEFAULT_SETTINGS.subscriptionPassthrough;
  const raw = plainObject(value, label);
  const hints = { ...defaults.offloadHints, ...plainObject(raw.offloadHints, `${label}.offloadHints`) };
  for (const [name, flag] of [["claude", raw.claude], ["codex", raw.codex], ["offloadHints.enabled", hints.enabled]]) {
    if (flag != null && typeof flag !== "boolean") throw new Error(`${label}.${name} must be a boolean`);
  }
  if (!Array.isArray(hints.classes) || hints.classes.some((item) => !OFFLOAD_CLASSES.has(item))) {
    throw new Error(`${label}.offloadHints.classes may only list ${[...OFFLOAD_CLASSES].join(", ")}`);
  }
  if (!Array.isArray(hints.agentTypes) || hints.agentTypes.some((item) => typeof item !== "string" || !item)) {
    throw new Error(`${label}.offloadHints.agentTypes must be an array of strings`);
  }
  if (typeof hints.targetModel !== "string" || !hints.targetModel.trim()) {
    throw new Error(`${label}.offloadHints.targetModel must be a non-empty string`);
  }
  const threshold = raw.autoOffloadAtUtilization ?? null;
  if (threshold !== null && !(typeof threshold === "number" && threshold > 0 && threshold <= 1)) {
    throw new Error(`${label}.autoOffloadAtUtilization must be a number above 0 and at most 1, or null`);
  }
  return {
    autoOffloadAtUtilization: threshold,
    claude: raw.claude === true,
    codex: raw.codex === true,
    cacheSafeOnly: true,
    offloadHints: {
      enabled: hints.enabled === true,
      classes: [...hints.classes],
      agentTypes: [...hints.agentTypes],
      targetModel: hints.targetModel.trim(),
    },
  };
}

export const DEFAULT_OPENROUTER_PREFIX_MAP = {
  "claude-": "anthropic/",
  "gpt-": "openai/",
  "gpt-oss-": "openai/",
  "o1-": "openai/",
  "o3-": "openai/",
  "o4-": "openai/",
  "gemini-": "google/",
  "grok-": "x-ai/",
  "deepseek-": "deepseek/",
  "llama-": "meta-llama/",
  "qwen-": "qwen/",
  "mistral-": "mistralai/",
};

export const DEFAULT_PROVIDER_PREFIXES = {
  "anthropic-paid": ["claude-"],
  "anthropic-haiku": ["claude-"],
  "openai-paid": ["gpt-", "o1-", "o3-", "o4-"],
  "gemini-free": ["gemini-"],
  "gemini-pro": ["gemini-"],
  "deepseek-paid": ["deepseek-"],
};

export function builtInFreeProfile(auto) {
  const waterfall = Array.isArray(auto?.waterfall) ? auto.waterfall.filter((id) => typeof id === "string" && id) : [];
  return {
    compression: "aggressive",
    dailyBudgetUsd: 0,
    excludeTrainingFree: false,
    requireVision: false,
    defaultReasoningEffort: null,
    outputStyle: "terse",
    visionOffload: "off",
    routingMode: "free-only",
    waterfall,
  };
}

const PASSTHROUGH_COMPRESSION = new Set(["off", "light", "aggressive"]);
const PASSTHROUGH_OUTPUT_STYLES = new Set(["off", "terse"]);
const UNSAFE_MAP_KEYS = new Set(["__proto__", "constructor", "prototype", "*", "*/*"]);
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isUnsafeObjectKey(key) {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function rejectUnsafeKeys(value, label) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) rejectUnsafeKeys(item, label);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isUnsafeObjectKey(key)) throw new Error(`${label} contains a forbidden key`);
    rejectUnsafeKeys(value[key], label);
  }
}

function stripUnsafeKeys(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripUnsafeKeys(item));
  const out = {};
  for (const key of Object.keys(value)) {
    if (isUnsafeObjectKey(key)) continue;
    out[key] = stripUnsafeKeys(value[key]);
  }
  return out;
}

function isOpenRouterProvider(provider) {
  return isOpenRouterUrl(provider?.baseUrl);
}

function stripBom(text) {
  const value = String(text || "");
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function readUtf8File(file) {
  return fs.readFileSync(file, "utf8");
}

function parseJsonText(text, damagedMessage) {
  try {
    return JSON.parse(stripBom(text));
  } catch {
    throw new Error(damagedMessage);
  }
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function validatePassthroughPrefixMap(provider) {
  const map = provider?.passthroughPrefixMap;
  if (map == null) return;
  if (provider?.isFree === true) {
    throw new Error(`provider ${provider.id} passthroughPrefixMap is not allowed on free providers`);
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new Error(`provider ${provider.id} passthroughPrefixMap must be an object`);
  }
  for (const from of Object.getOwnPropertyNames(map)) {
    const to = map[from];
    if (!from || UNSAFE_MAP_KEYS.has(from) || typeof to !== "string" || !to || UNSAFE_MAP_KEYS.has(to) || to.includes("*")) {
      throw new Error(`provider ${provider.id} passthroughPrefixMap has an invalid mapping`);
    }
  }
}

export function openRouterModelsCachePath() {
  return path.join(stingyHome(), "openrouter-models.json");
}

export function readOpenRouterModelCache(config) {
  const runtime = config?.runtime?.openRouterModels;
  if (Array.isArray(runtime)) return runtime.filter((id) => typeof id === "string" && id);
  let text;
  try {
    text = readUtf8File(openRouterModelsCachePath());
  } catch {
    // Missing or unreadable cache is treated as empty; parse errors are handled below.
    return [];
  }
  let parsed;
  try {
    parsed = parseJsonText(text, "damaged openrouter-models.json");
  } catch {
    return [];
  }
  const models = Array.isArray(parsed) ? parsed : parsed?.models;
  return Array.isArray(models) ? models.filter((id) => typeof id === "string" && id) : [];
}

const UNKNOWN_MODEL_BEHAVIORS = new Set(["error", "auto"]);

const ROUTING_MODES = new Set(["free-first", "free-only", "paid-only"]);
const GLOBAL_FREE_TIER_MODES = new Set(["profile", "free-only", "paid-only"]);

export function stingyHome() {
  return process.env.STINGYROUTE_HOME || path.join(os.homedir(), ".stingyroute");
}

export function generateProxyApiKey() {
  return `sr_${crypto.randomBytes(16).toString("hex")}`;
}

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function firstExisting(candidates) {
  for (const file of candidates) {
    if (file && fs.existsSync(file)) return file;
  }
  return null;
}

export function envCandidates(cwd = process.cwd(), local = false) {
  const home = path.join(stingyHome(), ".env");
  return local ? [path.join(cwd, ".env"), home] : [home];
}

export function providersCandidates(cwd = process.cwd(), local = false) {
  const home = path.join(stingyHome(), "providers.json");
  return local ? [path.join(cwd, "providers.json"), home] : [home];
}

// With --local, .env may belong to somebody else's repo, so it may only set provider keys and StingyRoute's own options.
// Anything else (LD_PRELOAD, BROWSER, NODE_*) would reach the programs StingyRoute starts, and STINGYROUTE_HOME would
// let the folder stand in for the trusted home config.
const FOLDER_ENV_RE = /^(?:PORT|HOST|DAILY_BUDGET_DEFAULT|SHADOW_BILL_(?:INPUT|OUTPUT)_PER_1M|BLOB_SPILLOVER_DIR|STINGYROUTE_(?!HOME$)[A-Z0-9_]+|(?:[A-Z0-9_]+_)?(?:KEY|TOKEN|SECRET)(?:_[A-Z0-9_]+|[0-9]+)?)$/;

export function loadDotEnv(cwd = process.cwd(), local = false) {
  const files = envCandidates(cwd, local).filter((file) => fs.existsSync(file));
  const home = path.join(stingyHome(), ".env");
  // The first file wins. With --local, the home file fills in what the folder's own .env leaves out or blank.
  const values = {};
  for (const file of files) {
    const fromFolder = file !== home && !samePath(file, home);
    for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(file, "utf8")))) {
      if (fromFolder && (!value || !FOLDER_ENV_RE.test(key))) continue;
      if (!Object.hasOwn(values, key)) values[key] = value;
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
  return { file: files[0] || null, values };
}

function num(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function envNumber(name, fallback) {
  return num(process.env[name], fallback);
}

export function defaultExamplePath() {
  return path.join(ROOT, "providers.json.example");
}

// New installs get the two profiles people pick by name, plus the one the vision tools call internally.
// The other presets stay in providers.json.example for anyone who wants to copy them.
const FRESH_INSTALL_PROFILES = new Set(["auto", "free", "cheap-vision"]);

export function freshInstallProfiles(example) {
  example.profiles = Object.fromEntries(Object.entries(example.profiles || {}).filter(([name]) => FRESH_INSTALL_PROFILES.has(name)));
  return example;
}

// Zero-config first run: with no providers.json, the keys already in the environment are enough. Only the variable
// names are read and reported; providers keep referring to them through apiKeyEnv.
export const PROVIDER_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "VAAYA_API_KEY"];

export function detectProviderKeys(env = process.env) {
  return PROVIDER_KEY_NAMES.filter((name) => String(env[name] || "").trim());
}

export function bootstrapFromEnv(example, names = detectProviderKeys()) {
  return applyInitProviderSelection(freshInstallProfiles(example), Object.fromEntries(names.map((name) => [name, true])));
}

export function zeroConfigNotice(config) {
  const zero = config?.runtime?.zeroConfig;
  if (!zero) return "";
  if (!zero.keys.length) {
    return "No providers.json and no provider API key in your environment. Run \"stingyroute connect\" for free providers, set ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY or GEMINI_API_KEY, or run: stingyroute init";
  }
  const cap = Number(config.profiles?.auto?.dailyBudgetUsd ?? config.runtime.dailyBudgetDefault).toFixed(2);
  return `No providers.json, so using the keys in your environment: ${zero.keys.join(", ")}. Daily paid budget: $${cap}. Run "stingyroute init" to save a config.`;
}

// Turns on one subscription passthrough in providers.json. Everything else in the file is kept as written.
export function enableSubscriptionPassthrough(kind, options) {
  if (kind !== "claude" && kind !== "codex") throw new Error(`unknown subscription: ${kind}`);
  return editSettingsFile((settings) => ({ subscriptionPassthrough: { ...settings?.subscriptionPassthrough, [kind]: true } }), options);
}

export const setAskInChat = (on, options) => editSettingsFile(() => ({ askInChat: on }), options);
export const setExplainFirst = (on, options) => editSettingsFile(() => ({ explainFirst: on }), options);

// Whether the user has already said yes or no to "explain first".
export function explainFirstChosen({ cwd = process.cwd(), local = false, name = "explainFirst" } = {}) {
  const file = firstExisting(providersCandidates(cwd, local));
  return Boolean(file) && typeof parseJsonText(readUtf8File(file), "damaged providers.json").settings?.[name] === "boolean";
}

function editSettingsFile(change, { cwd = process.cwd(), local = false } = {}) {
  const existing = firstExisting(providersCandidates(cwd, local));
  const file = existing || path.join(stingyHome(), "providers.json");
  const raw = existing
    ? parseJsonText(readUtf8File(existing), "damaged providers.json")
    : freshInstallProfiles(parseJsonText(readUtf8File(defaultExamplePath()), "damaged providers.json.example"));
  // A new file keeps the providers the zero-config start was already using.
  const keys = existing ? [] : detectProviderKeys();
  if (keys.length) bootstrapFromEnv(raw, keys);
  // Refuse to rewrite a file the proxy could not load. Validation fills defaults, so it gets a copy.
  validateConfig(structuredClone(raw));
  raw.settings = { ...raw.settings, ...change(raw.settings) };
  if (!existing) ensureHome();
  atomicWriteJson(file, raw);
  return { file, created: !existing };
}

export function applyInitProviderSelection(example, keys = {}, { enableOllama = false, modeAnswer = "" } = {}) {
  example.settings = example.settings || {};
  example.settings.globalFreeTierMode = modeAnswer === "2" ? "free-only" : modeAnswer === "3" ? "paid-only" : "profile";
  const enabledByKey = {
    "gemini-free": Boolean(keys.GEMINI_API_KEY),
    "vaaya-free": Boolean(keys.VAAYA_API_KEY),
    "vaaya-vision-free": Boolean(keys.VAAYA_API_KEY),
    "groq-free": Boolean(keys.GROQ_API_KEY),
    "openrouter-free": Boolean(keys.OPENROUTER_API_KEY),
    "openrouter-paid": Boolean(keys.OPENROUTER_API_KEY),
    "deepseek-paid": Boolean(keys.DEEPSEEK_API_KEY),
    "anthropic-paid": Boolean(keys.ANTHROPIC_API_KEY),
    "anthropic-haiku": Boolean(keys.ANTHROPIC_API_KEY),
    "openai-paid": Boolean(keys.OPENAI_API_KEY),
    "ollama-local": Boolean(enableOllama),
  };
  example.providers = (example.providers || []).map((provider) => ({
    ...provider,
    enabled: Boolean(enabledByKey[provider.id]),
  }));
  if (enabledByKey["deepseek-paid"]) {
    for (const name of ["auto", "auto-terse", "cheap-fast", "browser"]) {
      const profile = example.profiles?.[name];
      if (profile && Array.isArray(profile.waterfall) && !profile.waterfall.includes("deepseek-paid")) {
        profile.waterfall.push("deepseek-paid");
      }
    }
  }
  // These are direct paid APIs: add each only to profiles the other keys leave with no usable provider.
  // OpenAI goes first, so Anthropic (the more expensive one) is not added where OpenAI already serves.
  for (const fallbackId of ["openai-paid", "anthropic-paid"]) {
    if (!enabledByKey[fallbackId]) continue;
    const byId = new Map(example.providers.map((provider) => [provider.id, provider]));
    for (const profile of Object.values(example.profiles || {})) {
      if (!profile || !Array.isArray(profile.waterfall)) continue;
      const globalMode = example.settings.globalFreeTierMode;
      const mode = globalMode === "profile" ? profile.routingMode || "free-first" : globalMode;
      if (mode === "free-only") continue;
      const usable = profile.waterfall.some((id) => {
        const provider = byId.get(id);
        if (!provider?.enabled || (mode === "paid-only" && provider.isFree)) return false;
        return !profile.requireVision || provider.supportsVision;
      });
      if (!usable && byId.has(fallbackId)) profile.waterfall.push(fallbackId);
    }
  }
  return example;
}

function checkCompactionSettings(settings) {
  if (settings.compactionGuard == null || settings.compactionGuard === "") settings.compactionGuard = "observe";
  if (!["observe", "hint", "off"].includes(settings.compactionGuard)) {
    throw new Error('settings.compactionGuard must be "observe", "hint", or "off"');
  }
  for (const key of ["compactionRereadThreshold", "compactionRereadWindow"]) {
    if (settings[key] != null && (!Number.isInteger(Number(settings[key])) || Number(settings[key]) < 0)) {
      throw new Error(`settings.${key} must be a non-negative whole number`);
    }
  }
}

function checkLedgerSettings(settings) {
  if (typeof settings.sessionLedgerInject !== "boolean" && settings.sessionLedgerInject != null) {
    throw new Error("settings.sessionLedgerInject must be a boolean");
  }
  const after = settings.sessionLedgerColdAfterMs;
  // Below five minutes the provider cache is still warm, so the turn is not cold.
  if (after != null && !(Number.isFinite(after) && after >= 300_000)) {
    throw new Error("settings.sessionLedgerColdAfterMs must be a number of at least 300000");
  }
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("providers.json must be an object");
  if (raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings)) {
    raw.settings = stripUnsafeKeys(raw.settings);
  }
  const settings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
  if (!["free-only", "always", "off"].includes(settings.historyTruncation)) {
    throw new Error('settings.historyTruncation must be "free-only", "always", or "off"');
  }
  if (!["free-only", "milestone", "off"].includes(settings.memorySweep || "free-only")) {
    throw new Error('settings.memorySweep must be "free-only", "milestone", or "off"');
  }
  for (const key of ["keepRecentToolMessages", "olderToolMaxChars", "singleToolMaxChars", "loopThreshold", "defaultCooldownSeconds", "dailyQuotaCooldownSeconds", "requestTimeoutMs", "imageCacheMaxEntries", "compactAtTokens"]) {
    if (settings[key] != null && (!Number.isFinite(Number(settings[key])) || Number(settings[key]) < 0)) {
      throw new Error(`settings.${key} must be a non-negative number`);
    }
  }
  if (settings.loopThreshold != null && Number(settings.loopThreshold) < 1) {
    throw new Error("settings.loopThreshold must be at least 1");
  }
  if (settings.loopAllowlist != null && (!Array.isArray(settings.loopAllowlist) || settings.loopAllowlist.some((item) => typeof item !== "string"))) {
    throw new Error("settings.loopAllowlist must be an array of strings");
  }
  if (settings.schemaMaxDescChars != null && (!Number.isFinite(Number(settings.schemaMaxDescChars)) || Number(settings.schemaMaxDescChars) < 0)) {
    throw new Error("settings.schemaMaxDescChars must be a non-negative number or null");
  }
  if (settings.reconcileOpenRouterCosts != null && typeof settings.reconcileOpenRouterCosts !== "boolean") {
    throw new Error("settings.reconcileOpenRouterCosts must be a boolean");
  }
  settings.reconcileOpenRouterCosts = settings.reconcileOpenRouterCosts !== false;
  if (raw.settings && Object.prototype.hasOwnProperty.call(raw.settings, "globalFreeTierMode")) {
    if (raw.settings.globalFreeTierMode == null || raw.settings.globalFreeTierMode === "") {
      throw new Error('settings.globalFreeTierMode must be "profile", "free-only", or "paid-only"');
    }
  }
  if (settings.globalFreeTierMode == null || settings.globalFreeTierMode === "") settings.globalFreeTierMode = "profile";
  if (!GLOBAL_FREE_TIER_MODES.has(settings.globalFreeTierMode)) {
    throw new Error('settings.globalFreeTierMode must be "profile", "free-only", or "paid-only"');
  }
  if (settings.allowFreeVisionSidecar != null && typeof settings.allowFreeVisionSidecar !== "boolean") {
    throw new Error("settings.allowFreeVisionSidecar must be a boolean");
  }
  settings.allowFreeVisionSidecar = settings.allowFreeVisionSidecar !== false;
  if (settings.allowFreeVisionSidecarOnPaidOnly != null && typeof settings.allowFreeVisionSidecarOnPaidOnly !== "boolean") {
    throw new Error("settings.allowFreeVisionSidecarOnPaidOnly must be a boolean");
  }
  settings.allowFreeVisionSidecarOnPaidOnly = settings.allowFreeVisionSidecarOnPaidOnly === true;
  if (settings.unknownModelBehavior == null || settings.unknownModelBehavior === "") settings.unknownModelBehavior = "error";
  if (!UNKNOWN_MODEL_BEHAVIORS.has(settings.unknownModelBehavior)) {
    throw new Error('settings.unknownModelBehavior must be "error" or "auto"');
  }
  if (settings.passthroughRouting != null && typeof settings.passthroughRouting !== "boolean") {
    throw new Error("settings.passthroughRouting must be a boolean");
  }
  settings.passthroughRouting = settings.passthroughRouting !== false;
  if (settings.passthroughCompression == null || settings.passthroughCompression === "") settings.passthroughCompression = "light";
  if (!PASSTHROUGH_COMPRESSION.has(settings.passthroughCompression)) {
    throw new Error('settings.passthroughCompression must be "off", "light", or "aggressive"');
  }
  if (settings.passthroughOutputStyle == null || settings.passthroughOutputStyle === "") settings.passthroughOutputStyle = "off";
  if (!PASSTHROUGH_OUTPUT_STYLES.has(settings.passthroughOutputStyle)) {
    throw new Error('settings.passthroughOutputStyle must be "off" or "terse"');
  }
  if (settings.cacheSafeMode == null || settings.cacheSafeMode === "") settings.cacheSafeMode = "auto";
  if (!["auto", "always", "off"].includes(settings.cacheSafeMode)) {
    throw new Error('settings.cacheSafeMode must be "auto", "always", or "off"');
  }
  settings.subscriptionPassthrough = normalizeSubscriptionPassthrough(settings.subscriptionPassthrough);
  checkLedgerSettings(settings);
  checkCompactionSettings(settings);
  settings.cacheBoosters = normalizeCacheBoosters(settings.cacheBoosters);
  settings.agentGuard = normalizeAgentGuard(settings.agentGuard);
  settings.agentBudgets = normalizeAgentBudgets(settings.agentBudgets);
  settings.subagentLimits = normalizeSubagentLimits(settings.subagentLimits);
  settings.longChatWarning = nonNegative(settings.longChatWarning ?? DEFAULT_SETTINGS.longChatWarning, "settings.longChatWarning");
  settings.explainFirst ??= DEFAULT_SETTINGS.explainFirst;
  if (typeof settings.explainFirst !== "boolean") throw new Error("settings.explainFirst must be true or false");
  settings.askInChat ??= DEFAULT_SETTINGS.askInChat;
  if (typeof settings.askInChat !== "boolean") throw new Error("settings.askInChat must be true or false");
  settings.runtimes = normalizeRuntimes(settings.runtimes);
  settings.cacheKeepWarm = normalizeCacheKeepWarm(settings.cacheKeepWarm);
  settings.cacheAwareRouting = normalizeCacheAwareRouting(settings.cacheAwareRouting);
  settings.lineDedup ??= false;
  if (typeof settings.lineDedup !== "boolean") throw new Error("settings.lineDedup must be a boolean");
  settings.auxOffload = normalizeAuxOffload(settings.auxOffload);
  settings.laneCaps = normalizeLaneCaps(settings.laneCaps);
  settings.cheapDigests = normalizeCheapDigests(settings.cheapDigests);
  settings.computerUse = normalizeComputerUse(settings.computerUse);
  if (!raw.profiles || typeof raw.profiles !== "object" || !raw.profiles.auto) {
    throw new Error('providers.json must include profiles.auto');
  }
  if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
    throw new Error("providers.json must include a non-empty providers array");
  }
  const ids = new Set();
  for (const provider of raw.providers) {
    if (!provider?.id) throw new Error("each provider needs an id");
    if (ids.has(provider.id)) throw new Error(`duplicate provider id: ${provider.id}`);
    ids.add(provider.id);
    if (Object.prototype.hasOwnProperty.call(provider, "enabled") && typeof provider.enabled !== "boolean") {
      throw new Error(`provider ${provider.id} enabled must be a boolean`);
    }
    if (Object.prototype.hasOwnProperty.call(provider, "isFree") && typeof provider.isFree !== "boolean") {
      throw new Error(`provider ${provider.id} isFree must be a boolean`);
    }
    if (!["openai", "gemini", "anthropic"].includes(provider.dialect)) {
      throw new Error(`provider ${provider.id} has invalid dialect`);
    }
    if (!provider.baseUrl || !provider.model) {
      throw new Error(`provider ${provider.id} needs baseUrl and model`);
    }
    if (provider.modelPrefixes == null) provider.modelPrefixes = [];
    if (!Array.isArray(provider.modelPrefixes) || provider.modelPrefixes.some((item) => typeof item !== "string" || !item)) {
      throw new Error(`provider ${provider.id} modelPrefixes must be an array of non-empty strings`);
    }
    if (provider.modelPrefixes.length === 0 && DEFAULT_PROVIDER_PREFIXES[provider.id]) {
      provider.modelPrefixes = DEFAULT_PROVIDER_PREFIXES[provider.id].slice();
    }
    if (provider.freeModels != null) {
      if (!Array.isArray(provider.freeModels) || provider.freeModels.some((item) => typeof item !== "string" || !item)) {
        throw new Error(`provider ${provider.id} freeModels must be an array of non-empty strings`);
      }
    }
    if (provider.modelPrices != null) {
      if (!provider.modelPrices || typeof provider.modelPrices !== "object" || Array.isArray(provider.modelPrices)) {
        throw new Error(`provider ${provider.id} modelPrices must be an object`);
      }
      for (const [model, rates] of Object.entries(provider.modelPrices)) {
        if (!model || model === "__proto__" || model === "constructor" || model === "prototype") {
          throw new Error(`provider ${provider.id} modelPrices has an invalid model name`);
        }
        if (!rates || typeof rates !== "object" || Array.isArray(rates)) {
          throw new Error(`provider ${provider.id} modelPrices.${model} must be an object`);
        }
        for (const field of ["inputCostPer1M", "outputCostPer1M", "cachedInputCostPer1M"]) {
          if (rates[field] == null && field === "cachedInputCostPer1M") continue;
          const value = Number(rates[field]);
          if (!Number.isFinite(value) || value < 0) {
            throw new Error(`provider ${provider.id} modelPrices.${model}.${field} must be a non-negative number`);
          }
        }
      }
    }
    if (provider.apiKeyEnvs != null) {
      const names = provider.apiKeyEnvs;
      if (!Array.isArray(names) || names.length > MAX_POOL_KEYS || names.some((name) => typeof name !== "string" || !PROVIDER_KEY_ENV_RE.test(name) || BLOCKED_KEY_ENV.has(name))) {
        throw new Error(`provider ${provider.id} apiKeyEnvs must be up to ${MAX_POOL_KEYS} environment variable names`);
      }
    }
    if (provider.supportsReasoningEffort != null && typeof provider.supportsReasoningEffort !== "boolean") {
      throw new Error(`provider ${provider.id} supportsReasoningEffort must be a boolean`);
    }
    if (provider.nativeResponses != null && typeof provider.nativeResponses !== "boolean" && provider.nativeResponses !== "always") {
      throw new Error(`provider ${provider.id} nativeResponses must be true, false or "always"`);
    }
    if (provider.freeSuffix != null && typeof provider.freeSuffix !== "boolean") {
      throw new Error(`provider ${provider.id} freeSuffix must be a boolean`);
    }
    // A paid provider without prices would record $0 and never reach the daily budget.
    if (provider.isFree !== true) {
      for (const field of ["inputCostPer1M", "outputCostPer1M"]) {
        const value = provider[field];
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          throw new Error(`paid provider ${provider.id} needs a non-negative ${field}`);
        }
      }
    }
    validatePassthroughPrefixMap(provider);
    if (
      provider.passthroughPrefixMap == null
      && provider.isFree !== true
      && isOpenRouterProvider(provider)
    ) {
      provider.passthroughPrefixMap = { ...DEFAULT_OPENROUTER_PREFIX_MAP };
    }
  }
  // Providers sharing a quota group share one daily counter, which can only have one reset hour.
  const groupReset = new Map();
  for (const provider of raw.providers) {
    if (!provider.quotaGroup) continue;
    const hour = Number(provider.resetUtcHour ?? 0) || 0;
    if (!groupReset.has(provider.quotaGroup)) groupReset.set(provider.quotaGroup, hour);
    else if (groupReset.get(provider.quotaGroup) !== hour) {
      throw new Error(`quotaGroup ${provider.quotaGroup} must use one resetUtcHour`);
    }
  }
  if (!Object.hasOwn(raw.profiles, "free")) {
    raw.profiles.free = builtInFreeProfile(raw.profiles.auto);
  }
  for (const name of Object.getOwnPropertyNames(raw.profiles)) {
    if (isUnsafeObjectKey(name)) throw new Error(`invalid profile id: ${name}`);
  }
  for (const [name, profile] of Object.entries(raw.profiles)) {
    if (!Array.isArray(profile.waterfall) || profile.waterfall.length === 0) {
      throw new Error(`profile ${name} needs a waterfall`);
    }
    for (const id of profile.waterfall) {
      if (!ids.has(id)) throw new Error(`profile ${name} references unknown provider ${id}`);
    }
    if (profile.outputStyle == null || profile.outputStyle === "") profile.outputStyle = "off";
    if (!["off", "terse", "caveman", "minimal-code"].includes(profile.outputStyle)) {
      throw new Error(`profile ${name} has invalid outputStyle`);
    }
    for (const key of ["includeTools", "excludeTools"]) {
      if (profile[key] != null && (!Array.isArray(profile[key]) || profile[key].some((item) => typeof item !== "string" || !item.trim()))) {
        throw new Error(`profile ${name} ${key} must be an array of glob strings`);
      }
    }
    if (profile.dynamicToolPruning != null && !["off", "free-only"].includes(profile.dynamicToolPruning)) {
      throw new Error(`profile ${name} dynamicToolPruning must be "off" or "free-only"`);
    }
    if (profile.routingMode == null || profile.routingMode === "") profile.routingMode = "free-first";
    if (!ROUTING_MODES.has(profile.routingMode)) {
      throw new Error(`profile ${name} routingMode must be "free-first", "free-only", or "paid-only"`);
    }
    // A non-numeric budget compares as NaN and silently disables the cap.
    if (profile.dailyBudgetUsd != null) profile.dailyBudgetUsd = nonNegative(profile.dailyBudgetUsd, `profile ${name} dailyBudgetUsd`);
    if (profile.maxRequestCostUsd !== undefined) {
      profile.maxRequestCostUsd = nonNegative(profile.maxRequestCostUsd, `profile ${name} maxRequestCostUsd`, { allowNull: true });
    }
  }
  checkAuxOffloadTarget(settings, raw.profiles);
  settings.maxRequestCostUsd = nonNegative(settings.maxRequestCostUsd, "settings.maxRequestCostUsd", { allowNull: true });
  return { settings, profiles: raw.profiles, providers: raw.providers };
}

const SECRET_KEY_RE = /^(api[_-]?key|key|secret|token|password|authorization|proxy[_-]?api[_-]?key|.+_api_key)$/i;
const COMPRESSION = new Set(["off", "light", "aggressive"]);
const OUTPUT_STYLES = new Set(["off", "terse", "caveman", "minimal-code"]);
const HISTORY_TRUNCATION = new Set(["free-only", "always", "off"]);
const REASONING = new Set(["low", "medium", "high"]);

export function restrictDir(dir) {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existed) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows may ignore POSIX modes.
  }
}

export function restrictFile(file) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows may ignore POSIX modes.
  }
}

function sleepMs(ms) {
  const lock = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(lock, 0, 0, ms);
}

export function renameWithRetry(tmp, file) {
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastError = err;
      if (err.code !== "EPERM" && err.code !== "EBUSY" && err.code !== "EEXIST") throw err;
      sleepMs(20 * (attempt + 1));
    }
  }
  throw lastError;
}

export function atomicWriteFile(file, contents, { mode = 0o600 } = {}) {
  // Write through a symlink so the link survives and its target receives the change.
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) file = fs.realpathSync(file);
    else if (stat.nlink > 1) {
      // Rename would split the hard link, so write through the existing inode.
      fs.writeFileSync(file, contents, { encoding: "utf8", mode });
      restrictFile(file);
      return;
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const dir = path.dirname(file);
  restrictDir(dir);
  const tmp = path.join(dir, `${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, contents, { encoding: "utf8", mode });
  try {
    renameWithRetry(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
  restrictFile(file);
}

export function atomicWriteJson(file, value) {
  atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function walkSecretKeys(value, trail = []) {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = walkSecretKeys(value[i], trail.concat(String(i)));
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== "apiKeyEnv" && SECRET_KEY_RE.test(key)) return trail.concat(key).join(".");
    const hit = walkSecretKeys(child, trail.concat(key));
    if (hit) return hit;
  }
  return null;
}

function nonNegative(value, label, { allowNull = false } = {}) {
  if (value === null || value === undefined || value === "") {
    if (allowNull) return null;
    throw new Error(`${label} must be a non-negative number`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a non-negative number`);
  return n;
}

export function writableProvidersPath(config) {
  const current = config?.runtime?.providersPath;
  if (current && path.basename(current) === "providers.json") return current;
  ensureHome();
  return path.join(stingyHome(), "providers.json");
}

export function sanitizeConfig(config) {
  return {
    tunnelActive: Boolean(config.runtime?.tunnel),
    configPath: writableProvidersPath(config),
    settings: { ...config.settings },
    profiles: JSON.parse(JSON.stringify(config.profiles || {})),
    providers: (config.providers || []).map((provider) => ({
      id: provider.id,
      dialect: provider.dialect,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv || "",
      ...(provider.apiKeyEnvs ? { apiKeyEnvs: provider.apiKeyEnvs.slice() } : {}),
      hasKey: Boolean(resolveApiKey(provider)),
      model: provider.model,
      enabled: provider.enabled !== false,
      isFree: Boolean(provider.isFree),
      rpmLimit: provider.rpmLimit ?? null,
      tpmLimit: provider.tpmLimit ?? null,
      rpdLimit: provider.rpdLimit ?? null,
      tpdLimit: provider.tpdLimit ?? null,
      supportsTools: Boolean(provider.supportsTools),
      supportsVision: Boolean(provider.supportsVision),
      mayLogOrTrain: Boolean(provider.mayLogOrTrain),
    })),
  };
}

export function applyConfig(live, next) {
  live.settings = next.settings;
  live.profiles = next.profiles;
  live.providers = next.providers;
  if (next.runtime?.providersPath) live.runtime.providersPath = next.runtime.providersPath;
  return live;
}

export function mergeEditableConfig(live, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("config payload must be an object");
  const secretPath = walkSecretKeys(payload);
  if (secretPath) throw new Error(`secret field is not allowed: ${secretPath}`);
  if (payload.settings != null) {
    if (typeof payload.settings !== "object" || Array.isArray(payload.settings)) {
      throw new Error("settings must be an object");
    }
    rejectUnsafeKeys(payload.settings, "settings");
  }

  const settings = { ...live.settings, ...(payload.settings || {}) };
  const liveSub = live.settings?.subscriptionPassthrough || {};
  const nextSub = plainObject(payload.settings?.subscriptionPassthrough, "settings.subscriptionPassthrough");
  settings.subscriptionPassthrough = normalizeSubscriptionPassthrough({
    ...liveSub,
    ...nextSub,
    offloadHints: { ...liveSub.offloadHints, ...plainObject(nextSub.offloadHints, "settings.subscriptionPassthrough.offloadHints") },
  });
  checkCompactionSettings(settings);
  checkLedgerSettings(settings);
  settings.cacheBoosters = normalizeCacheBoosters({
    ...live.settings?.cacheBoosters,
    ...plainObject(payload.settings?.cacheBoosters, "settings.cacheBoosters"),
  });
  settings.agentGuard = normalizeAgentGuard({
    ...live.settings?.agentGuard,
    ...plainObject(payload.settings?.agentGuard, "settings.agentGuard"),
  });
  settings.agentBudgets = mergeAgentBudgets(live.settings?.agentBudgets, payload.settings?.agentBudgets);
  settings.subagentLimits = mergeSubagentLimits(live.settings?.subagentLimits, payload.settings?.subagentLimits);
  settings.longChatWarning = nonNegative(settings.longChatWarning ?? DEFAULT_SETTINGS.longChatWarning, "settings.longChatWarning");
  settings.explainFirst ??= DEFAULT_SETTINGS.explainFirst;
  if (typeof settings.explainFirst !== "boolean") throw new Error("settings.explainFirst must be true or false");
  settings.askInChat ??= DEFAULT_SETTINGS.askInChat;
  if (typeof settings.askInChat !== "boolean") throw new Error("settings.askInChat must be true or false");
  settings.runtimes = normalizeRuntimes({
    ...live.settings?.runtimes,
    ...plainObject(payload.settings?.runtimes, "settings.runtimes"),
  });
  settings.cacheKeepWarm = normalizeCacheKeepWarm({
    ...live.settings?.cacheKeepWarm,
    ...plainObject(payload.settings?.cacheKeepWarm, "settings.cacheKeepWarm"),
  });
  settings.cacheAwareRouting = normalizeCacheAwareRouting({
    ...live.settings?.cacheAwareRouting,
    ...plainObject(payload.settings?.cacheAwareRouting, "settings.cacheAwareRouting"),
  });
  settings.auxOffload = normalizeAuxOffload({
    ...live.settings?.auxOffload,
    ...plainObject(payload.settings?.auxOffload, "settings.auxOffload"),
  });
  settings.laneCaps = normalizeLaneCaps({
    ...live.settings?.laneCaps,
    ...plainObject(payload.settings?.laneCaps, "settings.laneCaps"),
  });
  settings.cheapDigests = normalizeCheapDigests({
    ...live.settings?.cheapDigests,
    ...plainObject(payload.settings?.cheapDigests, "settings.cheapDigests"),
  });
  settings.computerUse = normalizeComputerUse({
    ...live.settings?.computerUse,
    ...plainObject(payload.settings?.computerUse, "settings.computerUse"),
  });
  if (!HISTORY_TRUNCATION.has(settings.historyTruncation)) {
    throw new Error('settings.historyTruncation must be "free-only", "always", or "off"');
  }
  settings.keepRecentToolMessages = nonNegative(settings.keepRecentToolMessages, "settings.keepRecentToolMessages");
  settings.olderToolMaxChars = nonNegative(settings.olderToolMaxChars, "settings.olderToolMaxChars");
  settings.singleToolMaxChars = nonNegative(settings.singleToolMaxChars, "settings.singleToolMaxChars");
  settings.loopThreshold = nonNegative(settings.loopThreshold, "settings.loopThreshold");
  if (!(settings.loopThreshold >= 1)) {
    throw new Error("settings.loopThreshold must be at least 1");
  }
  if (payload.settings && Object.prototype.hasOwnProperty.call(payload.settings, "redactSecretsOnFreeTiers")) {
    requireBoolean(payload.settings.redactSecretsOnFreeTiers, "settings.redactSecretsOnFreeTiers");
  }
  if (settings.redactSecretsOnFreeTiers != null && typeof settings.redactSecretsOnFreeTiers !== "boolean") {
    throw new Error("settings.redactSecretsOnFreeTiers must be a boolean");
  }
  settings.redactSecretsOnFreeTiers = settings.redactSecretsOnFreeTiers !== false;
  if (payload.settings && Object.prototype.hasOwnProperty.call(payload.settings, "safeTrailingRuntimeNote")) {
    requireBoolean(payload.settings.safeTrailingRuntimeNote, "settings.safeTrailingRuntimeNote");
  }
  if (settings.safeTrailingRuntimeNote != null && typeof settings.safeTrailingRuntimeNote !== "boolean") {
    throw new Error("settings.safeTrailingRuntimeNote must be a boolean");
  }
  settings.maxRequestCostUsd = nonNegative(settings.maxRequestCostUsd, "settings.maxRequestCostUsd", { allowNull: true });
  settings.imageCacheMaxEntries = nonNegative(settings.imageCacheMaxEntries ?? 500, "settings.imageCacheMaxEntries");
  settings.compactAtTokens = nonNegative(settings.compactAtTokens ?? 80000, "settings.compactAtTokens");
  settings.visionSidecarProfile = String(settings.visionSidecarProfile || "cheap-vision");
  if (payload.settings && Object.prototype.hasOwnProperty.call(payload.settings, "reconcileOpenRouterCosts")) {
    requireBoolean(payload.settings.reconcileOpenRouterCosts, "settings.reconcileOpenRouterCosts");
  }
  if (settings.reconcileOpenRouterCosts != null && typeof settings.reconcileOpenRouterCosts !== "boolean") {
    throw new Error("settings.reconcileOpenRouterCosts must be a boolean");
  }
  settings.reconcileOpenRouterCosts = settings.reconcileOpenRouterCosts !== false;
  if (payload.settings && Object.prototype.hasOwnProperty.call(payload.settings, "globalFreeTierMode")) {
    if (payload.settings.globalFreeTierMode == null || payload.settings.globalFreeTierMode === "") {
      throw new Error('settings.globalFreeTierMode must be "profile", "free-only", or "paid-only"');
    }
  }
  if (settings.globalFreeTierMode == null || settings.globalFreeTierMode === "") settings.globalFreeTierMode = "profile";
  if (!GLOBAL_FREE_TIER_MODES.has(settings.globalFreeTierMode)) {
    throw new Error('settings.globalFreeTierMode must be "profile", "free-only", or "paid-only"');
  }
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "allowFreeVisionSidecar")) {
    if (typeof payload.settings.allowFreeVisionSidecar !== "boolean") {
      throw new Error("settings.allowFreeVisionSidecar must be a boolean");
    }
  }
  settings.allowFreeVisionSidecar = settings.allowFreeVisionSidecar !== false;
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "allowFreeVisionSidecarOnPaidOnly")) {
    if (typeof payload.settings.allowFreeVisionSidecarOnPaidOnly !== "boolean") {
      throw new Error("settings.allowFreeVisionSidecarOnPaidOnly must be a boolean");
    }
  }
  settings.allowFreeVisionSidecarOnPaidOnly = settings.allowFreeVisionSidecarOnPaidOnly === true;
  if (settings.unknownModelBehavior == null || settings.unknownModelBehavior === "") settings.unknownModelBehavior = "error";
  if (!UNKNOWN_MODEL_BEHAVIORS.has(settings.unknownModelBehavior)) {
    throw new Error('settings.unknownModelBehavior must be "error" or "auto"');
  }
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "passthroughRouting") && typeof payload.settings.passthroughRouting !== "boolean") {
    throw new Error("settings.passthroughRouting must be a boolean");
  }
  settings.passthroughRouting = settings.passthroughRouting !== false;
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "passthroughCompression")) {
    if (!PASSTHROUGH_COMPRESSION.has(payload.settings.passthroughCompression)) {
      throw new Error('settings.passthroughCompression must be "off", "light", or "aggressive"');
    }
  }
  if (settings.passthroughCompression == null || settings.passthroughCompression === "") settings.passthroughCompression = "light";
  if (!PASSTHROUGH_COMPRESSION.has(settings.passthroughCompression)) {
    throw new Error('settings.passthroughCompression must be "off", "light", or "aggressive"');
  }
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "passthroughOutputStyle")) {
    if (!PASSTHROUGH_OUTPUT_STYLES.has(payload.settings.passthroughOutputStyle)) {
      throw new Error('settings.passthroughOutputStyle must be "off" or "terse"');
    }
  }
  if (settings.passthroughOutputStyle == null || settings.passthroughOutputStyle === "") settings.passthroughOutputStyle = "off";
  if (!PASSTHROUGH_OUTPUT_STYLES.has(settings.passthroughOutputStyle)) {
    throw new Error('settings.passthroughOutputStyle must be "off" or "terse"');
  }
  if (!["free-only", "milestone", "off"].includes(settings.memorySweep || "free-only")) {
    throw new Error('settings.memorySweep must be "free-only", "milestone", or "off"');
  }
  settings.memorySweep = settings.memorySweep || "free-only";
  if (settings.loopAllowlist != null && (!Array.isArray(settings.loopAllowlist) || settings.loopAllowlist.some((item) => typeof item !== "string"))) {
    throw new Error("settings.loopAllowlist must be an array of strings");
  }
  if (Object.prototype.hasOwnProperty.call(payload.settings || {}, "schemaMaxDescChars")) {
    settings.schemaMaxDescChars = payload.settings.schemaMaxDescChars == null || payload.settings.schemaMaxDescChars === ""
      ? null
      : nonNegative(payload.settings.schemaMaxDescChars, "settings.schemaMaxDescChars", { allowNull: true });
  }

  const incomingProviders = Array.isArray(payload.providers) ? payload.providers : live.providers;
  const byId = new Map(live.providers.map((provider) => [provider.id, provider]));
  const providers = incomingProviders.map((item) => {
    const current = byId.get(item?.id);
    if (!current) throw new Error(`unknown provider id: ${item?.id || ""}`);
    const next = { ...current };
    if (item.model != null) {
      const model = String(item.model).trim();
      if (!model) throw new Error(`provider ${item.id} needs a model`);
      next.model = model;
    }
    if (Object.prototype.hasOwnProperty.call(item, "enabled")) {
      next.enabled = requireBoolean(item.enabled, `provider ${item.id} enabled`);
    }
    if (Object.prototype.hasOwnProperty.call(item, "modelPrefixes")) {
      if (!Array.isArray(item.modelPrefixes) || item.modelPrefixes.some((prefix) => typeof prefix !== "string" || !prefix)) {
        throw new Error(`provider ${item.id} modelPrefixes must be an array of non-empty strings`);
      }
      next.modelPrefixes = item.modelPrefixes.slice();
    }
    if (Object.prototype.hasOwnProperty.call(item, "freeModels")) {
      if (!Array.isArray(item.freeModels) || item.freeModels.some((model) => typeof model !== "string" || !model)) {
        throw new Error(`provider ${item.id} freeModels must be an array of non-empty strings`);
      }
      next.freeModels = item.freeModels.slice();
    }
    if (Object.prototype.hasOwnProperty.call(item, "passthroughPrefixMap")) {
      next.passthroughPrefixMap = item.passthroughPrefixMap;
      validatePassthroughPrefixMap(next);
    }
    for (const field of ["rpmLimit", "tpmLimit", "rpdLimit", "tpdLimit"]) {
      if (Object.prototype.hasOwnProperty.call(item, field)) {
        next[field] = nonNegative(item[field], `provider ${item.id} ${field}`, { allowNull: true });
      }
    }
    return next;
  });
  for (const provider of live.providers) {
    if (!providers.some((item) => item.id === provider.id)) providers.push(provider);
  }

  const incomingProfiles = payload.profiles && typeof payload.profiles === "object" ? payload.profiles : live.profiles;
  if (!incomingProfiles.auto) throw new Error("profiles.auto is required");
  const ids = new Set(providers.map((provider) => provider.id));
  const profiles = {};
  for (const name of Object.getOwnPropertyNames(incomingProfiles)) {
    if (isUnsafeObjectKey(name)) throw new Error(`invalid profile id: ${name}`);
  }
  for (const [name, profile] of Object.entries(incomingProfiles)) {
    if (isUnsafeObjectKey(name) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(name)) throw new Error(`invalid profile id: ${name}`);
    const current = live.profiles[name] || {};
    const next = { ...current, ...profile };
    if (!COMPRESSION.has(next.compression || "off")) throw new Error(`profile ${name} has invalid compression`);
    next.compression = next.compression || "off";
    if (next.outputStyle == null || next.outputStyle === "") next.outputStyle = "off";
    if (!OUTPUT_STYLES.has(next.outputStyle)) throw new Error(`profile ${name} has invalid outputStyle`);
    next.dailyBudgetUsd = nonNegative(next.dailyBudgetUsd ?? live.runtime.dailyBudgetDefault, `profile ${name} dailyBudgetUsd`);
    if (Object.prototype.hasOwnProperty.call(next, "maxRequestCostUsd")) {
      next.maxRequestCostUsd = nonNegative(next.maxRequestCostUsd, `profile ${name} maxRequestCostUsd`, { allowNull: true });
    }
    if (next.requireVision != null) requireBoolean(next.requireVision, `profile ${name} requireVision`);
    next.requireVision = next.requireVision === true;
    if (next.excludeTrainingFree != null) requireBoolean(next.excludeTrainingFree, `profile ${name} excludeTrainingFree`);
    next.excludeTrainingFree = next.excludeTrainingFree === true;
    if (next.visionOffload == null || next.visionOffload === "") next.visionOffload = "off";
    if (!["off", "sidecar"].includes(next.visionOffload)) throw new Error(`profile ${name} has invalid visionOffload`);
    if (next.dynamicToolPruning == null || next.dynamicToolPruning === "") next.dynamicToolPruning = "off";
    if (!["off", "free-only"].includes(next.dynamicToolPruning)) throw new Error(`profile ${name} dynamicToolPruning must be "off" or "free-only"`);
    if (next.routingMode == null || next.routingMode === "") next.routingMode = "free-first";
    if (!ROUTING_MODES.has(next.routingMode)) {
      throw new Error(`profile ${name} routingMode must be "free-first", "free-only", or "paid-only"`);
    }
    for (const key of ["includeTools", "excludeTools"]) {
      if (next[key] != null && (!Array.isArray(next[key]) || next[key].some((item) => typeof item !== "string"))) {
        throw new Error(`profile ${name} ${key} must be an array of glob strings`);
      }
    }
    if (next.defaultReasoningEffort == null || next.defaultReasoningEffort === "" || next.defaultReasoningEffort === "none") {
      next.defaultReasoningEffort = null;
    } else if (!REASONING.has(next.defaultReasoningEffort)) {
      throw new Error(`profile ${name} has invalid defaultReasoningEffort`);
    }
    if (!Array.isArray(next.waterfall) || next.waterfall.length === 0) throw new Error(`profile ${name} needs a waterfall`);
    for (const id of next.waterfall) {
      if (!ids.has(id)) throw new Error(`profile ${name} references unknown provider ${id}`);
    }
    profiles[name] = next;
  }

  return validateConfig({ settings, profiles, providers });
}

function readProvidersFile(file) {
  let text;
  try {
    text = readUtf8File(file);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  return validateConfig(parseJsonText(text, "damaged providers.json"));
}

// Put back providers that reached the file after the dashboard loaded it, so a save
// from a stale dashboard cannot delete them or drop them from a waterfall.
function keepUnseenProviders(validated, disk, seenIds) {
  if (!disk) return;
  const unseen = disk.providers.filter((provider) => !seenIds.has(provider.id));
  if (!unseen.length) return;
  const unseenIds = new Set(unseen.map((provider) => provider.id));
  for (const provider of unseen) {
    if (!validated.providers.some((item) => item.id === provider.id)) validated.providers.push(provider);
  }
  for (const [name, diskProfile] of Object.entries(disk.profiles)) {
    const profile = validated.profiles[name];
    if (!profile || !Array.isArray(diskProfile.waterfall)) continue;
    diskProfile.waterfall.forEach((id, index) => {
      if (!unseenIds.has(id) || profile.waterfall.includes(id)) return;
      profile.waterfall.splice(Math.min(index, profile.waterfall.length), 0, id);
    });
  }
}

export function saveLiveConfig(live, payload) {
  const file = writableProvidersPath(live);
  const disk = readProvidersFile(file);
  const seenIds = new Set(live.providers.map((provider) => provider.id));
  const base = disk ? { ...disk, runtime: live.runtime } : live;
  const validated = mergeEditableConfig(base, payload);
  keepUnseenProviders(validated, disk, seenIds);
  validateConfig(validated);
  // The folder's file may have changed since the proxy started, for example after switching branches.
  if (live.runtime?.local) assertLocalKeysTrusted(validated.providers, file, live.cwd);
  const out = {
    settings: validated.settings,
    profiles: validated.profiles,
    providers: validated.providers,
  };
  atomicWriteJson(file, out);
  applyConfig(live, { ...validated, runtime: { providersPath: file } });
  return sanitizeConfig(live);
}

export function originOf(url) {
  try {
    return new URL(String(url || "")).origin;
  } catch {
    return "";
  }
}

export const keyNamesOf = (provider) => [provider?.apiKeyEnv, ...(Array.isArray(provider?.apiKeyEnvs) ? provider.apiKeyEnvs : [])].filter(Boolean);

function samePath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

// "NAME origin" for every key the shipped example or the user's home config already sends somewhere.
export function knownKeyDestinations() {
  const known = new Set();
  for (const source of [defaultExamplePath(), path.join(stingyHome(), "providers.json")]) {
    try {
      for (const provider of parseJsonText(readUtf8File(source), "").providers) {
        for (const name of keyNamesOf(provider)) known.add(`${name} ${originOf(provider.baseUrl)}`);
      }
    } catch {
      // A missing or damaged file vouches for nothing.
    }
  }
  return known;
}

// With --local, providers.json comes from the current folder, which may be somebody else's repo. A key that does not
// come from that folder's own .env may only go where the shipped example or the user's home config already sends it.
// `pending` names keys that are about to be saved. The folder's own .env does not vouch for those.
export function assertLocalKeysTrusted(providers, file, cwd = process.cwd(), pending = []) {
  const home = path.join(stingyHome(), "providers.json");
  if (!samePath(file, path.join(cwd, "providers.json")) || samePath(file, home)) return;
  const known = knownKeyDestinations();
  let own = {};
  try {
    own = parseEnv(readUtf8File(path.join(cwd, ".env")));
  } catch {
    // No .env in this folder.
  }
  for (const provider of Array.isArray(providers) ? providers : []) {
    for (const name of keyNamesOf(provider)) {
      const value = process.env[name];
      const origin = originOf(provider.baseUrl);
      const adding = pending.includes(name);
      if ((!value && !adding) || (!adding && Object.hasOwn(own, name) && own[name] === value) || known.has(`${name} ${origin}`)) continue;
      throw new Error(`Refusing to use ${file}: provider "${provider.id}" would send your ${name} to ${origin || "an invalid URL"}. If you trust this folder, put the key for that provider in ${path.join(cwd, ".env")}, or add the provider to ${home}.`);
    }
  }
}

export function loadConfig(options = {}) {
  const cwd = options.cwd || process.cwd();
  const local = Boolean(options.local);
  const env = loadDotEnv(cwd, local);
  const found = options.providersPath || firstExisting(providersCandidates(cwd, local));
  const file = found || (fs.existsSync(defaultExamplePath()) ? defaultExamplePath() : null);
  if (!file) throw new Error("No providers.json found. Run stingyroute init.");
  let text;
  try {
    text = readUtf8File(file);
  } catch (err) {
    throw new Error(`Cannot read providers.json: ${err.message}`);
  }
  const parsed = parseJsonText(text, "damaged providers.json");
  const zeroConfig = found ? null : { keys: detectProviderKeys() };
  if (zeroConfig?.keys.length) bootstrapFromEnv(parsed, zeroConfig.keys);
  const validated = validateConfig(parsed);
  if (local) assertLocalKeysTrusted(validated.providers, file, cwd);
  const runtime = {
    local,
    zeroConfig,
    port: num(options.port, envNumber("PORT", 8787)),
    host: options.host || process.env.HOST || "127.0.0.1",
    proxyApiKey: process.env.PROXY_API_KEY || "",
    dailyBudgetDefault: envNumber("DAILY_BUDGET_DEFAULT", 0.5),
    shadowBillInputPer1M: envNumber("SHADOW_BILL_INPUT_PER_1M", 0.5),
    shadowBillOutputPer1M: envNumber("SHADOW_BILL_OUTPUT_PER_1M", 2),
    blobSpilloverDir: process.env.BLOB_SPILLOVER_DIR || path.join(stingyHome(), "blobs"),
    alertWebhook: process.env.STINGYROUTE_ALERT_WEBHOOK || "",
    tunnel: Boolean(options.tunnel),
    maxBodyBytes: options.maxBodyBytes || 15 * 1024 * 1024,
    providersPath: file,
    envFile: env.file,
  };
  return { ...validated, runtime, cwd };
}

export function providerById(config, id) {
  return config.providers.find((p) => p.id === id) || null;
}

export function apiKeyFor(provider) {
  const primary = provider?.apiKeyEnv && process.env[provider.apiKeyEnv];
  if (primary) return primary;
  const extra = Array.isArray(provider?.apiKeyEnvs) ? provider.apiKeyEnvs.find((name) => process.env[name]) : "";
  return extra ? process.env[extra] : "";
}

// Every key this provider may send, pooled ones included.
export function apiKeysFor(provider) {
  const names = [provider?.apiKeyEnv, ...(Array.isArray(provider?.apiKeyEnvs) ? provider.apiKeyEnvs : [])];
  return names.map((name) => (name && process.env[name]) || "").filter(Boolean);
}

export function isLocalBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function resolveApiKey(provider) {
  const key = apiKeyFor(provider);
  if (key) return key;
  if (provider?.id === "ollama-local" || isLocalBaseUrl(provider?.baseUrl)) return "ollama";
  return "";
}

export function ensureHome() {
  restrictDir(stingyHome());
}

export function writeSecretFile(file, contents) {
  atomicWriteFile(file, contents, { mode: 0o600 });
}

const PROVIDER_KEY_ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const BLOCKED_KEY_ENV = new Set(["PATH", "NODE_OPTIONS", "HOST", "PORT", "PROXY_API_KEY"]);

export function writableEnvPath(config) {
  // A folder's own .env may be a tracked file, and a key in it counts as trust in that folder.
  if (config?.runtime?.envFile && !config.runtime.local) return config.runtime.envFile;
  ensureHome();
  return path.join(stingyHome(), ".env");
}

function envAssignmentName(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  const eq = line.indexOf("=");
  if (eq <= 0) return "";
  return line.slice(0, eq).trim();
}

function envNewline(text) {
  return String(text || "").includes("\r\n") ? "\r\n" : "\n";
}

export function upsertEnvAssignment(text, name, value) {
  const raw = String(text || "");
  const newline = envNewline(raw);
  const lines = raw.length ? raw.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let found = false;
  const next = lines.map((line) => {
    if (envAssignmentName(line) !== name) return line;
    found = true;
    return `${name}=${value}`;
  });
  if (!found) next.push(`${name}=${value}`);
  return `${next.join(newline)}${newline}`;
}

export function removeEnvAssignment(text, name) {
  const raw = String(text || "");
  if (!raw) return "";
  const newline = envNewline(raw);
  const lines = raw.split(/\r?\n/);
  const hadTrailing = lines.length && lines[lines.length - 1] === "";
  if (hadTrailing) lines.pop();
  const next = lines.filter((line) => envAssignmentName(line) !== name);
  if (!next.length) return "";
  return `${next.join(newline)}${newline}`;
}

export function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127 || code === 0x85 || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function allowedProviderKeyEnv(config, envVar) {
  if (!PROVIDER_KEY_ENV_RE.test(envVar) || BLOCKED_KEY_ENV.has(envVar)) return false;
  return (config.providers || []).some((provider) => provider.apiKeyEnv === envVar || provider.apiKeyEnvs?.includes(envVar));
}

// Where a key set on the dashboard goes. With --local, refuses one that the folder would send to an unknown host.
function keyFileFor(config, envVar, clearing) {
  const home = writableEnvPath(config);
  if (!config.runtime?.local) return home;
  const folder = path.join(config.cwd, ".env");
  const inFolder = !samePath(folder, home) && fs.existsSync(folder) && Boolean(parseEnv(readUtf8File(folder))[envVar]);
  if (clearing) return inFolder ? folder : home;
  try {
    assertLocalKeysTrusted(config.providers, config.runtime.providersPath, config.cwd, [envVar]);
  } catch (err) {
    throw keyWriteError(err.message);
  }
  if (inFolder) throw keyWriteError(`${envVar} is set in ${folder}, which overrides the home .env. Change it there.`);
  return home;
}

function keyWriteError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export function applyProviderApiKey(config, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw keyWriteError("Request body must be a JSON object");
  }
  const envVar = typeof payload.envVar === "string" ? payload.envVar : "";
  if (!allowedProviderKeyEnv(config, envVar)) {
    throw keyWriteError("envVar is not an allowed provider key");
  }
  const clearing = payload.action === "clear" || payload.value === "";
  let nextValue = "";
  if (!clearing) {
    if (typeof payload.value !== "string") throw keyWriteError("value must be a string");
    if (payload.value.includes("\n") || payload.value.includes("\r") || hasControlChars(payload.value)) {
      throw keyWriteError("value contains invalid characters");
    }
    nextValue = payload.value.trim();
    if (!nextValue) throw keyWriteError("value must be a non-empty string");
  }

  const file = keyFileFor(config, envVar, clearing);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const nextText = clearing ? removeEnvAssignment(current, envVar) : upsertEnvAssignment(current, envVar, nextValue);
  writeSecretFile(file, nextText);
  if (clearing) delete process.env[envVar];
  else process.env[envVar] = nextValue;
  if (config.runtime && !config.runtime.local) config.runtime.envFile = file;

  const provider = (config.providers || []).find((item) => item.apiKeyEnv === envVar || item.apiKeyEnvs?.includes(envVar)) || { apiKeyEnv: envVar };
  return { ok: true, envVar, hasKey: Boolean(resolveApiKey(provider)) };
}
