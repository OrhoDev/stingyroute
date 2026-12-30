import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadConfig, detectProviderKeys, resolveApiKey, stingyHome, ensureHome, zeroConfigNotice, enableSubscriptionPassthrough } from "./config.js";
import { effectiveRoutingMode, isForwardedModelFree, resolveRoute } from "./router.js";
import { claudeSubEnabled } from "./passthrough-claude.js";
import { codexSubEnabled } from "./passthrough-codex.js";
import { findBinary, missingInWsl } from "./find-binary.js";
import { SELF, codexUsesChatgpt } from "./setup-cli.js";

export { findBinary };

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stingyroute.js");
const TOOLS = new Set(["claude", "codex"]);
const PROBE_TIMEOUT_MS = 700;
const START_TIMEOUT_MS = 8000;
const LOG_LIMIT_BYTES = 5 * 1024 * 1024;

function fail(message, exitCode = 1) {
  return Object.assign(new Error(message), { exitCode });
}

// Splits "stingyroute [--local] [--port N] claude|codex [args...]". Everything
// after the tool name belongs to the tool and is never parsed here.
export function parseWrapperArgv(argv) {
  const options = { local: false, port: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (TOOLS.has(token)) return { ...options, tool: token, args: argv.slice(i + 1) };
    if (token === "--local") options.local = true;
    else if (token === "--port") options.port = Number(argv[++i]);
    else if (token.startsWith("--port=")) options.port = Number(token.slice(7));
    else return null;
  }
  return null;
}

// Windows environment names are case-insensitive, but a copied env object is not.
function envKeys(env, name, platform) {
  if (platform !== "win32") return Object.hasOwn(env, name) ? [name] : [];
  return Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
}

function getEnv(env, name, platform) {
  return env[envKeys(env, name, platform)[0]];
}

function deleteEnv(env, name, platform) {
  for (const key of envKeys(env, name, platform)) delete env[key];
}

function setEnv(env, name, value, platform) {
  deleteEnv(env, name, platform);
  env[name] = value;
}

// npm installs CLIs on Windows as .cmd shims. Running the shim target directly
// keeps arguments intact, including newlines, which cmd.exe cannot carry.
function unwrapNpmShim(file) {
  const text = fs.readFileSync(file, "utf8");
  const dir = path.dirname(file);
  const resolveTarget = (relative) => path.join(dir, ...relative.split("\\"));
  const exe = text.match(/^"%dp0%\\([^"%]+\.exe)"[ \t]+%\*[ \t]*\r?$/im);
  if (exe) {
    const target = resolveTarget(exe[1]);
    if (fs.existsSync(target)) return { command: target, prefix: [] };
  }
  const script = text.match(/"%_prog%"[ \t]+"%dp0%\\([^"%]+\.[cm]?js)"[ \t]+%\*[ \t]*\r?$/im);
  if (script) {
    const target = resolveTarget(script[1]);
    const localNode = path.join(dir, "node.exe");
    if (fs.existsSync(target)) return { command: fs.existsSync(localNode) ? localNode : process.execPath, prefix: [target] };
  }
  return null;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdArg(value) {
  const quoted = `"${String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  // Escaped twice: cmd parses the line once, then the batch file expands %* again.
  return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

export function buildSpawn(file, args, env = process.env, platform = process.platform) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { command: file, args, options: {} };
  const shim = unwrapNpmShim(file);
  if (shim) return { command: shim.command, args: [...shim.prefix, ...args], options: {} };
  if (args.some((arg) => /[\r\n]/.test(arg))) {
    throw fail(`${file} is a batch file, which cannot receive arguments containing newlines. Pipe the text on stdin instead.`);
  }
  const line = [file.replace(CMD_META, "^$1"), ...args.map(escapeCmdArg)].join(" ");
  return {
    command: getEnv(env, "ComSpec", platform) || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

// The main model, and what the opus, sonnet, haiku and fable aliases mean (background and subagent turns use those).
const CLAUDE_MODEL_VARS = ["ANTHROPIC_MODEL", ...["OPUS", "SONNET", "HAIKU", "FABLE"].map((name) => `ANTHROPIC_DEFAULT_${name}_MODEL`)];

// Returns the child-only environment and the arguments for the tool. `defaultModel` applies where the user chose none.
export function gatewayLaunch(tool, { baseEnv, args, port, proxyApiKey, claudeSub = false, codexSub = false, defaultModel = "", platform = process.platform }) {
  const env = { ...baseEnv };
  const origin = `http://127.0.0.1:${port}`;
  // The proxy ignores the token when no key is set, but both CLIs need one to
  // use a custom endpoint instead of their own login.
  const token = proxyApiKey || "stingyroute";
  if (tool === "claude") {
    setEnv(env, "ANTHROPIC_BASE_URL", origin, platform);
    // With subscription passthrough, any token here would replace Claude Code's own OAuth login.
    if (claudeSub) deleteEnv(env, "ANTHROPIC_AUTH_TOKEN", platform);
    else setEnv(env, "ANTHROPIC_AUTH_TOKEN", token, platform);
    // "auto" is a StingyRoute model name left over from API mode. Anthropic does not serve it.
    if (claudeSub && String(getEnv(env, "ANTHROPIC_MODEL", platform)).trim().toLowerCase() === "auto") {
      deleteEnv(env, "ANTHROPIC_MODEL", platform);
    }
    if (defaultModel && !claudeSub) {
      for (const name of CLAUDE_MODEL_VARS) if (!getEnv(env, name, platform)) setEnv(env, name, defaultModel, platform);
    }
    setEnv(env, "CLAUDE_CODE_GATEWAY_HINT_HEADERS", "1", platform);
    deleteEnv(env, "ANTHROPIC_API_KEY", platform);
    return { env, args };
  }
  setEnv(env, "OPENAI_BASE_URL", `${origin}/v1`, platform);
  // With subscription passthrough, Codex must send its own ChatGPT login. A provider key would
  // send every turn to the routed providers, which may be paid ones.
  if (codexSub) deleteEnv(env, "STINGYROUTE_API_KEY", platform);
  else setEnv(env, "STINGYROUTE_API_KEY", token, platform);
  const auth = codexSub
    ? ["model_providers.stingyroute.requires_openai_auth=true", "model_providers.stingyroute.supports_websockets=false"]
    : ["model_providers.stingyroute.env_key=STINGYROUTE_API_KEY"];
  // Current Codex ignores OPENAI_BASE_URL, so select a provider for this run only.
  const overrides = [
    "model_provider=stingyroute",
    "model_providers.stingyroute.name=StingyRoute",
    `model_providers.stingyroute.base_url=${origin}/v1`,
    ...auth,
    "model_providers.stingyroute.wire_api=responses",
    ...(defaultModel && !codexSub ? [`model=${defaultModel}`] : []),
  ];
  return { env, args: [...overrides.flatMap((value) => ["-c", value]), ...args] };
}

// Resolves to { status, text }, with text null if the body was cut short. Rejects if no reply arrives in time.
// Not fetch: on Node 20 and 22 it can stay pending forever when the port drops the connection, and an
// AbortSignal.timeout does not keep the process alive, so the wrapper would exit without a message.
export function getHealth(port, headers, timeoutMs, pathname = "/health") {
  return new Promise((resolve, reject) => {
    let status = 0;
    let text = "";
    const settle = (err) => {
      clearTimeout(timer);
      req.destroy();
      if (status) resolve({ status, text: err ? null : text });
      else reject(err);
    };
    const req = http.get({ host: "127.0.0.1", port, path: pathname, headers, agent: false }, (res) => {
      status = res.statusCode;
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => settle());
      res.on("error", settle);
    });
    // Covers the whole exchange, and keeps the process alive until it is over.
    const timer = setTimeout(() => settle(new Error("timeout")), timeoutMs);
    req.on("error", settle);
    req.on("close", () => settle(new Error("closed")));
  });
}

// "up", "down", or "foreign" when something other than StingyRoute answers.
export async function probeHealth(port, proxyApiKey, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    let res = await getHealth(port, {}, timeoutMs);
    // A tunnel-mode proxy protects /health. Send the key only when asked.
    if (res.status === 401 && proxyApiKey) res = await getHealth(port, { authorization: `Bearer ${proxyApiKey}` }, timeoutMs);
    let body = null;
    try {
      body = JSON.parse(res.text);
    } catch {
      // Not JSON, so not StingyRoute.
    }
    if (res.status === 200 && body?.ok === true && body.totals && body.quotas) return "up";
    return "foreign";
  } catch (err) {
    // A reply that is not HTTP means the port is taken by something else.
    return String(err?.code || "").startsWith("HPE_") ? "foreign" : "down";
  }
}

function logTail(file, offset) {
  try {
    return fs.readFileSync(file).subarray(offset).toString("utf8").trim().split(/\r?\n/).slice(-8).join("\n");
  } catch {
    return "";
  }
}

function openLog(file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    // No log yet.
  }
  const truncate = size > LOG_LIMIT_BYTES;
  return { fd: fs.openSync(file, truncate ? "w" : "a", 0o600), offset: truncate ? 0 : size };
}

export async function ensureProxy({ port, proxyApiKey, local, env, timeoutMs = START_TIMEOUT_MS }) {
  const foreign = () => fail(`Port ${port} is in use by something that is not a usable StingyRoute proxy. Stop it, or choose another port with: stingyroute --port <n> <claude|codex>`);
  const state = await probeHealth(port, proxyApiKey);
  if (state === "up") return { started: false };
  if (state === "foreign") throw foreign();

  ensureHome();
  const logFile = path.join(stingyHome(), "proxy.log");
  const log = openLog(logFile);
  const serverArgs = [BIN, "start", "--port", String(port), "--host", "127.0.0.1"];
  if (local) serverArgs.push("--local");
  let exited = null;
  const server = spawn(process.execPath, serverArgs, {
    // --local reads config from the current folder. Otherwise avoid holding it open.
    cwd: local ? process.cwd() : stingyHome(),
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log.fd, log.fd],
  });
  fs.closeSync(log.fd);
  server.on("error", (err) => { exited = err.message; });
  server.on("exit", (code, signal) => { exited = `exit ${signal || code}`; });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ended = exited;
    // Probe after reading "exited": another launcher may have won the port.
    if ((await probeHealth(port, proxyApiKey)) === "up") {
      if (ended) return { started: false };
      server.unref();
      return { started: true, pid: server.pid, logFile };
    }
    if (ended) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const reason = exited ? `the server stopped (${exited})` : `no /health response within ${timeoutMs / 1000}s`;
  if (!exited) server.kill();
  const tail = logTail(logFile, log.offset);
  throw fail(`Could not start StingyRoute on port ${port}: ${reason}.${tail ? `\n${tail}` : ""}\nLog: ${logFile}`);
}

function runChild(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    // The terminal already sends Ctrl+C to the child, which decides what it means.
    const ignore = () => {};
    const forward = (signal) => child.kill(signal);
    const handlers = { SIGINT: ignore, SIGBREAK: ignore, SIGTERM: forward, SIGHUP: forward };
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
    const cleanup = () => {
      for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
    };
    child.on("error", (err) => {
      cleanup();
      reject(fail(`Could not run ${command}: ${err.message}`, 126));
    });
    child.on("exit", (code, signal) => {
      cleanup();
      resolve(signal ? 128 + (os.constants.signals[signal] || 0) : code ?? 1);
    });
  });
}

// A model name of the kind each CLI asks for by default.
const OWN_MODEL = { claude: "claude-sonnet-4-5", codex: "gpt-5" };

// "auto" when there is a usable provider but none that serves the CLI's own model names, which would all return 404.
export function fallbackModel(tool, config) {
  const providers = config.providers.map((provider) => (resolveApiKey(provider) ? provider : { ...provider, enabled: false }));
  if (!providers.some((provider) => provider.enabled !== false)) return "";
  const usable = { ...config, providers };
  const route = resolveRoute(usable, { model: OWN_MODEL[tool] });
  if (route.error) return "auto";
  if (route.routeType !== "passthrough" || effectiveRoutingMode(usable, route.profile) !== "free-only") return "";
  return route.providers.some((provider) => isForwardedModelFree(provider, route.forwardModel, usable)) ? "" : "auto";
}

// The settings of the proxy that is already running, or null when there is none or it will not say.
async function runningConfig(port, proxyApiKey) {
  try {
    const { status, text } = await getHealth(port, proxyApiKey ? { authorization: `Bearer ${proxyApiKey}` } : {}, PROBE_TIMEOUT_MS, "/api/config");
    const config = status === 200 ? JSON.parse(text) : null;
    return Array.isArray(config?.providers) && config.settings ? config : null;
  } catch {
    return null;
  }
}

function noProviderNotice(config, env) {
  if (config.runtime.zeroConfig) return zeroConfigNotice(config);
  const keys = detectProviderKeys(env);
  return keys.length
    ? `${keys.join(", ")} is set, but providers.json has that provider turned off. Turn it on in the dashboard (${SELF} start), or run: ${SELF} init`
    : `No provider in providers.json is turned on and has a key. Run "${SELF} connect" for free providers, or "${SELF} init" for your own keys.`;
}

export async function confirm(question, enterIsYes = true) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    // Ctrl+C or a closed terminal counts as no.
    const closed = new Promise((resolve) => rl.once("close", () => resolve("n")));
    const answer = String(await Promise.race([rl.question(question), closed])).trim();
    return answer ? /^y(es)?$/i.test(answer) : enterIsYes;
  } finally {
    rl.close();
  }
}

// Reached when no provider can serve a request, which is the usual first run for someone on a subscription.
// Returns true once Codex passthrough is on, otherwise stops with the next step for that CLI.
export async function offerSubscription({ tool, binary, env, local, config, ask = process.stdin.isTTY && process.stderr.isTTY ? confirm : null }) {
  if (tool === "claude") {
    throw fail(`On a Claude subscription? Run: ${SELF} setup claude\nIt adds StingyRoute to Claude Code itself, which keeps using your own login.\n\nUsing API keys instead? ${noProviderNotice(config, env)}`);
  }
  if (!codexUsesChatgpt(binary, env)) {
    throw fail(`On a ChatGPT plan? Sign in with "codex login", then run this again.\n\nUsing API keys instead? ${noProviderNotice(config, env)}`);
  }
  const setup = `${SELF} setup codex`;
  if (!ask) {
    throw fail(`Codex is signed in with ChatGPT. To run it through StingyRoute on that plan, run: ${setup}\nThen run this again.`);
  }
  console.error("Codex is signed in with ChatGPT. StingyRoute can run it on that plan: requests go from this computer");
  console.error("straight to OpenAI with your own login, which is never saved or logged. OpenAI's terms still apply.");
  if (!(await ask("Turn this on? [Y/n] "))) throw fail(`Nothing was changed. To turn it on later, run: ${setup}`);
  const { file } = enableSubscriptionPassthrough("codex", { local });
  console.error(`Saved in ${file}.`);
  return true;
}

export async function runWrapper({ tool, args, local, port }) {
  // Snapshot first: loadConfig copies .env values, including provider keys, into process.env.
  const baseEnv = { ...process.env };
  const binary = findBinary(tool, baseEnv);
  if (!binary) throw fail(missingInWsl(tool, baseEnv) || `"${tool}" was not found on PATH. Install it, then retry stingyroute ${tool}.`, 127);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    throw fail("--port must be a number from 1 to 65535");
  }
  let config = loadConfig({ port, local });
  const { proxyApiKey } = config.runtime;
  const subOn = (from) => (tool === "claude" ? claudeSubEnabled(from) : codexSubEnabled(from));
  const up = (await probeHealth(config.runtime.port, proxyApiKey)) === "up";
  // A proxy that is already running answers with its own config, whatever the files say now.
  const running = up ? await runningConfig(config.runtime.port, proxyApiKey) : null;
  if (running && subOn(running) !== subOn(config)) {
    throw fail(`The StingyRoute proxy on port ${config.runtime.port} is running with an older setting for your ${tool === "claude" ? "Claude" : "ChatGPT"} subscription. Open http://127.0.0.1:${config.runtime.port}/ and switch "${tool === "claude" ? "Claude" : "Codex"} subscription" ${subOn(config) ? "on" : "off"} under Subscriptions, or stop that proxy. Then run this again.`);
  }
  const usable = running
    ? running.providers.some((provider) => provider.enabled !== false && provider.hasKey)
    : up || config.providers.some((provider) => provider.enabled !== false && resolveApiKey(provider));
  if (!subOn(config) && !usable && await offerSubscription({ tool, binary, env: baseEnv, local, config })) {
    config = loadConfig({ port, local });
    if (up) throw fail(`Now stop the StingyRoute proxy on port ${config.runtime.port}, which was started before this, and run this again.`);
  }
  const claudeSub = claudeSubEnabled(config);
  const codexSub = codexSubEnabled(config);
  const defaultModel = (tool === "claude" ? claudeSub : codexSub) ? "" : fallbackModel(tool, config);
  const launch = gatewayLaunch(tool, { baseEnv, args, port: config.runtime.port, proxyApiKey, claudeSub, codexSub, defaultModel });
  const target = buildSpawn(binary, launch.args, launch.env);

  const zero = config.runtime.zeroConfig;
  const proxy = await ensureProxy({ port: config.runtime.port, proxyApiKey, local, env: baseEnv });
  if (proxy.started) {
    console.error(`StingyRoute started in the background on port ${config.runtime.port} (pid ${proxy.pid}, log ${proxy.logFile}).`);
    if (zero?.keys.length) console.error(zeroConfigNotice(config));
  }
  if (defaultModel) console.error(`Your providers do not serve ${tool}'s own models, so its default model is "${defaultModel}" for this run.`);
  return runChild(target.command, target.args, { ...target.options, env: launch.env });
}
