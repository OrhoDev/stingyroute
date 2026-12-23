import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_SETTINGS = {
  redactSecretsOnFreeTiers: true,
  historyTruncation: "free-only",
  keepRecentToolMessages: 2,
  olderToolMaxChars: 600,
  singleToolMaxChars: 12000,
  loopThreshold: 3,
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
};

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

export function loadDotEnv(cwd = process.cwd(), local = false) {
  const file = firstExisting(envCandidates(cwd, local));
  if (!file) return { file: null, values: {} };
  const values = parseEnv(fs.readFileSync(file, "utf8"));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return { file, values };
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

export function validateConfig(raw) {
  if (!raw || typeof raw !== "object") throw new Error("providers.json must be an object");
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
  if (settings.loopAllowlist != null && (!Array.isArray(settings.loopAllowlist) || settings.loopAllowlist.some((item) => typeof item !== "string"))) {
    throw new Error("settings.loopAllowlist must be an array of strings");
  }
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
    if (!["openai", "gemini", "anthropic"].includes(provider.dialect)) {
      throw new Error(`provider ${provider.id} has invalid dialect`);
    }
    if (!provider.baseUrl || !provider.model) {
      throw new Error(`provider ${provider.id} needs baseUrl and model`);
    }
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
  }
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
  if (!payload || typeof payload !== "object") throw new Error("config payload must be an object");
  const secretPath = walkSecretKeys(payload);
  if (secretPath) throw new Error(`secret field is not allowed: ${secretPath}`);

  const settings = { ...live.settings, ...(payload.settings || {}) };
  if (!HISTORY_TRUNCATION.has(settings.historyTruncation)) {
    throw new Error('settings.historyTruncation must be "free-only", "always", or "off"');
  }
  settings.keepRecentToolMessages = nonNegative(settings.keepRecentToolMessages, "settings.keepRecentToolMessages");
  settings.olderToolMaxChars = nonNegative(settings.olderToolMaxChars, "settings.olderToolMaxChars");
  settings.singleToolMaxChars = nonNegative(settings.singleToolMaxChars, "settings.singleToolMaxChars");
  settings.loopThreshold = nonNegative(settings.loopThreshold, "settings.loopThreshold");
  settings.redactSecretsOnFreeTiers = Boolean(settings.redactSecretsOnFreeTiers);
  settings.maxRequestCostUsd = nonNegative(settings.maxRequestCostUsd, "settings.maxRequestCostUsd", { allowNull: true });
  settings.imageCacheMaxEntries = nonNegative(settings.imageCacheMaxEntries ?? 500, "settings.imageCacheMaxEntries");
  settings.compactAtTokens = nonNegative(settings.compactAtTokens ?? 80000, "settings.compactAtTokens");
  settings.visionSidecarProfile = String(settings.visionSidecarProfile || "cheap-vision");
  if (!["free-only", "milestone", "off"].includes(settings.memorySweep || "free-only")) {
    throw new Error('settings.memorySweep must be "free-only", "milestone", or "off"');
  }
  settings.memorySweep = settings.memorySweep || "free-only";
  if (settings.loopAllowlist != null && (!Array.isArray(settings.loopAllowlist) || settings.loopAllowlist.some((item) => typeof item !== "string"))) {
    throw new Error("settings.loopAllowlist must be an array of strings");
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
    if (item.enabled != null) next.enabled = Boolean(item.enabled);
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
  for (const [name, profile] of Object.entries(incomingProfiles)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(name)) throw new Error(`invalid profile id: ${name}`);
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
    next.requireVision = Boolean(next.requireVision);
    next.excludeTrainingFree = Boolean(next.excludeTrainingFree);
    if (next.visionOffload == null || next.visionOffload === "") next.visionOffload = "off";
    if (!["off", "sidecar"].includes(next.visionOffload)) throw new Error(`profile ${name} has invalid visionOffload`);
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

export function saveLiveConfig(live, payload) {
  const validated = mergeEditableConfig(live, payload);
  const file = writableProvidersPath(live);
  const disk = {
    settings: validated.settings,
    profiles: validated.profiles,
    providers: validated.providers,
  };
  atomicWriteJson(file, disk);
  applyConfig(live, { ...validated, runtime: { providersPath: file } });
  return sanitizeConfig(live);
}

export function loadConfig(options = {}) {
  const cwd = options.cwd || process.cwd();
  const local = Boolean(options.local);
  const env = loadDotEnv(cwd, local);
  const file = options.providersPath || firstExisting(providersCandidates(cwd, local)) || (fs.existsSync(defaultExamplePath()) ? defaultExamplePath() : null);
  if (!file) throw new Error("No providers.json found. Run stingyroute init.");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const validated = validateConfig(parsed);
  const runtime = {
    port: num(options.port, envNumber("PORT", 8787)),
    host: options.host || process.env.HOST || "127.0.0.1",
    proxyApiKey: process.env.PROXY_API_KEY || "",
    dailyBudgetDefault: envNumber("DAILY_BUDGET_DEFAULT", 0.5),
    shadowBillInputPer1M: envNumber("SHADOW_BILL_INPUT_PER_1M", 0.5),
    shadowBillOutputPer1M: envNumber("SHADOW_BILL_OUTPUT_PER_1M", 2),
    blobSpilloverDir: process.env.BLOB_SPILLOVER_DIR || path.join(stingyHome(), "blobs"),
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
  if (!provider?.apiKeyEnv) return "";
  return process.env[provider.apiKeyEnv] || "";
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
