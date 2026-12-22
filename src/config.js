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
  safeTrailingRuntimeNote: false,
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

export function envCandidates(cwd = process.cwd()) {
  return [path.join(cwd, ".env"), path.join(stingyHome(), ".env")];
}

export function providersCandidates(cwd = process.cwd()) {
  return [path.join(cwd, "providers.json"), path.join(stingyHome(), "providers.json")];
}

export function loadDotEnv(cwd = process.cwd()) {
  const file = firstExisting(envCandidates(cwd));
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
  }
  return { settings, profiles: raw.profiles, providers: raw.providers };
}

export function loadConfig(options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = loadDotEnv(cwd);
  const file = options.providersPath || firstExisting(providersCandidates(cwd)) || (fs.existsSync(defaultExamplePath()) ? defaultExamplePath() : null);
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

export function ensureHome() {
  fs.mkdirSync(stingyHome(), { recursive: true });
}

export function writeSecretFile(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows may ignore POSIX modes.
  }
}
