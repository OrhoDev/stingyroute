import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { stdin } from "node:process";
import { DEFAULT_SETTINGS, atomicWriteJson, ensureHome, loadConfig, stingyHome } from "./config.js";
import { classifyContentKind, optimizeText, sortKeysDeep, estimateTokensFromText } from "./optimizer.js";

const TARGETS = new Set(["claude", "copilot", "cursor", "codex", "antigravity", "gemini-cli"]);
const LOOP_TTL_MS = 5 * 60 * 1000;
const LOOP_MAX = 200;
const TEXT_FIELDS = ["stdout", "stderr", "content", "text", "output", "result"];

export function hookHomeFile(name) {
  return path.join(stingyHome(), name);
}

export function loadHookConfig() {
  try {
    return loadConfig();
  } catch {
    return {
      settings: { ...DEFAULT_SETTINGS },
      runtime: {
        port: 8787,
        blobSpilloverDir: path.join(stingyHome(), "blobs"),
        proxyApiKey: "",
      },
    };
  }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function readHookState() {
  const parsed = readJsonFile(hookHomeFile("hook-state.json"), {});
  return {
    hookCallsCount: Number(parsed.hookCallsCount) || 0,
    hookTokensSaved: Number(parsed.hookTokensSaved) || 0,
  };
}

export function recordHookMetrics({ calls = 1, tokensSaved = 0 } = {}) {
  ensureHome();
  const current = readHookState();
  const next = {
    hookCallsCount: current.hookCallsCount + calls,
    hookTokensSaved: current.hookTokensSaved + Math.max(0, tokensSaved),
  };
  atomicWriteJson(hookHomeFile("hook-state.json"), next);
  return next;
}

function canonicalInput(value) {
  if (value == null) return "{}";
  if (typeof value === "object") return JSON.stringify(sortKeysDeep(value));
  try {
    return JSON.stringify(sortKeysDeep(JSON.parse(String(value))));
  } catch {
    return String(value);
  }
}

function loopReason(count) {
  return `BLOCKED by StingyRoute: identical tool call repeated ${count} times. Change approach.`;
}

function allowlisted(name, allowlist) {
  const set = new Set((allowlist || []).map((item) => String(item).toLowerCase()));
  return set.has(String(name || "").toLowerCase());
}

function parseToolArgs(value) {
  if (value == null) return { ok: false, value: null };
  if (typeof value === "object") return { ok: true, value };
  if (typeof value !== "string") return { ok: false, value: null };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: true, value: trimmed };
  }
}

export function identifyHookCall(target, payload = {}) {
  const body = payload && typeof payload === "object" ? payload : {};
  if (target === "antigravity" && body.toolCall && typeof body.toolCall === "object") {
    const name = String(body.toolCall.name || "").trim();
    const args = parseToolArgs(body.toolCall.args);
    if (!name || !args.ok) return null;
    return { name, input: args.value };
  }
  if (target === "copilot") {
    const name = String(body.toolName || body.tool_name || "").trim();
    const raw = body.toolArgs !== undefined ? body.toolArgs : body.tool_input;
    const args = parseToolArgs(raw);
    if (!name || !args.ok) return null;
    return { name, input: args.value };
  }
  const name = String(body.tool_name || body.toolName || body.tool || "").trim();
  const raw = body.tool_input !== undefined ? body.tool_input : body.toolInput !== undefined ? body.toolInput : body.input;
  const args = parseToolArgs(raw);
  if (!name || !args.ok) return null;
  return { name, input: args.value };
}

function loopHash(toolName, toolInput) {
  return crypto.createHash("sha256").update(`${toolName}\n${canonicalInput(toolInput)}`).digest("hex");
}

export function recordHookLoop(toolName, toolInput, settings = {}, now = Date.now()) {
  ensureHome();
  const file = hookHomeFile("hook-loops.json");
  const parsed = readJsonFile(file, { entries: [] });
  const entries = (Array.isArray(parsed.entries) ? parsed.entries : []).filter((entry) => now - Number(entry.at || 0) <= LOOP_TTL_MS);
  const hash = loopHash(toolName, toolInput);
  const threshold = settings.loopThreshold ?? 3;
  if (!threshold || allowlisted(toolName, settings.loopAllowlist)) {
    atomicWriteJson(file, { entries: entries.slice(-LOOP_MAX) });
    return { blocked: false, count: 0 };
  }
  const last = entries[entries.length - 1];
  let count = 1;
  if (last && last.hash === hash) count = Number(last.count || 0) + 1;
  entries.push({ hash, count, at: now });
  atomicWriteJson(file, { entries: entries.slice(-LOOP_MAX) });
  return { blocked: count >= threshold, count };
}

function meaningful(rawChars, savedChars, redacted) {
  if (redacted) return true;
  if (savedChars >= 200) return true;
  return rawChars > 0 && savedChars / rawChars >= 0.05;
}

function optimizeString(text, toolName, config) {
  return optimizeText(text, {
    contentKind: classifyContentKind(toolName),
    compression: "aggressive",
    redact: true,
    singleToolMaxChars: config.settings?.singleToolMaxChars ?? 12000,
    blobDir: config.runtime?.blobSpilloverDir || path.join(stingyHome(), "blobs"),
  });
}

function slimValue(value, toolName, config, stats) {
  if (typeof value === "string") {
    const optimized = optimizeString(value, toolName, config);
    stats.rawChars += optimized.rawChars;
    stats.savedChars += optimized.savedChars;
    stats.redacted = stats.redacted || optimized.redacted;
    return optimized.text;
  }
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return slimValue(part, toolName, config, stats);
      if (part && typeof part === "object" && typeof part.text === "string") {
        return { ...part, text: slimValue(part.text, toolName, config, stats) };
      }
      return part;
    });
  }
  if (!value || typeof value !== "object") return value;
  const next = { ...value };
  for (const field of TEXT_FIELDS) {
    if (typeof next[field] === "string") next[field] = slimValue(next[field], toolName, config, stats);
    else if (Array.isArray(next[field])) next[field] = slimValue(next[field], toolName, config, stats);
  }
  if (stats.redacted && Object.prototype.hasOwnProperty.call(next, "uncutOutputNote")) delete next.uncutOutputNote;
  return next;
}

function claudeOutput(payload, config) {
  const toolName = payload.tool_name || payload.toolName || "";
  const raw = payload.tool_response ?? payload.tool_output;
  if (raw == null) return {};
  const stats = { rawChars: 0, savedChars: 0, redacted: false };
  const cleaned = slimValue(raw, toolName, config, stats);
  if (!meaningful(stats.rawChars, stats.savedChars, stats.redacted)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: cleaned,
    },
    _stats: stats,
  };
}

function copilotText(payload) {
  if (typeof payload.toolResult?.textResultForLlm === "string") return payload.toolResult.textResultForLlm;
  if (typeof payload.tool_response === "string") return payload.tool_response;
  if (typeof payload.tool_output === "string") return payload.tool_output;
  return "";
}

function copilotOutput(payload, config) {
  const toolName = payload.toolName || payload.tool_name || "";
  const raw = copilotText(payload);
  if (!raw) return {};
  const optimized = optimizeString(raw, toolName, config);
  if (!meaningful(optimized.rawChars, optimized.savedChars, optimized.redacted)) return {};
  return {
    modifiedResult: { resultType: "success", textResultForLlm: optimized.text },
    _stats: { rawChars: optimized.rawChars, savedChars: optimized.savedChars, redacted: optimized.redacted },
  };
}

function isCursorMcp(payload) {
  const name = String(payload.tool_name || payload.toolName || "");
  if (/^(shell|read|bash|grep|glob|edit|write)$/i.test(name)) return false;
  if (payload.tool_output && typeof payload.tool_output === "object") return true;
  if (Array.isArray(payload.tool_output?.content) || Array.isArray(payload.tool_response?.content)) return true;
  return /^mcp[_:-]/i.test(name) || payload.mcp === true;
}

function cursorOutput(payload, config) {
  if (!isCursorMcp(payload)) return {};
  const toolName = payload.tool_name || payload.toolName || "mcp";
  const raw = payload.tool_output ?? payload.tool_response;
  if (raw == null) return {};
  const stats = { rawChars: 0, savedChars: 0, redacted: false };
  let cleaned;
  if (raw && typeof raw === "object" && Array.isArray(raw.content)) {
    cleaned = {
      ...raw,
      content: raw.content.map((part) => {
        if (part && typeof part === "object" && typeof part.text === "string") {
          return { ...part, text: slimValue(part.text, toolName, config, stats) };
        }
        return part;
      }),
    };
  } else {
    cleaned = slimValue(raw, toolName, config, stats);
  }
  if (!meaningful(stats.rawChars, stats.savedChars, stats.redacted)) return {};
  return { updated_mcp_tool_output: cleaned, _stats: stats };
}

function denyPayload(target, count) {
  const reason = loopReason(count);
  if (target === "claude") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  if (target === "copilot") return { permissionDecision: "deny", permissionDecisionReason: reason };
  if (target === "cursor") return { permission: "deny", agent_message: reason };
  if (target === "codex") return { decision: "block", reason };
  if (target === "antigravity") return { decision: "deny", reason };
  return { exitCode: 2, stderr: reason, stdout: "" };
}

export function handleHookEvent({ target, event, payload, config = loadHookConfig(), persistMetrics = true }) {
  if (!TARGETS.has(target)) throw new Error(`Unknown hook target: ${target}`);
  if (event === "pre-tool") {
    const identified = identifyHookCall(target, payload);
    if (!identified) {
      if (persistMetrics) recordHookMetrics({ calls: 1, tokensSaved: 0 });
      return { stdout: {}, exitCode: 0 };
    }
    const loop = recordHookLoop(identified.name, identified.input, config.settings || DEFAULT_SETTINGS);
    if (persistMetrics) recordHookMetrics({ calls: 1, tokensSaved: 0 });
    if (!loop.blocked) return { stdout: {}, exitCode: 0 };
    const denied = denyPayload(target, loop.count);
    if (target === "gemini-cli") return denied;
    return { stdout: denied, exitCode: 0 };
  }
  if (event !== "post-tool") return { stdout: {}, exitCode: 0 };
  if (target === "codex" || target === "antigravity" || target === "gemini-cli") {
    if (persistMetrics) recordHookMetrics({ calls: 1, tokensSaved: 0 });
    return { stdout: {}, exitCode: 0 };
  }
  let result = {};
  if (target === "claude") result = claudeOutput(payload, config);
  else if (target === "copilot") result = copilotOutput(payload, config);
  else if (target === "cursor") result = cursorOutput(payload, config);
  const stats = result._stats;
  if (stats) delete result._stats;
  if (persistMetrics) {
    const saved = stats ? estimateTokensFromText("x".repeat(stats.savedChars)) : 0;
    recordHookMetrics({ calls: 1, tokensSaved: saved });
  }
  return { stdout: result, exitCode: 0, stats };
}

export function printHookConfig(target) {
  const command = "stingyroute hook --target " + target;
  const snippets = {
    claude: {
      path: "~/.claude/settings.json",
      note: "PostToolUse can rewrite tool output. PreToolUse only denies loops. StingyRoute does not rewrite commands with updatedInput, including in auto mode. On Windows without Git Bash the shell tool is PowerShell, so the matcher is Bash|PowerShell. Invoke node directly, not a .cmd or .bat shim.",
      config: {
        hooks: {
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${command} post-tool` }] }],
          PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: `${command} pre-tool` }] }],
        },
      },
    },
    copilot: {
      path: ".github/hooks/stingyroute.json or ~/.copilot/hooks/stingyroute.json",
      note: "Copilot expects camelCase modifiedResult and a version 1 hook file. Provide both bash and powershell commands.",
      config: {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", bash: `${command} post-tool`, powershell: `${command} post-tool` }],
          preToolUse: [{ type: "command", bash: `${command} pre-tool`, powershell: `${command} pre-tool` }],
        },
      },
    },
    cursor: {
      path: "~/.cursor/hooks.json",
      note: "updated_mcp_tool_output covers MCP tools only. Built-in Shell and Read are observe-only; use stingyroute mcp for those workflows.",
      config: {
        hooks: {
          postToolUse: [{ command: `${command} post-tool` }],
          preToolUse: [{ command: `${command} pre-tool` }],
        },
      },
    },
    codex: {
      path: "~/.codex/hooks.json",
      note: "Codex rejects updatedToolOutput. Use the PreToolUse loop breaker only, and trust the hook with /hooks.",
      config: {
        hooks: {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${command} pre-tool` }] }],
        },
      },
    },
    antigravity: {
      path: "~/.gemini/config/hooks.json or .agents/hooks.json",
      note: "Antigravity PostToolUse carries no tool output. Use the PreToolUse loop breaker and pair it with stingyroute mcp.",
      config: {
        "stingyroute-loop": {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${command} pre-tool` }] }],
        },
      },
    },
    "gemini-cli": {
      path: "~/.gemini/settings.json",
      note: "Legacy Gemini CLI BeforeTool loop breaker only. Google moved Free/Pro/Ultra users to Antigravity CLI agy on June 18, 2026.",
      config: { hooks: { BeforeTool: [{ command: `${command} pre-tool` }] } },
    },
  };
  const snippet = snippets[target];
  if (!snippet) throw new Error(`Unknown hook target: ${target}`);
  return `${snippet.path}\n${snippet.note}\n${JSON.stringify(snippet.config, null, 2)}\n`;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHookCli(args) {
  const target = args.target;
  if (args.printConfig) {
    if (!TARGETS.has(target)) throw new Error("Usage: stingyroute hook --target <claude|copilot|cursor|codex|antigravity|gemini-cli> --print-config");
    process.stdout.write(printHookConfig(target));
    return 0;
  }
  const event = args._[1] || "post-tool";
  try {
    if (!TARGETS.has(target)) throw new Error("missing --target");
    const raw = await readStdin();
    const payload = JSON.parse(raw || "{}");
    const result = handleHookEvent({ target, event, payload });
    if (result.stderr) process.stderr.write(`${result.stderr}\n`);
    if (result.stdout !== "") process.stdout.write(`${JSON.stringify(result.stdout)}\n`);
    return result.exitCode || 0;
  } catch (err) {
    process.stderr.write(`${err.message || err}\n`);
    process.stdout.write("{}\n");
    return 0;
  }
}
