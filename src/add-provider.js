import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  assertLocalKeysTrusted,
  atomicWriteJson,
  bootstrapFromEnv,
  defaultExamplePath,
  detectProviderKeys,
  ensureHome,
  hasControlChars,
  isLocalBaseUrl,
  knownKeyDestinations,
  loadDotEnv,
  originOf,
  parseEnv,
  providersCandidates,
  stingyHome,
  atomicWriteFile as writeAtomicFile,
} from "./config.js";
import { ping } from "./doctor.js";
import { joinUrl, readStream, requestUpstream } from "./adapters/http.js";

const DIALECTS = new Set(["openai", "gemini", "anthropic"]);
const DISPLAY_CAP = 30;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function firstExisting(candidates) {
  for (const file of candidates) {
    if (file && fs.existsSync(file)) return file;
  }
  return null;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text || "");
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/(x-api-key["\s:=]+)[^\s"',}]+/gi, "$1[redacted]")
    .replace(/(x-goog-api-key["\s:=]+)[^\s"',}]+/gi, "$1[redacted]");
}

export function slugify(value) {
  const slug = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "custom";
}

export function suggestEnvVar(baseUrl, id) {
  try {
    const host = new URL(baseUrl).hostname.replace(/^www\./, "").toLowerCase();
    if (isLocalBaseUrl(baseUrl)) return "LOCAL_API_KEY";
    const skip = new Set(["api", "www", "com", "ai", "io", "net", "org", "app", "dev", "co"]);
    const parts = host.split(".").filter((part) => part && !skip.has(part));
    const token = (parts[0] || id || "custom").replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase();
    return `${token || "CUSTOM"}_API_KEY`;
  } catch {
    return "CUSTOM_API_KEY";
  }
}

export function normalizeBaseUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) throw new Error("Base URL is required");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Base URL must be a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL must use http: or https:");
  }
  parsed.hash = "";
  parsed.search = "";
  const href = parsed.toString().replace(/\/+$/, "");
  return href;
}

export function warnPlainHttp(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === "http:" && !isLocalBaseUrl(baseUrl);
  } catch {
    return false;
  }
}

export function modelsUrl(baseUrl, dialect) {
  const base = normalizeBaseUrl(baseUrl);
  if (dialect === "anthropic") {
    if (/\/v1$/i.test(base)) return joinUrl(base, "models");
    return joinUrl(base, "v1/models");
  }
  return joinUrl(base, "models");
}

export function discoveryHeaders(dialect, apiKey) {
  const headers = { accept: "application/json" };
  if (dialect === "gemini") {
    if (apiKey) headers["x-goog-api-key"] = apiKey;
    return headers;
  }
  if (dialect === "anthropic") {
    if (apiKey) headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    return headers;
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function modelIdOf(item, dialect) {
  if (item == null) return "";
  if (typeof item === "string") return item;
  const raw = item.id || item.model || item.name || "";
  let id = String(raw || "");
  if (dialect === "gemini" && id.startsWith("models/")) id = id.slice("models/".length);
  return id;
}

function supportsGenerateContent(item) {
  const methods = item?.supportedGenerationMethods || item?.supported_generation_methods;
  if (!Array.isArray(methods) || methods.length === 0) return true;
  return methods.includes("generateContent");
}

function contextLengthOf(item) {
  const value =
    item?.context_length ??
    item?.context_window ??
    item?.max_input_tokens ??
    item?.inputTokenLimit ??
    item?.input_token_limit ??
    item?.max_context_length ??
    null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseModelsPayload(json, dialect = "openai") {
  const rows = asArray(json?.data).length
    ? asArray(json.data)
    : asArray(json?.models).length
      ? asArray(json.models)
      : Array.isArray(json)
        ? json
        : [];
  const models = [];
  const seen = new Set();
  for (const item of rows) {
    if (dialect === "gemini" && item && typeof item === "object" && !supportsGenerateContent(item)) continue;
    const id = modelIdOf(item, dialect);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ownedBy =
      (item && typeof item === "object" && (item.owned_by || item.ownedBy || item.publisher || item.display_name || item.displayName)) || "";
    models.push({
      id,
      ownedBy: ownedBy ? String(ownedBy) : "",
      contextLength: item && typeof item === "object" ? contextLengthOf(item) : null,
    });
  }
  return models;
}

export function filterModels(models, term) {
  const needle = String(term || "").trim().toLowerCase();
  if (!needle) return models.slice();
  return models.filter((model) => {
    const hay = `${model.id} ${model.ownedBy || ""}`.toLowerCase();
    return hay.includes(needle);
  });
}

async function fetchJson(url, headers, timeoutMs) {
  const { res } = await requestUpstream({ url, method: "GET", headers, timeoutMs });
  const text = await readStream(res);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.statusCode, text, json };
}

export async function discoverModels({ baseUrl, dialect = "openai", apiKey = "", timeoutMs = 30000 } = {}) {
  if (!DIALECTS.has(dialect)) throw new Error(`Unknown dialect: ${dialect}`);
  const headers = discoveryHeaders(dialect, apiKey);
  const models = [];
  let pageToken = "";
  let afterId = "";
  for (let page = 0; page < 20; page += 1) {
    let url = modelsUrl(baseUrl, dialect);
    const params = new URLSearchParams();
    if (dialect === "gemini" && pageToken) params.set("pageToken", pageToken);
    if (dialect === "anthropic" && afterId) params.set("after_id", afterId);
    const query = params.toString();
    if (query) url += `?${query}`;
    const result = await fetchJson(url, headers, timeoutMs);
    if (result.status < 200 || result.status >= 300) {
      const detail = redactSecrets(result.text.slice(0, 200), [apiKey]);
      return {
        ok: false,
        status: result.status,
        models: [],
        error: `HTTP ${result.status}${detail ? `: ${detail}` : ""}`,
      };
    }
    if (!result.json) {
      return { ok: false, status: result.status, models: [], error: "Model list was not valid JSON" };
    }
    models.push(...parseModelsPayload(result.json, dialect));
    if (dialect === "gemini" && result.json.nextPageToken) {
      pageToken = result.json.nextPageToken;
      continue;
    }
    if (dialect === "anthropic" && result.json.has_more && result.json.last_id) {
      afterId = result.json.last_id;
      continue;
    }
    break;
  }
  const unique = [];
  const seen = new Set();
  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    unique.push(model);
  }
  unique.sort((a, b) => a.id.localeCompare(b.id));
  return { ok: true, status: 200, models: unique, error: "" };
}

export function formatModelTable(models) {
  const idWidth = Math.max(8, ...models.map((m) => m.id.length), "MODEL ID".length);
  const ownerWidth = Math.max(8, ...models.map((m) => String(m.ownedBy || "").length), "OWNED_BY".length);
  const lines = [`${"MODEL ID".padEnd(idWidth)}  ${"OWNED_BY".padEnd(ownerWidth)}  CONTEXT`];
  for (const model of models) {
    const context = model.contextLength == null ? "" : String(model.contextLength);
    lines.push(`${model.id.padEnd(idWidth)}  ${String(model.ownedBy || "").padEnd(ownerWidth)}  ${context}`);
  }
  return lines.join("\n");
}

export function upsertEnvVar(text, name, value) {
  const raw = String(text || "");
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.length ? raw.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let found = false;
  const next = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = line.indexOf("=");
    if (eq <= 0) return line;
    const key = line.slice(0, eq).trim();
    if (key !== name) return line;
    found = true;
    return `${name}=${value}`;
  });
  if (!found) next.push(`${name}=${value}`);
  return `${next.join(newline)}${newline}`;
}

export function atomicWriteFile(file, contents, { secret = false } = {}) {
  writeAtomicFile(file, contents, { mode: secret ? 0o600 : 0o600 });
}

export function resolveConfigPaths(cwd = process.cwd(), local = false) {
  loadDotEnv(cwd, local);
  let providersPath = firstExisting(providersCandidates(cwd, local));
  if (!providersPath) {
    ensureHome();
    providersPath = path.join(stingyHome(), "providers.json");
    if (!fs.existsSync(providersPath) && fs.existsSync(defaultExamplePath())) {
      // Keep the providers a zero-config start was using.
      if (detectProviderKeys().length) atomicWriteJson(providersPath, bootstrapFromEnv(JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8"))));
      else fs.copyFileSync(defaultExamplePath(), providersPath);
    }
  }
  // A key for a folder's own providers.json belongs in that folder's .env. See assertLocalKeysTrusted.
  const envPath = path.join(path.dirname(providersPath), ".env");
  return { providersPath, envPath };
}

const GROQ_STRIP_FIELDS = ["logprobs", "logit_bias", "top_logprobs", "messages[].name"];

function isGroqBaseUrl(baseUrl) {
  try {
    const host = new URL(String(baseUrl || "")).hostname.replace(/^www\./, "").toLowerCase();
    return host === "groq.com" || host.endsWith(".groq.com");
  } catch {
    return /(?:^|[/.])groq\.com(?:[:/]|$)/i.test(String(baseUrl || ""));
  }
}

function defaultProviderFields(provider) {
  const dialect = provider.dialect;
  const geminiHost = /generativelanguage\.googleapis\.com/i.test(provider.baseUrl || "");
  return {
    resetUtcHour: 0,
    maxBodyBytes: null,
    maxOutputTokens: null,
    supportsSystemRole: true,
    supportsStreamOptions: dialect === "openai",
    stripStrictSchema: dialect === "gemini" || geminiHost,
    explicitCacheControl: dialect === "anthropic",
    stripFields: isGroqBaseUrl(provider.baseUrl) ? GROQ_STRIP_FIELDS.slice() : [],
    extraHeaders: {},
    extraBody: {},
    enabled: true,
    ...provider,
  };
}

export function insertIntoWaterfall(waterfall, providerId, position, providersById) {
  const next = (waterfall || []).filter((id) => id !== providerId);
  if (position === "top") {
    next.unshift(providerId);
    return next;
  }
  if (position === "before-paid") {
    const index = next.findIndex((id) => providersById.get(id)?.isFree === false);
    if (index === -1) next.push(providerId);
    else next.splice(index, 0, providerId);
    return next;
  }
  next.push(providerId);
  return next;
}

export function applyProviderToConfig(raw, provider, { profileNames = [], position = "end", overwrite = false } = {}) {
  if (!raw || typeof raw !== "object") throw new Error("providers.json must be an object");
  if (!Array.isArray(raw.providers)) throw new Error("providers.json must include a providers array");
  if (!raw.profiles || typeof raw.profiles !== "object") throw new Error("providers.json must include profiles");
  const existingIndex = raw.providers.findIndex((item) => item.id === provider.id);
  if (existingIndex !== -1 && !overwrite) {
    throw new Error(`Provider id "${provider.id}" already exists`);
  }
  const record = defaultProviderFields(provider);
  if ("apiKey" in record) delete record.apiKey;
  if (existingIndex === -1) raw.providers.push(record);
  else raw.providers[existingIndex] = { ...raw.providers[existingIndex], ...record };
  const byId = new Map(raw.providers.map((item) => [item.id, item]));
  for (const name of profileNames) {
    const profile = raw.profiles[name];
    if (!profile) throw new Error(`Unknown profile: ${name}`);
    if (!Array.isArray(profile.waterfall)) profile.waterfall = [];
    profile.waterfall = insertIntoWaterfall(profile.waterfall, provider.id, position, byId);
  }
  return raw;
}

export function saveProviderFiles({
  providersPath,
  envPath,
  provider,
  apiKey,
  apiKeyEnv,
  profileNames,
  position,
  overwrite,
}) {
  if (!providersPath) throw new Error("providers.json path is required");
  const keyText = apiKey == null ? "" : String(apiKey);
  if (keyText && hasControlChars(keyText)) {
    throw new Error("API key contains invalid control characters");
  }
  const raw = JSON.parse(fs.readFileSync(providersPath, "utf8"));
  applyProviderToConfig(raw, provider, { profileNames, position, overwrite });
  const serialized = `${JSON.stringify(raw, null, 2)}\n`;
  if (apiKey && serialized.includes(apiKey)) {
    throw new Error("Refusing to write an API key into providers.json");
  }
  const envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const nextEnv = apiKeyEnv ? upsertEnvVar(envText, apiKeyEnv, apiKey ?? "") : envText;
  atomicWriteFile(providersPath, serialized);
  if (apiKeyEnv) atomicWriteFile(envPath, nextEnv, { secret: true });
  return { providersPath, envPath, config: raw };
}

function yes(answer, fallback = false) {
  const value = String(answer || "").trim().toLowerCase();
  if (!value) return fallback;
  return value === "y" || value === "yes";
}

function parseOptionalNumber(answer) {
  const value = String(answer || "").trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got ${value}`);
  return n;
}

function parseCost(answer, fallback = 0) {
  const value = String(answer || "").trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Expected a non-negative cost, got ${value}`);
  return n;
}

async function defaultAsk(rl, question) {
  const answer = await rl.question(question);
  return String(answer || "").trim();
}

function printNumberedModels(models, log) {
  const shown = models.slice(0, DISPLAY_CAP);
  shown.forEach((model, index) => {
    const extra = [model.ownedBy, model.contextLength ? `ctx ${model.contextLength}` : ""].filter(Boolean).join(", ");
    log(`  ${String(index + 1).padStart(2, " ")}. ${model.id}${extra ? `  (${extra})` : ""}`);
  });
  if (models.length > DISPLAY_CAP) {
    log(`  … ${models.length - DISPLAY_CAP} more of ${models.length} total. Type a search filter to narrow.`);
  } else {
    log(`  ${models.length} model${models.length === 1 ? "" : "s"}`);
  }
}

async function chooseModel({ ask, log, models }) {
  let visible = models.slice();
  while (true) {
    printNumberedModels(visible, log);
    const answer = await ask("Pick a number, type a search filter, or enter a model id: ");
    if (!answer) continue;
    if (/^\d+$/.test(answer)) {
      const index = Number(answer) - 1;
      const shown = visible.slice(0, DISPLAY_CAP);
      if (index >= 0 && index < shown.length) return shown[index].id;
      log("That number is not in the current list.");
      continue;
    }
    const exact = visible.find((model) => model.id.toLowerCase() === answer.toLowerCase())
      || models.find((model) => model.id.toLowerCase() === answer.toLowerCase());
    if (exact) return exact.id;
    const filtered = filterModels(models, answer);
    if (filtered.length) {
      visible = filtered;
      log(`Filtered to ${filtered.length} model${filtered.length === 1 ? "" : "s"} matching "${answer}".`);
      continue;
    }
    const useManual = yes(await ask(`No models match "${answer}". Use "${answer}" as the model id? [Y/n]: `), true);
    if (useManual) return answer;
  }
}

export async function runAddWizard(options = {}) {
  const cwd = options.cwd || process.cwd();
  const log = options.log || ((line) => console.log(line));
  const error = options.error || ((line) => console.error(line));
  const pingFn = options.pingFn || ping;
  const discoverFn = options.discoverFn || discoverModels;
  let { providersPath, envPath } = options.providersPath
    ? { providersPath: options.providersPath, envPath: options.envPath }
    : resolveConfigPaths(cwd, Boolean(options.local));

  if (!fs.existsSync(providersPath)) {
    throw new Error("No providers.json found. Run stingyroute init.");
  }

  const rl = options.ask ? null : readline.createInterface({ input, output });
  const ask = options.ask || ((question) => defaultAsk(rl, question));

  try {
    log("StingyRoute add: custom provider wizard");
    log("API keys are saved ONLY in .env (mode 0600 on POSIX), never in providers.json.\n");

    let dialect = (await ask("Dialect [openai]: ")).toLowerCase() || "openai";
    while (!DIALECTS.has(dialect)) {
      dialect = ((await ask("Enter openai, gemini, or anthropic [openai]: ")) || "openai").toLowerCase();
    }

    let baseUrl = "";
    while (!baseUrl) {
      try {
        baseUrl = normalizeBaseUrl(await ask("Base URL: "));
        if (warnPlainHttp(baseUrl)) {
          log("Warning: plain http:// to a non-localhost host sends the API key unencrypted.");
        }
      } catch (err) {
        error(err.message);
        baseUrl = "";
      }
    }

    const suggestedEnv = suggestEnvVar(baseUrl);
    let apiKeyEnv = (await ask(`Env var name [${suggestedEnv}]: `)) || suggestedEnv;
    while (!ENV_NAME_RE.test(apiKeyEnv)) {
      apiKeyEnv = (await ask("Env var name must look like CEREBRAS_API_KEY: ")) || suggestedEnv;
    }

    if (options.local) {
      const origin = originOf(baseUrl);
      // The user just typed this host, so only the folder's other providers need checking.
      const others = JSON.parse(fs.readFileSync(providersPath, "utf8")).providers.filter((item) => originOf(item.baseUrl) !== origin);
      assertLocalKeysTrusted(others, providersPath, cwd, [apiKeyEnv]);
      // A key in the folder's .env counts as trust in that folder, so put it there only for a host nothing else vouches for.
      if (knownKeyDestinations().has(`${apiKeyEnv} ${origin}`)) envPath = path.join(stingyHome(), ".env");
    }

    const existingEnv = fs.existsSync(envPath) ? parseEnv(fs.readFileSync(envPath, "utf8")) : {};
    const existingKey = existingEnv[apiKeyEnv] || process.env[apiKeyEnv] || "";
    let apiKey = "";
    if (existingKey) {
      const reuse = yes(await ask(`${apiKeyEnv} is already set in .env. Reuse it? [Y/n]: `), true);
      apiKey = reuse ? existingKey : await ask("API key (blank for local Ollama/LM Studio): ");
    } else {
      apiKey = await ask("API key (blank for local Ollama/LM Studio): ");
    }
    log(`The key will be stored only as ${apiKeyEnv} in ${envPath}.`);

    let model = "";
    const search = yes(await ask("Search for models automatically? [Y/n]: "), true);
    if (search) {
      log(`Fetching models from ${modelsUrl(baseUrl, dialect)} …`);
      const discovered = await discoverFn({ baseUrl, dialect, apiKey });
      if (discovered.ok && discovered.models.length) {
        model = await chooseModel({ ask, log, models: discovered.models });
      } else {
        const reason = discovered.ok ? "the host returned no models" : discovered.error;
        log(`Could not list models (${reason}). Enter a model id manually.`);
        model = await ask("Model id: ");
      }
    } else {
      model = await ask("Model id: ");
    }
    while (!model) model = await ask("Model id is required: ");

    const defaultId = slugify(`${new URL(baseUrl).hostname.replace(/^www\./, "")}-${model}`);
    let id = slugify((await ask(`Provider id [${defaultId}]: `)) || defaultId);
    const current = JSON.parse(fs.readFileSync(providersPath, "utf8"));
    let overwrite = false;
    if (current.providers?.some((item) => item.id === id)) {
      overwrite = yes(await ask(`Provider "${id}" already exists. Overwrite it? [y/N]: `), false);
      if (!overwrite) {
        id = slugify(await ask("New provider id: "));
        while (!id || current.providers.some((item) => item.id === id)) {
          id = slugify(await ask("That id is taken or empty. New provider id: "));
        }
      }
    }

    const isFree = yes(await ask("Free tier? [y/N]: "), false);
    let inputCostPer1M = 0;
    let cachedInputCostPer1M = 0;
    let outputCostPer1M = 0;
    if (!isFree) {
      inputCostPer1M = parseCost(await ask("inputCostPer1M [0]: "), 0);
      cachedInputCostPer1M = parseCost(await ask("cachedInputCostPer1M [0]: "), 0);
      outputCostPer1M = parseCost(await ask("outputCostPer1M [0]: "), 0);
    }
    const mayLogOrTrain = yes(await ask("May log or train on prompts? [y/N]: "), false);
    const supportsTools = yes(await ask("Supports tools? [Y/n]: "), true);
    const supportsVision = yes(await ask("Supports vision? [y/N]: "), false);
    const rpmLimit = parseOptionalNumber(await ask("rpmLimit (blank = none): "));
    const tpmLimit = parseOptionalNumber(await ask("tpmLimit (blank = none): "));
    const rpdLimit = parseOptionalNumber(await ask("rpdLimit (blank = none): "));
    const tpdLimit = parseOptionalNumber(await ask("tpdLimit (blank = none): "));

    const profileNames = Object.keys(current.profiles || {});
    log(`Profiles: ${profileNames.join(", ") || "(none)"}`);
    const chosenProfiles = (await ask("Insert into waterfalls (comma-separated, blank = none): "))
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    for (const name of chosenProfiles) {
      if (!current.profiles?.[name]) throw new Error(`Unknown profile: ${name}`);
    }
    let position = "end";
    if (chosenProfiles.length) {
      const rawPos = ((await ask("Position [top / before paid / end]: ")) || "end").toLowerCase();
      if (rawPos === "top") position = "top";
      else if (rawPos === "before paid" || rawPos === "before-paid" || rawPos === "paid") position = "before-paid";
      else position = "end";
    }

    const provider = {
      id,
      dialect,
      baseUrl,
      apiKeyEnv,
      model,
      isFree,
      mayLogOrTrain,
      tpmLimit,
      rpmLimit,
      tpdLimit,
      rpdLimit,
      inputCostPer1M,
      cachedInputCostPer1M,
      outputCostPer1M,
      supportsTools,
      supportsVision,
    };

    const smoke = yes(await ask("Run a 1-token smoke test before saving? [Y/n]: "), true);
    if (smoke) {
      const previous = process.env[apiKeyEnv];
      if (apiKey) process.env[apiKeyEnv] = apiKey;
      else delete process.env[apiKeyEnv];
      try {
        const result = await pingFn(defaultProviderFields(provider), 15000);
        if (result.ok) log(`Smoke test PASS ${result.ms}ms ${result.detail}`);
        else {
          error(`Smoke test FAIL ${result.detail}`);
          const action = ((await ask("Save anyway, retry after edits, or abort? [save/retry/abort]: ")) || "save").toLowerCase();
          if (action.startsWith("a")) throw new Error("Aborted before saving");
          if (action.startsWith("r")) {
            model = (await ask(`Model id [${model}]: `)) || model;
            provider.model = model;
            const retry = await pingFn(defaultProviderFields(provider), 15000);
            if (retry.ok) log(`Smoke test PASS ${retry.ms}ms ${retry.detail}`);
            else {
              error(`Smoke test FAIL ${retry.detail}`);
              if (!yes(await ask("Still save? [y/N]: "), false)) throw new Error("Aborted before saving");
            }
          }
        }
      } finally {
        if (previous === undefined) delete process.env[apiKeyEnv];
        else process.env[apiKeyEnv] = previous;
      }
    }

    const saved = saveProviderFiles({
      providersPath,
      envPath,
      provider,
      apiKey,
      apiKeyEnv,
      profileNames: chosenProfiles,
      position,
      overwrite,
    });
    log(`Wrote ${saved.envPath}`);
    log(`Wrote ${saved.providersPath}`);
    log("Restart stingyroute start so the running proxy picks up the new provider.");
    return saved;
  } finally {
    if (rl) rl.close();
  }
}

export async function runModelsCommand({
  target,
  search = "",
  dialect = "",
  cwd = process.cwd(),
  local = false,
  log = (line) => console.log(line),
  discoverFn = discoverModels,
} = {}) {
  if (!target) throw new Error("Usage: stingyroute models <providerId-or-baseUrl> [--search <term>] [--dialect openai|gemini|anthropic]");
  loadDotEnv(cwd, local);
  let baseUrl = "";
  let resolvedDialect = dialect || "openai";
  let apiKey = process.env.API_KEY || "";
  let label = target;

  const looksLikeUrl = /^https?:\/\//i.test(target);
  if (!looksLikeUrl) {
    const providersPath = firstExisting(providersCandidates(cwd, local));
    if (!providersPath) throw new Error("No providers.json found. Run stingyroute init.");
    const raw = JSON.parse(fs.readFileSync(providersPath, "utf8"));
    const provider = (raw.providers || []).find((item) => item.id === target);
    if (!provider) throw new Error(`Unknown provider id: ${target}`);
    if (local) assertLocalKeysTrusted([provider], providersPath, cwd);
    baseUrl = provider.baseUrl;
    resolvedDialect = dialect || provider.dialect || "openai";
    apiKey = (provider.apiKeyEnv && process.env[provider.apiKeyEnv]) || "";
    label = provider.id;
  } else {
    baseUrl = normalizeBaseUrl(target);
    if (dialect && !DIALECTS.has(dialect)) throw new Error(`Unknown dialect: ${dialect}`);
  }

  if (!DIALECTS.has(resolvedDialect)) throw new Error(`Unknown dialect: ${resolvedDialect}`);
  const discovered = await discoverFn({ baseUrl, dialect: resolvedDialect, apiKey });
  if (!discovered.ok) throw new Error(discovered.error || "Model discovery failed");
  const models = filterModels(discovered.models, search);
  log(`Models for ${label} (${resolvedDialect})`);
  if (!models.length) {
    log(search ? `No models match "${search}".` : "No models returned.");
    return models;
  }
  log(formatModelTable(models));
  log(`${models.length} model${models.length === 1 ? "" : "s"}`);
  return models;
}
