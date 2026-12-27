// "stingyroute connect": gets the free providers working with as little copying of keys as possible.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline/promises";
import { spawn } from "node:child_process";
import { Writable } from "node:stream";
import { isOpenRouterUrl, readStream, requestUpstream } from "./adapters/http.js";
import { atomicWriteFile, discoverModels, upsertEnvVar } from "./add-provider.js";
import {
  apiKeyFor, assertLocalKeysTrusted, atomicWriteJson, bootstrapFromEnv, defaultExamplePath, detectProviderKeys, ensureHome,
  freshInstallProfiles, hasControlChars, isLocalBaseUrl, keyNamesOf, loadDotEnv, providersCandidates, stingyHome, validateConfig,
} from "./config.js";
import { findProgram } from "./find-binary.js";
import path from "node:path";

const OPENROUTER_AUTH = "https://openrouter.ai/auth";
const OPENROUTER_EXCHANGE = "https://openrouter.ai/api/v1/auth/keys";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const PROFILES = ["auto", "free"];
const PRINTABLE = /^[\x21-\x7e]+$/;

export const CONNECT_TARGETS = {
  ollama: { id: "ollama-local", label: "Ollama" },
  openrouter: { id: "openrouter-free", label: "OpenRouter", keyPage: "https://openrouter.ai/settings/keys" },
  gemini: { id: "gemini-free", label: "Gemini", keyPage: "https://aistudio.google.com/apikey" },
  groq: { id: "groq-free", label: "Groq", keyPage: "https://console.groq.com/keys" },
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const shipped = (id) => readJson(defaultExamplePath()).providers.find((provider) => provider.id === id);

// `env` is what the browser inherits. Pass the environment as it was before any .env was loaded.
export function openBrowser(url, env = process.env, platform = process.platform) {
  // No shell: the URL holds "&", which cmd.exe would treat as a command separator.
  const [name, args] = platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : [platform === "darwin" ? "open" : "xdg-open", [url]];
  const program = findProgram(name, env);
  if (!program) return false;
  const child = spawn(program, args, { detached: true, stdio: "ignore", shell: false, env });
  child.on("error", () => {});
  child.unref();
  return true;
}

// Over SSH or in a container, a browser cannot reach a callback server on this machine.
export function isHeadless(env = process.env, platform = process.platform) {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME;
}

// Waits for OpenRouter to send the browser back to a one-off local server, and returns the code.
async function codeFromCallback({ authUrl, open, log, timeoutMs, signal }) {
  const callbackPath = `/callback/${crypto.randomBytes(16).toString("hex")}`;
  let finish;
  const received = new Promise((resolve) => { finish = resolve; });
  const server = http.createServer((req, res) => {
    let url = null;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      // Anything on this machine can send a malformed request.
    }
    const params = url?.pathname === callbackPath ? url.searchParams : null;
    const code = params?.get("code");
    const denied = !code && Boolean(params?.has("error"));
    const known = Boolean(code) || denied;
    // "close" also fires when the browser goes away before it has read the reply.
    if (known) res.on("close", () => finish(code || null));
    res.writeHead(known ? 200 : url ? 404 : 400, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(known ? "StingyRoute got the response. You can close this tab and return to the terminal." : "Not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  let timer;
  let onAbort;
  try {
    const url = authUrl({ callback_url: `http://localhost:${server.address().port}${callbackPath}` });
    log(`Approve StingyRoute in your browser. If it did not open, visit:\n${url}`);
    open(url);
    const code = await Promise.race([
      received,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for the OpenRouter login")), timeoutMs);
        onAbort = () => reject(new Error("Cancelled"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (!code) throw new Error("The OpenRouter login was not approved");
    return code;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections();
  }
}

// OpenRouter's OAuth PKCE flow. With `askCode` there is no callback: OpenRouter shows a code for the user to paste.
export async function openRouterLogin({
  open = openBrowser, fetchFn = fetch, log = console.log, timeoutMs = LOGIN_TIMEOUT_MS, askCode = null, signal,
} = {}) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const authUrl = (extra) => `${OPENROUTER_AUTH}?${new URLSearchParams({ ...extra, code_challenge: challenge, code_challenge_method: "S256" })}`;
  let code;
  if (askCode) {
    log(`Open this page in any browser and approve StingyRoute:\n${authUrl({ key_label: "StingyRoute" })}`);
    code = (await askCode("Paste the code it shows (hidden): ")).trim();
    if (!PRINTABLE.test(code)) throw new Error("No login code was entered");
  } else {
    code = await codeFromCallback({ authUrl, open, log, timeoutMs, signal });
  }
  const response = await fetchFn(OPENROUTER_EXCHANGE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`OpenRouter did not issue a key (HTTP ${response.status})`);
  const { key } = await response.json();
  if (typeof key !== "string" || !PRINTABLE.test(key)) throw new Error("OpenRouter did not return a key");
  return key;
}

// The providers.json this run edits, without creating one.
function loadTarget(cwd, local) {
  const existing = providersCandidates(cwd, local).find((file) => fs.existsSync(file));
  if (existing) return { file: existing, raw: readJson(existing), created: false };
  const raw = freshInstallProfiles(readJson(defaultExamplePath()));
  // Keep what a zero-config start was using. With no keys at all, start free-only so no paid provider can be used.
  const keys = detectProviderKeys();
  bootstrapFromEnv(raw, keys);
  if (!keys.length) raw.settings.globalFreeTierMode = "free-only";
  return { file: path.join(stingyHome(), "providers.json"), raw, created: true };
}

function sameServer(a, b) {
  const left = new URL(a);
  const right = new URL(b);
  if (left.origin === right.origin) return true;
  return isLocalBaseUrl(a) && isLocalBaseUrl(b) && left.protocol === right.protocol && left.port === right.port;
}

// A key or a provider must not be tied to a host that a folder's providers.json chose.
function checkHost(provider, file) {
  const expected = shipped(provider.id);
  if (!sameServer(provider.baseUrl, expected.baseUrl) || provider.apiKeyEnv !== expected.apiKeyEnv) {
    throw new Error(`${file} changes where "${provider.id}" sends its key, so connect will not touch it.`);
  }
}

// OpenRouter bills by model, so there a provider marked free is only free if everything it may ask for is.
function checkFreeModels(provider, file) {
  if (provider.isFree !== true || !isOpenRouterUrl(provider.baseUrl)) return;
  const extra = provider.extraBody || {};
  const models = [provider.model, extra.model, provider.freeModels, extra.models].flat().filter((model) => model != null);
  const paid = models.find((model) => model !== "openrouter/free" && (!String(model).endsWith(":free") || /:online(?=:|$)/i.test(model)));
  if (paid === undefined && !extra.plugins) return;
  throw new Error(`${file} marks "${provider.id}" as free, but it uses ${paid === undefined ? "plugins" : JSON.stringify(paid)}, which OpenRouter bills. Correct that, then run connect again.`);
}

// Enables one provider in the loaded config and puts it in the free profiles. Throws if the result would not be safe or
// would not load. Returns the provider and the paid providers it turned off.
function applyProvider(target, id, cwd, { newKey = false, model, supportsTools } = {}) {
  const { raw, file } = target;
  if (!Array.isArray(raw?.providers)) throw new Error(`${file} has no providers array`);
  let provider = raw.providers.find((item) => item?.id === id);
  if (provider) checkHost(provider, file);
  else {
    provider = shipped(id);
    raw.providers.push(provider);
  }
  const keyName = provider.apiKeyEnv;
  const sharing = raw.providers.filter((item) => keyNamesOf(item).includes(keyName));
  for (const item of sharing) checkFreeModels(item, file);
  if (newKey) assertLocalKeysTrusted(raw.providers, file, cwd, [keyName]);
  provider.enabled = true;
  if (model) provider.model = model;
  if (typeof supportsTools === "boolean") provider.supportsTools = supportsTools;
  // A paid provider left enabled without a key would start billing as soon as this key is saved.
  const turnedOff = newKey ? sharing.filter((item) => item.isFree !== true && item.enabled !== false && !apiKeyFor(item)) : [];
  for (const item of turnedOff) item.enabled = false;
  for (const name of PROFILES) {
    const waterfall = raw.profiles?.[name]?.waterfall;
    if (!Array.isArray(waterfall) || waterfall.includes(id)) continue;
    const paid = waterfall.findIndex((other) => raw.providers.find((item) => item.id === other)?.isFree === false);
    waterfall.splice(paid < 0 ? waterfall.length : paid, 0, id);
  }
  validateConfig(structuredClone(raw));
  return { provider, turnedOff: turnedOff.map((item) => item.id) };
}

// Reads providers.json again, so an edit made while the user was logging in is kept. The key always goes to the home
// .env: a folder's own .env could be a tracked file or a link, and a key in it counts as trust in that folder.
function saveProvider(cwd, local, id, { key, ...change } = {}) {
  const target = loadTarget(cwd, local);
  const { provider, turnedOff } = applyProvider(target, id, cwd, { ...change, newKey: Boolean(key) });
  const before = target.created ? null : fs.readFileSync(target.file, "utf8");
  if (target.created || key) ensureHome();
  atomicWriteJson(target.file, target.raw);
  if (!key) return { turnedOff };
  try {
    const envPath = path.join(stingyHome(), ".env");
    const text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    atomicWriteFile(envPath, upsertEnvVar(text, provider.apiKeyEnv, key), { secret: true });
  } catch (err) {
    if (before === null) fs.rmSync(target.file, { force: true });
    else atomicWriteFile(target.file, before);
    throw err;
  }
  return { turnedOff };
}

// What Ollama says a model can do, or null when it does not say.
async function showOllamaModel(baseUrl, model) {
  const { res } = await requestUpstream({
    url: `${new URL(baseUrl).origin}/api/show`, headers: { "content-type": "application/json" }, body: { model }, timeoutMs: 3000,
  });
  const text = await readStream(res);
  return res.statusCode === 200 ? JSON.parse(text) : null;
}

const NOT_CHAT = /embed|minilm|rerank|(?:^|[/_-])(?:bge|gte|e5)(?:[-:]|$)/i;
const CLOUD = /[:-]cloud$/i;

// The configured model if it is installed, else an installed chat model, preferably one that can call tools.
async function ollamaModel(baseUrl, configured, discoverFn, showFn) {
  const found = await discoverFn({ baseUrl, timeoutMs: 1500 }).catch(() => null);
  if (!found?.ok) return null;
  const ids = found.models.map((model) => model.id).filter((id) => !hasControlChars(id));
  const describe = async (id) => {
    const info = await showFn(baseUrl, id).catch(() => null);
    const can = Array.isArray(info?.capabilities) ? info.capabilities : null;
    return { model: id, supportsTools: can ? can.includes("tools") : undefined, chat: can ? can.includes("completion") : true, cloud: Boolean(info?.remote_host) };
  };
  const own = [configured, `${configured}:latest`].find((id) => ids.includes(id));
  if (own && !NOT_CHAT.test(own)) {
    const info = await describe(own);
    if (info.chat) return info;
  }
  let first = null;
  for (const id of ids.filter((item) => item !== own && !NOT_CHAT.test(item) && !CLOUD.test(item))) {
    const info = await describe(id);
    if (!info.chat || info.cloud) continue;
    if (info.supportsTools) return info;
    first ||= info;
  }
  return first;
}

// Prompts on the terminal. A secret answer is not echoed, and there is no history to bring it back with the Up key.
// `signal` aborts on Ctrl+C or when the input ends.
export function terminalPrompts(input = process.stdin, output = process.stdout) {
  let muted = false;
  const controller = new AbortController();
  const { signal } = controller;
  const sink = new Writable({ write(chunk, encoding, done) { if (!muted) output.write(chunk, encoding); done(); } });
  const rl = readline.createInterface({ input, output: sink, terminal: Boolean(input.isTTY), historySize: 0 });
  rl.on("SIGINT", () => rl.close());
  rl.on("close", () => controller.abort());
  const question = (text) => rl.question(text, { signal }).catch((err) => {
    throw signal.aborted ? new Error("Cancelled") : err;
  });
  return {
    signal,
    ask: question,
    async askSecret(text) {
      const answer = question(text);
      muted = true;
      try {
        return await answer;
      } finally {
        muted = false;
        output.write("\n");
      }
    },
    close: () => rl.close(),
  };
}

export async function runConnect({
  target, cwd = process.cwd(), local = false, log = console.log, prompts,
  discoverFn = discoverModels, showFn = showOllamaModel, loginFn = openRouterLogin, open, headless,
} = {}) {
  if (target && !Object.hasOwn(CONNECT_TARGETS, target)) {
    throw new Error(`Usage: stingyroute connect [${Object.keys(CONNECT_TARGETS).join("|")}]`);
  }
  // Taken before .env is loaded, so nothing in that file reaches the browser.
  const browserEnv = { ...process.env };
  open ||= (url) => openBrowser(url, browserEnv);
  headless ??= isHeadless(browserEnv);
  loadDotEnv(cwd, local);
  const io = prompts || (process.stdin.isTTY ? terminalPrompts() : null);
  const connected = [];

  async function ollama() {
    const { provider } = applyProvider(loadTarget(cwd, local), "ollama-local", cwd);
    const found = await ollamaModel(provider.baseUrl, provider.model, discoverFn, showFn);
    if (!found) return log("Ollama: not running, or no local chat model pulled. Skipped.");
    saveProvider(cwd, local, "ollama-local", found);
    log(`Ollama: connected, using ${found.model}. No key needed.`);
    if (found.supportsTools === false) log(`${found.model} cannot call tools, so coding agents need another model or provider.`);
    connected.push("ollama");
  }

  async function login() {
    if (headless && !io) throw new Error("this machine has no browser, so run connect in an interactive terminal to paste the login code");
    return loginFn({ log, open, signal: io?.signal, askCode: headless ? io.askSecret : null });
  }

  async function withKey(name) {
    const { id, label, keyPage } = CONNECT_TARGETS[name];
    // Find any problem with the config now, not after a key has been issued.
    const current = shipped(id).apiKeyEnv;
    const existing = process.env[current];
    const { provider } = applyProvider(loadTarget(cwd, local), id, cwd, { newKey: !existing });
    if (existing) {
      saveProvider(cwd, local, id);
      log(`${label}: using the ${current} you already have.`);
      return connected.push(name);
    }
    // The browser login needs no typing when it was asked for by name.
    if (!io && !(name === "openrouter" && target)) {
      const hint = process.platform === "win32" ? " In Git Bash, use PowerShell or start the command with winpty." : "";
      return log(`${label}: run this in an interactive terminal to add a key.${hint}`);
    }
    const yes = target || !/^n/i.test((await io.ask(`Connect ${label}? [Y/n] `)).trim());
    if (!yes) return;
    let key;
    if (name === "openrouter") {
      key = await login();
    } else {
      log(`Create a free ${label} key at ${keyPage}`);
      if (!headless) open(keyPage);
      key = (await io.askSecret(`Paste your ${label} key (hidden, blank to skip): `)).trim();
      if (!key) return;
      if (!PRINTABLE.test(key)) return log(`${label}: that does not look like a key. Nothing saved.`);
      const check = await discoverFn({ baseUrl: provider.baseUrl, apiKey: key, timeoutMs: 15_000 }).catch((err) => ({ ok: false, status: 0, error: err.message }));
      if (!check.ok) return log(`${label}: the key check failed (${check.status ? `HTTP ${check.status}` : "no connection"}). Nothing saved.`);
    }
    let turnedOff;
    try {
      ({ turnedOff } = saveProvider(cwd, local, id, { key }));
    } catch (err) {
      const revoke = name === "openrouter" ? ` OpenRouter did issue a key. Delete it at ${keyPage}, then try again.` : "";
      throw new Error(`the key could not be saved: ${err.message}.${revoke}`);
    }
    process.env[current] = key;
    log(`${label}: connected. Key saved as ${current} in ${path.join(stingyHome(), ".env")}.`);
    for (const paid of turnedOff) log(`${paid} is a paid provider that would have used this key, so it was turned off. Enable it on the dashboard if you want it.`);
    if (name === "groq") log("Groq's free tier allows 8,000 tokens a minute, which is less than most coding-agent requests. Connect another provider too.");
    connected.push(name);
  }

  try {
    for (const name of target ? [target] : Object.keys(CONNECT_TARGETS)) {
      try {
        await (name === "ollama" ? ollama() : withKey(name));
      } catch (err) {
        if (io?.signal?.aborted) throw new Error("Cancelled");
        const message = `${CONNECT_TARGETS[name].label}: ${err.message}`;
        if (target) throw new Error(message);
        log(message);
      }
    }
  } finally {
    if (!prompts) io?.close();
  }

  if (!connected.length) {
    log("Nothing was connected.");
    return { connected };
  }
  const { file, raw } = loadTarget(cwd, local);
  const mode = raw.settings?.globalFreeTierMode;
  log(`\nSaved ${file}. Restart StingyRoute if it is already running.`);
  log("Free cloud tiers may log or train on your prompts.");
  if (mode === "free-only") log("Mode is free-only, so StingyRoute will not use a paid provider.");
  if (mode === "paid-only") log("Mode is paid-only, so StingyRoute will not use these free providers. Change the mode on the dashboard to use them.");
  if (connected.some((name) => name === "gemini" || name === "groq")) {
    log("Google and Groq bill keys from accounts with billing turned on. Use a key without billing to stay free.");
  }
  return { connected };
}
