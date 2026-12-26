// Copy-paste configs for each runtime (`stingyroute setup <runtime>`), and the `stingyroute doctor` checks of the
// config files and environment that point a runtime at StingyRoute. The checks only read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const json = (value) => JSON.stringify(value, null, 2);

export function runtimeSnippets(origin = "http://127.0.0.1:8787") {
  const v1 = `${origin}/v1`;
  const key = "your PROXY_API_KEY, or any non-empty value when none is set";
  return {
    "opencode": [
      "OpenCode V2: ~/.config/opencode/opencode.json (or opencode.json in the project)",
      json({ providers: { anthropic: { settings: { baseURL: v1 } }, openai: { settings: { baseURL: v1, transport: "http" } } } }),
      "Keep the /v1 suffix. Keep transport \"http\": StingyRoute does not relay the Responses WebSocket.",
    ],
    "opencode-v1": [
      "OpenCode V1: ~/.config/opencode/opencode.json",
      json({ provider: { anthropic: { options: { baseURL: v1 } }, openai: { options: { baseURL: v1 } } } }),
    ],
    "gemini-cli": [
      "Gemini CLI with a Gemini API key or gateway auth:",
      `GOOGLE_GEMINI_BASE_URL=${origin}`,
      `GEMINI_API_KEY=<${key}>`,
      "No /v1beta on the URL: the CLI adds it.",
      "A Google login cannot be proxied. Use `stingyroute hook --target gemini-cli` and `stingyroute mcp` instead.",
    ],
    "cline": [
      "Cline settings, pick one provider:",
      `  Anthropic, "Use custom base URL": ${origin} in VS Code, ${v1} in the CLI`,
      `  OpenAI Compatible (or OpenAI) base URL: ${v1}`,
      `  API key: ${key}`,
      "Add the custom header x-stingyroute-client: cline if your build sends no Cline/ User-Agent.",
    ],
    "openclaw": [
      "OpenClaw: ~/.openclaw/openclaw.json",
      json({ models: { providers: { stingyroute: {
        baseUrl: v1, api: "openai-responses", apiKey: "${PROXY_API_KEY}",
        headers: { "x-stingyroute-client": "openclaw" },
        models: [{ id: "auto", name: "StingyRoute auto", compat: { supportsPromptCacheKey: true } }],
      } } } }),
      "compat.supportsPromptCacheKey keeps prompt_cache_key, which OpenClaw otherwise strips on a custom base URL.",
    ],
    "openhands": [
      "OpenHands, Settings, LLM, Advanced:",
      `  Custom Model: openai/auto    Base URL: ${v1}`,
      `  API key: ${key}`,
      "For anthropic/ models try the base URL without /v1 first. LiteLLM builds the path, so send one test message.",
      "In the SDK, add extra_headers={\"x-stingyroute-client\": \"openhands\"}.",
    ],
    "goose": [
      "Goose, OpenAI provider:",
      `OPENAI_HOST=${origin}`,
      "OPENAI_BASE_PATH=v1/chat/completions",
      `OPENAI_API_KEY=<${key}>`,
      "Anthropic provider instead:",
      `ANTHROPIC_HOST=${origin}`,
      "No /v1 on either host: Goose adds it.",
    ],
    "pi": [
      "Pi: ~/.pi/agent/models.json",
      json({ providers: { anthropic: { baseUrl: v1 }, openai: { baseUrl: v1 } } }),
    ],
    "aider": [
      "Aider:",
      `OPENAI_API_BASE=${v1}`,
      `OPENAI_API_KEY=<${key}>`,
      "aider --model openai/auto --cache-prompts",
      "Aider has no MCP support, so read_blob is not available to it.",
    ],
    "freefall": [
      "Freefall planner, set in Freefall's environment:",
      `FREEFALL_ANTHROPIC_BASE_URL=${origin}`,
      `FREEFALL_OPENAI_BASE_URL=${origin}/v1`,
      `FREEFALL_OPENROUTER_BASE_URL=${origin}/v1`,
      `API key Freefall sends: ${key}`,
      "Live/WebSocket mode is not proxied: StingyRoute does not relay WebSockets, so its budgets and loop stops do not cover it.",
    ],
    "browser-use": [
      "browser-use 1.0, save as agent.py (api_key is your PROXY_API_KEY, or any non-empty value when none is set):",
      "",
      "import asyncio",
      "from browser_use import Agent, Browser, ChatOpenAI",
      "",
      "async def main():",
      `    llm = ChatOpenAI(model="auto", base_url="${v1}", api_key="stingyroute")`,
      "    # Browser() without an argument is a cloud browser.",
      "    agent = Agent(\"Open https://example.com and report the heading.\", llm=llm, browser=Browser(\"chromium\"))",
      "    result = await agent.run()",
      "    print(result.final_result())",
      "",
      "asyncio.run(main())",
      "",
      "1.0 runs on Pydantic AI (User-Agent pydantic-ai/...) and its ChatOpenAI takes no default_headers, so StingyRoute",
      "cannot tell it is browser-use: budget and loop stops are non-retryable 429s. For 402s and browser-use in the stats,",
      "replace the llm line with this one:",
      "",
      "from pydantic_ai.models.openai import OpenAIChatModel",
      "from pydantic_ai.providers.openai import OpenAIProvider",
      `    llm = OpenAIChatModel("auto", provider=OpenAIProvider(base_url="${v1}", api_key="stingyroute"),`,
      "                          settings={\"extra_headers\": {\"x-stingyroute-client\": \"browser-use\"}})",
      "",
      "browser-use 0.x. Set these for the agent only, not in the shell that runs StingyRoute, where they would replace your real keys:",
      `OPENAI_BASE_URL=${v1}`,
      `ANTHROPIC_BASE_URL=${origin}`,
      `PROXY_API_KEY=<${key}>`,
      "OPENAI_API_KEY=<the same value as PROXY_API_KEY>",
      "ANTHROPIC_API_KEY=<the same value as PROXY_API_KEY>",
      "Budget and loop stops are shaped as non-retryable (402 with x-should-retry: false) when StingyRoute recognizes browser-use.",
      "If your 0.x build sends no browser-use/ User-Agent, set default_headers={\"x-stingyroute-client\": \"browser-use\"} on the chat model.",
    ],
  };
}

// Comments, trailing commas, unquoted keys and single quotes, which opencode.jsonc and openclaw.json allow.
export function parseJson5(text) {
  const tokens = /("(?:[^"\\]|\\.)*")|('(?:[^'\\]|\\.)*')|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|([A-Za-z_$][\w$-]*)(?=\s*:)|,(?=(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]])/g;
  return JSON.parse(String(text).replace(/^﻿/, "").replace(tokens, (match, double, single, comment, word) => {
    if (double) return double;
    if (single) return JSON.stringify(single.slice(1, -1).replace(/\\'/g, "'"));
    return word ? `"${word}"` : "";
  }));
}

// The URL when it points at this machine on StingyRoute's port, else null.
function ours(value, port) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return local && Number(url.port || 80) === port ? url : null;
  } catch {
    return null;
  }
}

const suffix = (url) => url.pathname.replace(/\/+$/, "");

// Each returns a problem with the path of a base URL, or "".
function needsV1(url) {
  const value = suffix(url);
  if (/\/v1\/v1$/.test(value)) return "has /v1 twice";
  return /\/v1$/.test(value) ? "" : "should end in /v1";
}

function bareHost(url) {
  return /\/v1(beta)?$/.test(suffix(url)) ? "should not end in /v1 or /v1beta: the client adds the path" : "";
}

function check(findings, source, name, value, port, rule) {
  const url = ours(value, port);
  if (!url) return;
  const problem = rule(url);
  findings.push({ level: problem ? "warn" : "ok", message: problem ? `${source}: ${name} ${value} ${problem}` : `${source}: ${name} points at StingyRoute` });
}

function checkOpenCode(findings, source, config, port) {
  for (const [field, entries] of [["settings", config.providers], ["options", config.provider]]) {
    for (const [id, provider] of Object.entries(entries || {})) {
      const settings = provider?.[field] || {};
      if (!ours(settings.baseURL, port)) continue;
      const google = /google|gemini/i.test(`${id} ${provider.package || provider.npm || ""}`);
      const rule = google ? (url) => (/\/v1beta$/.test(suffix(url)) && !/\/v1beta\/v1beta$/.test(suffix(url)) ? "" : "should end in a single /v1beta") : needsV1;
      check(findings, source, `provider ${id} baseURL`, settings.baseURL, port, rule);
      if (settings.transport === "websocket") {
        findings.push({ level: "warn", message: `${source}: provider ${id} has the Responses WebSocket transport on. StingyRoute does not relay WebSockets, so set transport to "http".` });
      }
    }
  }
}

function checkOpenClaw(findings, source, config, port) {
  for (const [id, provider] of Object.entries(config.models?.providers || {})) {
    if (!ours(provider?.baseUrl, port)) continue;
    // Its Anthropic transport may append /v1 itself, so only a doubled /v1 is certainly wrong there.
    const anthropic = provider.api === "anthropic-messages";
    check(findings, source, `provider ${id} baseUrl`, provider.baseUrl, port, anthropic ? (url) => (/\/v1\/v1$/.test(suffix(url)) ? "has /v1 twice" : "") : needsV1);
    const keyed = (item) => item?.compat?.supportsPromptCacheKey === true;
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (!anthropic && !keyed(provider) && !(models.length && models.every(keyed))) {
      findings.push({ level: "warn", message: `${source}: provider ${id} lacks compat.supportsPromptCacheKey: true, so OpenClaw strips prompt_cache_key and prompt caching suffers.` });
    }
  }
}

function checkPi(findings, source, config, port) {
  for (const [id, provider] of Object.entries(config.providers || {})) {
    const google = /google|gemini/i.test(`${id} ${provider?.api || ""}`);
    check(findings, source, `provider ${id} baseUrl`, provider?.baseUrl, port, google ? bareHost : needsV1);
  }
}

const noDoubleV1 = (url) => (/\/v1\/v1$/.test(suffix(url)) ? "has /v1 twice" : "");

// Every value stored under one of `names`, at any depth, with the object holding it.
function findKeys(value, names, trail = [], found = []) {
  if (!value || typeof value !== "object" || trail.length > 8) return found;
  for (const [key, child] of Object.entries(value)) {
    if (names.includes(key)) found.push({ value: child, holder: value, trail: [...trail, key] });
    else findKeys(child, names, [...trail, key], found);
  }
  return found;
}

// Cline's CLI appends only /messages to an Anthropic base URL, while the VS Code extension appends /v1/messages.
function checkClineProviders(findings, source, config, port) {
  for (const [id, provider] of Object.entries(config.providers || {})) {
    check(findings, source, `provider ${id} baseUrl`, provider?.settings?.baseUrl, port, needsV1);
  }
}

function checkClineState(findings, source, config, port) {
  check(findings, source, "anthropicBaseUrl", config.anthropicBaseUrl, port, noDoubleV1);
  check(findings, source, "openAiBaseUrl", config.openAiBaseUrl, port, needsV1);
}

function checkOpenHands(findings, source, config, port) {
  for (const { value, holder, trail } of findKeys(config, ["base_url", "llm_base_url"])) {
    const openai = /^openai\//.test(String(holder.model || holder.llm_model || ""));
    check(findings, source, trail.join("."), value, port, openai ? needsV1 : noDoubleV1);
  }
}

// The flat `key: value` or `key = "value"` lines of a YAML or TOML file.
function scalar(text, key) {
  const match = new RegExp(`^[ \\t]*${key}[ \\t]*[:=][ \\t]*["']?([^"'#\\s]+)`, "m").exec(text);
  return match?.[1];
}

const textRules = (rules) => (findings, source, text, port) => {
  for (const [key, rule] of rules) check(findings, source, key, scalar(text, key), port, rule);
};

const checkGoose = textRules([["OPENAI_HOST", bareHost], ["ANTHROPIC_HOST", bareHost]]);
const checkOpenHandsToml = textRules([["base_url", noDoubleV1]]);

function checkAider(findings, source, text, port) {
  check(findings, source, "openai-api-base", scalar(text, "openai-api-base"), port, needsV1);
  for (const [, value] of text.matchAll(/OPENAI_API_BASE=([^\s"',\]]+)/g)) check(findings, source, "set-env OPENAI_API_BASE", value, port, needsV1);
}

// The repository root above `cwd`, where Aider also reads its config.
function gitRoot(cwd) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return cwd;
  }
}

const ENV_RULES = [
  ["Gemini CLI", "GOOGLE_GEMINI_BASE_URL", bareHost],
  ["Goose", "OPENAI_HOST", bareHost],
  ["Goose", "ANTHROPIC_HOST", bareHost],
  ["Aider", "OPENAI_API_BASE", needsV1],
  ["OpenAI Agents SDK", "OPENAI_BASE_URL", needsV1],
  ["OpenHands", "LLM_BASE_URL", (url) => (/\/v1\/v1$/.test(suffix(url)) ? "has /v1 twice" : "")],
];

// Returns [{ level: "ok" | "warn", message }] for every runtime found pointing at StingyRoute.
export function checkRuntimeConfigs({ port = 8787, home = os.homedir(), cwd = process.cwd(), env = process.env } = {}) {
  const findings = [];
  const clineData = env.CLINE_DATA_DIR || path.join(env.CLINE_DIR || path.join(home, ".cline"), "data");
  const files = [
    ["OpenCode", checkOpenCode, [home, ".config", "opencode", "opencode.json"]],
    ["OpenCode", checkOpenCode, [home, ".config", "opencode", "opencode.jsonc"]],
    ["OpenCode", checkOpenCode, [cwd, "opencode.json"]],
    ["OpenCode", checkOpenCode, [cwd, "opencode.jsonc"]],
    ["OpenCode", checkOpenCode, [cwd, ".opencode", "opencode.json"]],
    ["OpenCode", checkOpenCode, [cwd, ".opencode", "opencode.jsonc"]],
    ["OpenClaw", checkOpenClaw, [home, ".openclaw", "openclaw.json"]],
    ["Pi", checkPi, [home, ".pi", "agent", "models.json"]],
    ["Cline", checkClineProviders, [clineData, "settings", "providers.json"]],
    ["Cline", checkClineState, [clineData, "globalState.json"]],
    ["OpenHands", checkOpenHands, [home, ".openhands", "agent_settings.json"]],
    ["OpenHands", checkOpenHands, [home, ".openhands", "settings.json"]],
    ["OpenHands", checkOpenHandsToml, [cwd, "config.toml"], true],
    ["Goose", checkGoose, [home, ".config", "goose", "config.yaml"], true],
    ...(env.APPDATA ? [["Goose", checkGoose, [env.APPDATA, "Block", "goose", "config", "config.yaml"], true]] : []),
    ...[...new Set([home, gitRoot(cwd), cwd])].map((dir) => ["Aider", checkAider, [dir, ".aider.conf.yml"], true]),
  ];
  for (const [name, inspect, parts, plain] of files) {
    const file = path.join(...parts);
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      inspect(findings, `${name} (${file})`, plain ? text : parseJson5(text) || {}, port);
    } catch {
      // The file may hold keys, so none of it is printed.
      findings.push({ level: "warn", message: `${name}: could not parse ${file}, so it was not checked` });
    }
  }
  for (const [name, variable, rule] of ENV_RULES) check(findings, `${name} (environment)`, variable, env[variable], port, rule);
  return findings;
}
