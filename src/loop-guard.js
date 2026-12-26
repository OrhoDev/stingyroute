import crypto from "node:crypto";
import { sortKeysDeep } from "./optimizer.js";
import { estimateTokensFromBody } from "./tokens.js";

export const BLOCKED_PREFIX = "BLOCKED: Loop detected";

export function blockedMessage(count) {
  return `BLOCKED: Loop detected: repeated the same tool call ${count} times with identical arguments. Change approach or stop.`;
}

function canonicalArgs(raw) {
  if (raw == null) return "{}";
  if (typeof raw === "object") return JSON.stringify(sortKeysDeep(raw));
  try {
    return JSON.stringify(sortKeysDeep(JSON.parse(String(raw))));
  } catch {
    return String(raw);
  }
}

export function fingerprintToolCall(call) {
  const name = call?.function?.name || call?.name || "";
  const args = call?.function?.arguments ?? call?.arguments ?? {};
  return `${name}::${canonicalArgs(args)}`;
}

function allowlisted(name, allowlist) {
  const set = new Set((allowlist || []).map((n) => String(n).toLowerCase()));
  return set.has(String(name || "").toLowerCase());
}

function loopThresholdOf(settings) {
  const raw = settings?.loopThreshold;
  if (raw == null || raw === "") return 3;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 3;
  return n;
}

function loopWindowStart(messages) {
  if (!Array.isArray(messages)) return 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== "user") continue;
    if (messages[i - 1]?.role === "tool") continue;
    return i + 1;
  }
  return 0;
}

export function recentAssistantCalls(messages) {
  const calls = [];
  if (!Array.isArray(messages)) return calls;
  const start = loopWindowStart(messages);
  for (let i = start; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (const call of msg.tool_calls) calls.push(call);
  }
  return calls;
}

// Screen tools are called with the same arguments again and again (screenshot {}), and what changes is the result.
const SCREEN_TOOL = /computer|browser|screenshot|playwright|puppeteer|chrome|devtools/i;
const isScreenCall = (call) => SCREEN_TOOL.test(call?.function?.name || call?.name || "");

// The result of each call, without cache markers, which move between turns. "" when there is none yet.
function resultsById(messages) {
  const results = new Map();
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (msg?.role === "tool") results.set(msg.tool_call_id, JSON.stringify(msg.content ?? "", (key, value) => (key === "cache_control" ? undefined : value)));
  }
  return (call) => results.get(call?.id) ?? "";
}

function trailingIdentical(calls, allowlist, resultOf) {
  if (!calls.length) return { count: 0, fingerprint: null, name: null };
  const last = calls[calls.length - 1];
  const name = last?.function?.name || last?.name || "";
  if (allowlisted(name, allowlist)) return { count: 0, fingerprint: null, name };
  const fingerprint = fingerprintToolCall(last);
  const screen = isScreenCall(last);
  let count = 0;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const current = calls[i];
    const currentName = current?.function?.name || current?.name || "";
    if (allowlisted(currentName, allowlist)) break;
    if (fingerprintToolCall(current) !== fingerprint) break;
    if (screen && resultOf(current) !== resultOf(last)) break;
    count += 1;
  }
  return { count, fingerprint, name };
}

export function checkHistoryLoop(messages, settings) {
  const threshold = loopThresholdOf(settings);
  if (!(threshold >= 1)) return { blocked: false, count: 0 };
  const calls = recentAssistantCalls(messages);
  const trail = trailingIdentical(calls, settings?.loopAllowlist, resultsById(messages));
  if (trail.count >= threshold) {
    return { blocked: true, count: trail.count, message: blockedMessage(trail.count) };
  }
  return { blocked: false, count: trail.count };
}

export function extractResponseToolCalls(response) {
  const choice = response?.choices?.[0];
  const calls = choice?.message?.tool_calls || choice?.delta?.tool_calls || [];
  return Array.isArray(calls) ? calls : [];
}

export function checkResponseLoop(messages, response, settings) {
  const threshold = loopThresholdOf(settings);
  if (!(threshold >= 1)) return { blocked: false };
  const incoming = extractResponseToolCalls(response);
  if (!incoming.length) return { blocked: false };
  const history = recentAssistantCalls(messages);
  const resultOf = resultsById(messages);
  for (const call of incoming) {
    const name = call?.function?.name || call?.name || "";
    if (allowlisted(name, settings?.loopAllowlist)) continue;
    const fingerprint = fingerprintToolCall(call);
    let count = 1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (fingerprintToolCall(history[i]) !== fingerprint) break;
      if (isScreenCall(call) && resultOf(history[i]) !== resultOf(history.at(-1))) break;
      count += 1;
    }
    if (count >= threshold) return { blocked: true, count, message: blockedMessage(count) };
  }
  return { blocked: false };
}

export function openaiBlockedJson(model, message) {
  return {
    id: "chatcmpl-stingy-loop",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model || "stingyroute",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: message },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

export function openaiBlockedSse(model, message) {
  const created = Math.floor(Date.now() / 1000);
  const first = {
    id: "chatcmpl-stingy-loop",
    object: "chat.completion.chunk",
    created,
    model: model || "stingyroute",
    choices: [{ index: 0, delta: { role: "assistant", content: message }, finish_reason: null }],
  };
  const last = {
    id: "chatcmpl-stingy-loop",
    object: "chat.completion.chunk",
    created,
    model: model || "stingyroute",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`;
}

export function anthropicBlockedJson(model, message) {
  return {
    id: "msg_stingy_loop",
    type: "message",
    role: "assistant",
    model: model || "stingyroute",
    content: [{ type: "text", text: message }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

export function anthropicBlockedSse(model, message) {
  const start = {
    type: "message_start",
    message: {
      id: "msg_stingy_loop",
      type: "message",
      role: "assistant",
      model: model || "stingyroute",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
  const events = [
    start,
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: message } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
    { type: "message_stop" },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

// Compaction Livelock Guard.
//
// An agent that compacts its context loses the files it just read, reads them
// again, fills the context, and compacts again. Each request only shows the
// reads since the last compaction, so this has to be tracked across requests.

const SESSION_TTL_MS = 30 * 60 * 1000;
const SESSION_MAX = 200;
const DROP_RATIO = 0.6;
const DROP_MIN_TOKENS = 8000;
const DEFAULT_REREAD_THRESHOLD = 3;
const DEFAULT_REREAD_WINDOW = 40;

const READ_TOOLS = new Set(["read", "read_file", "readfile", "read_text_file", "read_multiple_files", "view", "view_file", "open_file", "cat"]);
export const SHELL_TOOLS = new Set(["bash", "shell", "shell_command", "powershell", "terminal", "run_command", "run_terminal_cmd", "execute_command", "exec_command"]);
const MUTATING_NAME = /edit|write|patch|replace|create|delete|remove|insert|append|move|rename/i;
const MUTATING_SHELL = /\bsed\s+(-\w*\s+)*-i|\btee\b|(^|[^0-9&>=-])>{1,2}(?!\s*(\/dev\/null|&|\$null))|\b(mv|rm|cp|patch|truncate|Set-Content|Add-Content|Out-File)\b|\bapply_patch\b|\bgit\s+(checkout|restore|reset|apply|pull|merge|rebase|stash|revert|switch)\b|--(write|fix)\b/i;
const COMPACTION_MARKERS = [
  /this session is being continued from a previous conversation/i,
  /(conversation|context)( history| window)? (was|has been) (compacted|summari[sz]ed|condensed|truncated)/i,
  /summary of (the|our) (previous |prior |earlier )?conversation/i,
  /another language model started to solve this problem/i,
];
const PATH_KEYS = ["file_path", "filepath", "filePath", "path", "target_file", "filename", "file", "notebook_path"];
const RANGE_KEYS = ["offset", "limit", "start_line", "end_line", "line_start", "line_end", "startLine", "endLine", "view_range", "range", "head", "tail", "pages"];

const sessions = new Map();

export function resetCompactionGuard() {
  sessions.clear();
}

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

export function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n");
}

export function parseArgs(call) {
  const raw = call?.function?.arguments ?? call?.arguments;
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" ? value : {};
}

function normalizePath(value) {
  return String(value).trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function pathsOf(args) {
  for (const key of PATH_KEYS) {
    if (typeof args[key] === "string" && args[key].trim()) return [normalizePath(args[key])];
  }
  if (Array.isArray(args.paths)) return args.paths.filter((p) => typeof p === "string" && p.trim()).map(normalizePath);
  return [];
}

// Codex sends shell calls as an argv such as ["bash", "-lc", "cat a.js"].
export function shellCommand(args) {
  const command = args.command ?? args.cmd ?? "";
  if (!Array.isArray(command)) return String(command);
  const flag = command.findIndex((part) => /^(-l?c|-Command)$/i.test(String(part)));
  return flag > 0 && flag === command.length - 2 ? String(command[flag + 1]) : command.join(" ");
}

// Codex prefixes command output with timings, which differ on every run of the same read.
export function stableOutput(text) {
  if (text.startsWith("{")) {
    try {
      const value = JSON.parse(text);
      if (typeof value?.output === "string" && value.metadata) return value.output;
    } catch {
      // Not the JSON wrapper.
    }
  }
  return text.replace(/^(?:(?:Chunk ID|Wall time|Exit code|Process exited|Original token count|Total output lines)\b[^\n]*\n)+(?:Output:\n)?/, "");
}

// Recognizes a command that only prints one file, optionally after a cd. Anything with pipes,
// redirects, globs or several files is left alone. Returns { path, range } or null.
function shellRead(command) {
  const words = command.trim().match(/"[^"]*"|'[^']*'|&&|;|[^\s"';&]+|[&"']/g) || [];
  const unquote = (word) => word.replace(/^(["'])(.*)\1$/, "$2");
  let dir = "";
  if (/^(cd|Set-Location)$/i.test(words[0] || "") && /^(&&|;)$/.test(words[2] || "")) {
    dir = normalizePath(unquote(words[1])).replace(/\/+$/, "");
    words.splice(0, 3);
  }
  const [tool = "", ...rest] = words;
  const name = tool.toLowerCase();
  if (rest.some((word) => !/^["']/.test(word) && /[|;&<>*?]/.test(word))) return null;
  const files = [];
  const range = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if ((name === "get-content" || name === "gc") && word.startsWith("-")) {
      const flag = word.toLowerCase();
      if (flag === "-raw") continue;
      if (flag === "-path" || flag === "-literalpath") continue;
      if (flag === "-encoding") i += 1;
      else if (/^-(totalcount|head|first|tail|last)$/.test(flag)) range.push(flag, rest[++i]);
      else return null;
    } else if ((name === "head" || name === "tail") && word.startsWith("-")) {
      if (/^-n?\d+$/.test(word)) range.push(name, word.replace(/\D/g, ""));
      else if (word === "-n" && /^\+?\d+$/.test(rest[i + 1] || "")) range.push(name, rest[++i]);
      else return null;
    } else if (name === "sed" && word === "-n" && /^(["']?)\d+(,\d+)?p\1$/.test(rest[i + 1] || "")) {
      range.push(unquote(rest[++i]));
    } else if (word.startsWith("-")) {
      return null;
    } else {
      files.push(unquote(word));
    }
  }
  if (!["cat", "type", "get-content", "gc", "head", "tail", "sed"].includes(name) || files.length !== 1) return null;
  if (name === "sed" && !range.length) return null;
  if ((name === "head" || name === "tail") && !range.length) range.push(name, "10");
  let path = normalizePath(files[0]);
  if (dir && !/^(\/|[a-z]:)/i.test(path)) path = `${dir}/${path}`;
  return { path, range: range.join(" ") };
}

// Returns { reads: [{ path, key }], writes: [path], writesAll } for one tool call.
function classifyCall(call) {
  const full = String(call?.function?.name || call?.name || "");
  const name = full.split("__").pop().toLowerCase();
  const args = parseArgs(call);
  const out = { reads: [], writes: [], writesAll: false };

  if (SHELL_TOOLS.has(name)) {
    const command = shellCommand(args);
    if (MUTATING_SHELL.test(command)) {
      out.writesAll = true;
      return out;
    }
    const read = shellRead(command);
    if (read) out.reads.push({ path: read.path, key: read.range ? `${read.path}?${read.range}` : read.path });
    return out;
  }

  const editorView = /^(str_replace_editor|str_replace_based_edit_tool)$/.test(name) && args.command === "view";
  if (READ_TOOLS.has(name) || editorView) {
    // Different line ranges of one file are different reads, so paging never counts as a loop.
    const range = RANGE_KEYS.filter((k) => args[k] != null).map((k) => `${k}=${JSON.stringify(args[k])}`).join("&");
    for (const path of pathsOf(args)) out.reads.push({ path, key: range ? `${path}?${range}` : path });
    return out;
  }

  if (MUTATING_NAME.test(name)) {
    out.writes = pathsOf(args);
    if (!out.writes.length && /patch/.test(name)) out.writesAll = true;
  }
  return out;
}

// True for a shell command that prints one file. Logs are not source, so they do not count.
export function isFileReadCall(call) {
  return classifyCall(call).reads.some((read) => !/\.(log|out)$/i.test(read.path));
}

// Tool calls that already have a result, in history order.
function completedCalls(messages) {
  const results = new Map();
  for (const msg of messages) {
    if (msg?.role === "tool") results.set(msg.tool_call_id, msg);
  }
  const done = [];
  let lastTurn = -1;
  messages.forEach((msg, index) => {
    if (msg?.role !== "assistant") return;
    lastTurn = index;
    if (!Array.isArray(msg.tool_calls)) return;
    for (const call of msg.tool_calls) {
      if (!call?.id || !results.has(call.id)) continue;
      done.push({ call, result: results.get(call.id), turn: index, id: `${call.id}:${digest(fingerprintToolCall(call))}` });
    }
  });
  return { done, lastTurn };
}

// Hash of the newest compaction summary. Tool output is ignored so that a file
// which merely quotes a marker phrase cannot fake a compaction.
export function compactionMarker(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role !== "user" && role !== "system" && role !== "developer") continue;
    const text = messageText(messages[i].content);
    if (COMPACTION_MARKERS.some((re) => re.test(text))) return digest(text);
  }
  return null;
}

function sessionKey(messages, sessionId, client) {
  const system = messages.find((m) => m?.role === "system" || m?.role === "developer");
  // Subagents share a session id but not a system prompt. The billing header line changes per request.
  const prompt = messageText(system?.content).replace(/^x-anthropic-billing-header:.*$/gim, "").trim().slice(0, 2000);
  return digest(JSON.stringify([sessionId || "", client || "", prompt]));
}

function getSession(key, now) {
  for (const [id, entry] of sessions) {
    if (now - entry.lastSeenMs > SESSION_TTL_MS) sessions.delete(id);
  }
  let entry = sessions.get(key);
  if (entry) sessions.delete(key);
  else entry = { tokens: 0, ids: new Set(), seen: new Set(), marker: null, compacted: false, reads: [], hashes: new Map() };
  entry.lastSeenMs = now;
  sessions.set(key, entry);
  while (sessions.size > SESSION_MAX) sessions.delete(sessions.keys().next().value);
  return entry;
}

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function compactionHintMessage(path, count) {
  return `BLOCKED: Compaction loop detected. "${path}" has been read ${count} times since the context was compacted, and it returned the same content each time. Do not read it again just to restore context. Use what you already know, write down your findings and next step, then make the change or ask the user. If you need one detail, search for it or read a narrow line range.`;
}

/**
 * Observe one request. Returns { compacted, detected, blocked, path, count, message }.
 * settings.compactionGuard: "observe" (default, telemetry only), "hint" (also short-circuit) or "off".
 */
export function checkCompactionLivelock(messages, settings = {}, { sessionId = "", client = "", now = Date.now() } = {}) {
  const out = { compacted: false, detected: false, blocked: false };
  const mode = settings.compactionGuard || "observe";
  const threshold = positiveInt(settings.compactionRereadThreshold, DEFAULT_REREAD_THRESHOLD);
  if (mode === "off" || !threshold || !Array.isArray(messages)) return out;
  const window = Math.max(threshold, positiveInt(settings.compactionRereadWindow, DEFAULT_REREAD_WINDOW));

  const session = getSession(sessionKey(messages, sessionId, client), now);
  const tokens = estimateTokensFromBody(messages);
  const { done, lastTurn } = completedCalls(messages);
  const ids = new Set(done.map((item) => item.id));
  const marker = compactionMarker(messages);

  if (session.tokens >= DROP_MIN_TOKENS && tokens <= session.tokens * DROP_RATIO) {
    // A small request alone is not proof: it can be a subagent or a new chat.
    // Require a new summary, or a kept tail of the previous history.
    const newSummary = marker !== null && marker !== session.marker;
    const keptTail = [...ids].some((id) => session.ids.has(id)) && [...session.ids].some((id) => !ids.has(id));
    // Leave the larger baseline in place for unrelated small requests.
    if (!newSummary && !keptTail) return out;
    out.compacted = true;
    session.compacted = true;
  }
  // Kept calls stay counted once. Ids that left the history may be reused by the provider.
  session.seen = new Set([...session.seen].filter((id) => ids.has(id)));
  session.tokens = tokens;
  session.ids = ids;
  session.marker = marker;

  for (const item of done) {
    if (session.seen.has(item.id)) continue;
    session.seen.add(item.id);
    const { reads, writes, writesAll } = classifyCall(item.call);
    if (writesAll) session.reads = [];
    else if (writes.length) session.reads = session.reads.filter((read) => !writes.includes(read.path));
    if (item.result.is_error) continue;

    for (const read of reads) {
      // New content means the file changed (or was never seen), so earlier reads do not count.
      // Agents append reminders to read results; those are not file changes.
      const hash = digest(stableOutput(messageText(item.result.content)).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim());
      const previous = session.hashes.get(read.key);
      session.hashes.delete(read.key);
      session.hashes.set(read.key, hash);
      while (session.hashes.size > window * 4) session.hashes.delete(session.hashes.keys().next().value);
      if (previous && previous !== hash) session.reads = session.reads.filter((r) => r.key !== read.key);
      if (!session.compacted) continue;

      session.reads.push({ path: read.path, key: read.key });
      session.reads = session.reads.slice(-window);
      const count = session.reads.filter((r) => r.key === read.key).length;
      if (count < threshold) continue;
      // Start over so one loop is reported once and the next request can proceed.
      session.reads = session.reads.filter((r) => r.key !== read.key);
      out.detected = true;
      out.path = read.path;
      out.count = count;
      // Only interrupt the turn in progress, never a later user message.
      if (mode === "hint" && item.turn === lastTurn) {
        out.blocked = true;
        out.message = compactionHintMessage(read.path, count);
      }
    }
  }
  return out;
}
