import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { stdin } from "node:process";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS, atomicWriteJson, ensureHome, loadConfig, stingyHome } from "./config.js";
import { classifyContentKind, optimizeText, sortKeysDeep, estimateTokensFromText, redactSecrets } from "./optimizer.js";
import { writeBlob } from "./blobs.js";
import { filterCliOutput } from "./cli-filters.js";
import { SNAPSHOT_TEXT, filterDomText, outlinePage } from "./dom-filter.js";
import { forgetRead, forgetSession, observeRead, readTarget, screenTarget } from "./reread.js";
import { countSubagentStart, countToolCall, endedNote, finishSubagent, subagentLimit, untoldEnds } from "./subagent-limits.js";
import { checkedMessage, noteCall, withChanged } from "./checked.js";
import { findProgram } from "./find-binary.js";
import { exposedSecret, forAgent, forUser, isEnvFile, secretIn } from "./secret-guard.js";
import { changedBy, noteNow, nowCards } from "./now.js";
import { changedSince, copyBefore, hasCopy } from "./undo.js";
import { EXPLAIN_TOOL, SESSION_NOTE, afterCall, askingNote, beforeCall, canAsk, canChange, holdBack, isUsers, patchFiles, refOf, shellWrites } from "./explain-first.js";
import { BLIND_REPEATS, BROWSER_TOOL, near, screenAction, showsScreen } from "./screen-actions.js";
import { updateNotice } from "./update-check.js";
import { noteLongChat, resumeNotice, transcriptTokens } from "./long-chat.js";

const TARGETS = new Set(["claude", "copilot", "cursor", "codex", "antigravity", "gemini-cli"]);
const LOOP_TTL_MS = 5 * 60 * 1000;
const LOOP_MAX = 200;
const TEXT_FIELDS = ["stdout", "stderr", "content", "text", "output", "result"];
const HOOK_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_BIN = path.join(HOOK_ROOT, "bin", "stingyroute.js");
const SUBAGENT_FILE = "hook-subagents.json";
const LOOP_LOCK_WAIT_MS = 8000;
const LOOP_LOCK_STALE_MS = 15000;

export function hookHomeFile(name) {
  return path.join(stingyHome(), name);
}

const KEPT_FILE = "hook-settings.json";

function keptSettings() {
  try {
    const { settings } = readHookJsonFile(hookHomeFile(KEPT_FILE), {});
    return settings && typeof settings === "object" ? settings : null;
  } catch {
    return null;
  }
}

// Saves the settings (never keys or providers) of a config file that loads, when they have changed.
function keepSettings(config) {
  try {
    if (config.runtime.zeroConfig) return;
    const settings = JSON.parse(JSON.stringify(config.settings));
    if (JSON.stringify(settings) !== JSON.stringify(keptSettings())) atomicWriteJson(hookHomeFile(KEPT_FILE), { settings });
  } catch {
    // The config itself loaded, so this call has what it needs.
  }
}

export function loadHookConfig() {
  try {
    const config = loadConfig();
    keepSettings(config);
    return config;
  } catch (err) {
    // One typo must not switch every limit off, so the last settings that worked stay in force.
    const kept = keptSettings();
    return {
      problem: `StingyRoute cannot use its settings: ${redactSecrets(String(err.message)).slice(0, 300).replace(/\.$/, "")}. ${kept ? "Until this is fixed, the last settings that worked stay in force." : "Until this is fixed, the built-in defaults apply, and your own limits do not."}`,
      settings: { ...DEFAULT_SETTINGS, ...kept, cheapDigests: { ...DEFAULT_SETTINGS.cheapDigests, enabled: false } },
      runtime: {
        port: 8787,
        blobSpilloverDir: path.join(stingyHome(), "blobs"),
        proxyApiKey: "",
      },
    };
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function stripBom(text) {
  const value = String(text || "");
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function assignOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function readHookJsonFile(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    throw new Error(`${file} is damaged. Fix the JSON or move the file aside, then start again.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} is damaged. Fix the JSON or move the file aside, then start again.`);
  }
  return parsed;
}

// Counts and streaks can be made again, so a damaged file is set aside and the guard goes on with an empty one.
// Kept throwing, it would switch the guard off at every call.
function readTracking(file) {
  try {
    const parsed = readHookJsonFile(file, { entries: [] });
    if (Array.isArray(parsed.entries)) return parsed;
  } catch (err) {
    if (!/is damaged/.test(err.message)) throw err;
  }
  fs.renameSync(file, `${file}.damaged`);
  return { entries: [] };
}

function withHookLock(lockFile, fn) {
  ensureHome();
  const deadline = Date.now() + LOOP_LOCK_WAIT_MS;
  let fd = null;
  while (fd == null) {
    try {
      fd = fs.openSync(lockFile, "wx");
      fs.writeFileSync(fd, String(process.pid));
    } catch (err) {
      if (fd != null) {
        try {
          fs.closeSync(fd);
        } catch {
          // The exclusive create succeeded, then the pid write failed.
        }
        fd = null;
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // Another waiter may already have replaced this lock.
        }
      }
      if (err.code !== "EEXIST" && err.code !== "EPERM" && err.code !== "EBUSY" && err.code !== "EACCES") throw err;
      try {
        const rawHolder = String(fs.readFileSync(lockFile, "utf8")).trim();
        const holder = Number(rawHolder);
        let ageMs = 0;
        try {
          ageMs = Date.now() - fs.statSync(lockFile).mtimeMs;
        } catch {
          ageMs = LOOP_LOCK_STALE_MS + 1;
        }
        const incomplete = !rawHolder || !Number.isInteger(holder) || holder <= 0;
        const stale = incomplete ? ageMs > LOOP_LOCK_STALE_MS : (!pidAlive(holder) || ageMs > LOOP_LOCK_STALE_MS);
        if (stale) {
          try {
            const again = String(fs.readFileSync(lockFile, "utf8")).trim();
            if (again === rawHolder) fs.unlinkSync(lockFile);
          } catch {
            // The stale lock disappeared before this process removed it.
          }
          continue;
        }
      } catch {
        // The lock vanished between EEXIST and the holder read.
      }
      if (Date.now() > deadline) throw new Error(`Could not lock ${lockFile}`);
      sleepMs(10 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor may already be closed.
    }
    try {
      const holder = Number(String(fs.readFileSync(lockFile, "utf8")).trim());
      if (holder === process.pid) fs.unlinkSync(lockFile);
    } catch {
      // No lock, or another process already replaced it.
    }
  }
}

export function readHookState() {
  const parsed = readHookJsonFile(hookHomeFile("hook-state.json"), {});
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

function loopReason({ count, turns }) {
  if (turns) return `BLOCKED by StingyRoute: the same two tool calls took turns ${count} times and nothing changed. Change approach.`;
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

function resolveToolArgs(value) {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (typeof value === "string" && !value.trim()) return { ok: true, value: {} };
  return parseToolArgs(value);
}

export function identifyHookCall(target, payload = {}) {
  const body = payload && typeof payload === "object" ? payload : {};
  if (target === "antigravity" && body.toolCall && typeof body.toolCall === "object") {
    const name = String(body.toolCall.name || "").trim();
    const args = resolveToolArgs(body.toolCall.args);
    if (!name || !args.ok) return null;
    return { name, input: args.value };
  }
  if (target === "copilot") {
    const name = String(body.toolName || body.tool_name || "").trim();
    const raw = body.toolArgs !== undefined ? body.toolArgs : body.tool_input;
    const args = resolveToolArgs(raw);
    if (!name || !args.ok) return null;
    return { name, input: args.value };
  }
  const name = String(body.tool_name || body.toolName || body.tool || "").trim();
  const raw = body.tool_input !== undefined ? body.tool_input : body.toolInput !== undefined ? body.toolInput : body.input;
  const args = resolveToolArgs(raw);
  if (!name || !args.ok) return null;
  return { name, input: args.value };
}

// Waiting on something is not a loop, although every call looks the same.
const WAIT_TOOL = /^(TaskOutput|BashOutput|AgentOutputTool|Monitor|Sleep)$/;
const WAIT_COMMAND = /(^|[;&|]\s*)(sleep|Start-Sleep|wait|gh (run|pr checks))\b/i;

function isWaiting(name, input) {
  return WAIT_TOOL.test(name) || WAIT_COMMAND.test(commandOf(input));
}

// A repeated call that gives a new result is making progress, so its streak starts again.
function noteLoopResult(payload) {
  const call = identifyHookCall("claude", payload);
  if (!call) return;
  const screen = screenAction(call.name, call.input);
  const hash = loopHash(call.name, screen?.input ?? call.input);
  const answer = payload.tool_response ?? payload.tool_output ?? payload.error ?? null;
  // "Clicked at 512, 300" says nothing about the screen, so every such answer counts as the same.
  const blind = Boolean(screen) && !showsScreen(answer);
  const text = blind ? "" : JSON.stringify(answer);
  const short = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
  const result = short(text);
  // How long a run took says nothing about progress. Test runners print it as "1.2 ms" or as "duration_ms 1.2".
  const settled = short(text.replace(/\\[nrt]/g, " ").replace(/\bduration(?:_ms)?\b[\s:=]*\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?|m|min|minutes?)\b/g, ""));
  const scope = loopScope(payload);
  updateStore("hook-loops.json", (entries) => {
    const last = entries.findLast((entry) => String(entry.scope || "") === scope);
    if (last?.hash !== hash || !near(last.place, screen?.at)) return entries;
    if (last.count > 1 && last.previous && last.previous !== settled) last.count = 1;
    last.result = result;
    if (blind) last.blind = true;
    else delete last.blind;
    last.settled = settled;
    return entries;
  });
}

function loopHash(toolName, toolInput) {
  return crypto.createHash("sha256").update(`${toolName}\n${canonicalInput(toolInput)}`).digest("hex");
}

function firstScopeId(...values) {
  for (const value of values) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

export function loopScope(payload = {}) {
  const body = payload && typeof payload === "object" ? payload : {};
  const scope = firstScopeId(
    body.session_id,
    body.sessionId,
    body.conversation_id,
    body.conversationId,
    body.rootConversationId,
    body.thread_id,
    body.cwd,
  );
  // Subagents share the session id, and several of them may open the same file at once.
  return body.agent_id ? `${scope}\n${body.agent_id}` : scope;
}

const sameCall = (a, b) => a.hash === b.hash && near(a.place, b.place);

// Two calls that take turns, each with the same result every time. Returns how often this one would now have run, or 0.
function takingTurns(entries, call, threshold) {
  const rounds = Math.max(3, threshold, entries.slice(-2).every((entry) => entry.blind) ? BLIND_REPEATS : 0);
  const past = entries.slice(-2 * (rounds - 1));
  if (past.length < 2 * (rounds - 1) || !sameCall(past.at(-2), call) || sameCall(past.at(-1), call)) return 0;
  return past.every((entry, i) => entry.settled && (i < 2 || (sameCall(entry, past[i - 2]) && entry.settled === past[i - 2].settled))) ? rounds : 0;
}

export function recordHookLoop(toolName, toolInput, settings = {}, now = Date.now(), scope = "") {
  ensureHome();
  const file = hookHomeFile("hook-loops.json");
  return withHookLock(hookHomeFile("hook-loops.json.lock"), () => {
    const parsed = readTracking(file);
    const entries = (Array.isArray(parsed.entries) ? parsed.entries : []).filter((entry) => now - Number(entry.at || 0) <= LOOP_TTL_MS);
    const screen = screenAction(toolName, toolInput);
    const call = { hash: loopHash(toolName, screen?.input ?? toolInput), ...(screen?.at ? { place: screen.at } : {}) };
    const threshold = settings.loopThreshold ?? 3;
    if (!threshold || allowlisted(toolName, settings.loopAllowlist)) {
      atomicWriteJson(file, { entries: entries.slice(-LOOP_MAX) });
      return { blocked: false, count: 0 };
    }
    // Streaks belong to one session, so another session's calls neither extend nor reset them.
    const last = entries.findLast((entry) => String(entry.scope || "") === scope);
    let count = 1;
    if (last && sameCall(last, call)) count = Number(last.count || 0) + 1;
    const turns = takingTurns(entries.filter((entry) => String(entry.scope || "") === scope), call, threshold);
    // Without a sign of what an action did, a few repeats are ordinary work, such as scrolling.
    const limit = screen && (count === 1 || last.blind || !last.result) ? Math.max(BLIND_REPEATS, threshold) : threshold;
    entries.push({ ...call, count, at: now, scope, ...(count > 1 && last.settled ? { previous: last.settled } : {}) });
    atomicWriteJson(file, { entries: entries.slice(-LOOP_MAX) });
    if (count < limit && turns) return { blocked: true, count: turns, turns: true };
    return { blocked: count >= limit, count };
  });
}

function meaningful(rawChars, savedChars, redacted) {
  if (redacted) return true;
  if (savedChars >= 200) return true;
  return rawChars > 0 && savedChars / rawChars >= 0.05;
}

// A web page as a browser tool gives it. Cutting out its middle would hide the button the agent is looking for, so a page
// loses clutter instead, and a long one its long texts too. HTML loses its scripts and styles, and can still be cut.
function optimizePage(text, toolName, config, blobDir) {
  if (!BROWSER_TOOL.test(toolName)) return null;
  const clean = redactSecrets(text);
  const filtered = filterDomText(clean);
  if (!SNAPSHOT_TEXT.test(clean) && filtered === clean) return null;
  const max = config.settings?.singleToolMaxChars ?? 12000;
  const outline = max > 0 && filtered.length > max ? outlinePage(clean) : null;
  const short = outline && outline.length < filtered.length * 0.9
    ? `${outline}\n[StingyRoute left out empty levels and the ends of long texts. Every button, link and field is here. Full page: blob:${writeBlob(clean, blobDir)}; use read_blob to inspect]`
    : filtered;
  return { text: short, whole: SNAPSHOT_TEXT.test(clean), redacted: clean !== text };
}

function optimizeString(text, toolName, config, command = "") {
  const blobDir = config.runtime?.blobSpilloverDir || path.join(stingyHome(), "blobs");
  const page = optimizePage(text, toolName, config, blobDir);
  if (page?.whole) return { text: page.text, redacted: page.redacted, rawChars: text.length, savedChars: Math.max(0, text.length - page.text.length) };
  const filtered = page ? { text: page.text, lossy: true } : config.settings?.cliFilters === false ? null : filterCliOutput(text, { toolName, command });
  let input = filtered ? filtered.text : text;
  if (filtered?.lossy) input += `\n[StingyRoute compacted this output; full raw output saved: blob:${writeBlob(redactSecrets(text), blobDir)}]`;
  const optimized = optimizeText(input, {
    contentKind: classifyContentKind(toolName),
    compression: "aggressive",
    redact: true,
    // A subagent's report is already a summary, and its conclusion is what the caller asked for.
    singleToolMaxChars: filtered?.keepAll || /^(Agent|Task)$/.test(toolName) ? 0 : config.settings?.singleToolMaxChars ?? 12000,
    blobDir,
  });
  if (!filtered) return optimized;
  return {
    ...optimized,
    redacted: optimized.redacted || redactSecrets(text) !== text,
    rawChars: text.length,
    savedChars: Math.max(0, text.length - optimized.text.length),
  };
}

// The shell command behind a tool call, used to pick a filter.
function commandOf(input) {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return "";
    }
  }
  return typeof value?.command === "string" ? value.command : "";
}

function updateRereads(fn) {
  ensureHome();
  const file = hookHomeFile("hook-reads.json");
  return withHookLock(`${file}.lock`, () => {
    const parsed = readTracking(file);
    const { entries, reference = null } = fn(Array.isArray(parsed.entries) ? parsed.entries : []);
    atomicWriteJson(file, { entries });
    return reference;
  });
}

// A locked read, change, write of one { entries } file in the StingyRoute home, for the digest state.
function updateStore(name, fn) {
  ensureHome();
  const file = hookHomeFile(name);
  withHookLock(`${file}.lock`, () => {
    const parsed = readTracking(file);
    atomicWriteJson(file, { entries: fn(Array.isArray(parsed.entries) ? parsed.entries : []) });
  });
}

// A limit that cannot be counted right now must not stop the loop check after it.
function tryUpdate(name, fn) {
  try {
    updateStore(name, fn);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
  }
}

function denySubagentStart(payload, tool, settings) {
  const limits = settings?.subagentLimits;
  if (limits?.maxPerSession == null || !/^(Agent|Task)$/.test(tool)) return "";
  let deny = "";
  tryUpdate(SUBAGENT_FILE, (entries) => {
    const counted = countSubagentStart(entries, { session: String(payload.session_id || ""), limits, now: Date.now() });
    deny = counted.deny;
    return counted.entries;
  });
  return deny;
}

// Tells the caller about subagents that were ended, once.
function takeEndedNote(payload) {
  const about = { session: String(payload.session_id || ""), main: !payload.agent_id, result: payload.tool_response?.agentId };
  let entries;
  try {
    entries = readHookJsonFile(hookHomeFile(SUBAGENT_FILE), {}).entries;
  } catch {
    return "";
  }
  if (!Array.isArray(entries) || !untoldEnds(entries, about).length) return "";
  let note = "";
  tryUpdate(SUBAGENT_FILE, (current) => {
    const ended = untoldEnds(current, about);
    if (ended.length) note = endedNote(ended);
    return current.map((entry) => (ended.includes(entry) ? { ...entry, untold: undefined } : entry));
  });
  return note;
}

// The user sees a broken config at most every 30 minutes, and not at each tool call.
function problemDue() {
  let due = false;
  tryUpdate("hook-notices.json", (entries) => {
    due = !entries.some((entry) => Date.now() - Number(entry.at || 0) < 30 * 60 * 1000);
    return due ? [{ at: Date.now() }] : entries;
  });
  return due;
}

function longChatNotice(payload, settings) {
  const limit = settings?.longChatWarning;
  const tokens = limit > 0 && !payload.agent_id ? transcriptTokens(payload.transcript_path) : 0;
  if (!tokens) return "";
  let message = "";
  tryUpdate("hook-long-chats.json", (entries) => {
    const noted = noteLongChat(entries, { session: String(payload.session_id || ""), tokens, limit, now: Date.now() });
    message = noted.message;
    return noted.entries;
  });
  return message;
}

// What Claude Code gets on top of the normal answer: notes for the agent and messages for the user.
function addNotes({ event, payload, config }, result) {
  const messages = [];
  if (config.problem && (event === "session-start" || event === "pre-tool") && problemDue()) messages.push(config.problem);
  if (event === "session-start") messages.push(updateNotice({ settings: config.settings, daily: true }), config.settings?.longChatWarning > 0 ? resumeNotice(payload) : "");
  if (event === "stop") messages.push(config.settings?.explainFirst === true ? checkedNotice(payload) : "", longChatNotice(payload, config.settings));
  const systemMessage = messages.filter(Boolean).join("\n");
  const starts = event === "session-start" && config.settings?.explainFirst === true && canAsk(payload);
  const note = starts ? SESSION_NOTE : event === "pre-tool" || event === "post-tool" ? takeEndedNote(payload) : "";
  if (!systemMessage && !note) return result;
  const stdout = { ...result.stdout, ...(systemMessage ? { systemMessage } : {}) };
  if (note) {
    const own = stdout.hookSpecificOutput;
    stdout.hookSpecificOutput = { hookEventName: { "pre-tool": "PreToolUse", "post-tool": "PostToolUse", "session-start": "SessionStart" }[event], ...own, additionalContext: [own?.additionalContext, note].filter(Boolean).join("\n") };
  }
  return { ...result, stdout };
}

export async function answerHook({ target, event, payload, config = loadHookConfig() }) {
  // Before the answer, because that notes what was agreed to and which files it now covers.
  if (event === "post-tool") trackNow({ target, event, payload });
  const result = await handleHookEventWithDigests({ target, event, payload, config });
  if (event !== "post-tool") trackNow({ target, event, payload }, result.stdout);
  if (target !== "claude") return result;
  try {
    return addNotes({ event, payload, config }, result);
  } catch {
    return result;
  }
}

// Counts a Claude Code subagent's tool call against its limit. The main agent has no agent_id and is never limited.
function countSubagentCall(payload, tool, settings) {
  const limits = settings?.subagentLimits;
  if (!payload.agent_id || subagentLimit(limits, payload.agent_type, "maxToolCalls") === null) return null;
  let verdict = null;
  tryUpdate(SUBAGENT_FILE, (entries) => {
    const counted = countToolCall(entries, {
      scope: loopScope(payload), session: String(payload.session_id || ""), agent: String(payload.agent_id), type: String(payload.agent_type || ""), tool, limits, now: Date.now(),
    });
    verdict = counted.verdict;
    return counted.entries;
  });
  return verdict;
}

// Subagents that reached their tool call limit in the last day, newest first.
export function subagentStops() {
  try {
    const { entries } = readHookJsonFile(hookHomeFile(SUBAGENT_FILE), { entries: [] });
    return (Array.isArray(entries) ? entries : []).filter((entry) => entry?.hitAt && Date.now() - entry.hitAt <= 24 * 60 * 60 * 1000).sort((a, b) => b.hitAt - a.hitAt).slice(0, 50)
      .map(({ kind = "calls", session, agent, type, max, hitAt }) => ({ kind, session, agent, type, max, at: new Date(hitAt).toISOString() }));
  } catch {
    return [];
  }
}

// Returns a Read response that points at the earlier identical read, or null to leave the read alone.
function rereadOutput(payload, config) {
  if (config.settings?.rereadReferences === false) return null;
  const target = readTarget(payload);
  if (!target) return null;
  let reference;
  try {
    reference = updateRereads((entries) => observeRead(entries, target));
  } catch {
    // Tracking must never cost the agent its file content.
    return null;
  }
  if (!reference) return null;
  const response = payload.tool_response;
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: { ...response, file: { ...response.file, content: reference, numLines: 1 } },
    },
    _stats: { rawChars: target.content.length, savedChars: Math.max(0, target.content.length - reference.length), redacted: false, reread: true },
  };
}

function redactNested(value, stats) {
  if (typeof value === "string") {
    const cleaned = redactSecrets(value);
    if (cleaned !== value) stats.redacted = true;
    return cleaned;
  }
  if (Array.isArray(value)) return value.map((item) => redactNested(item, stats));
  if (!value || typeof value !== "object") return value;
  const next = {};
  for (const key of Object.keys(value)) assignOwn(next, key, redactNested(value[key], stats));
  return next;
}

function slimValue(value, toolName, config, stats, command = "") {
  if (typeof value === "string") {
    const optimized = optimizeString(value, toolName, config, command);
    stats.rawChars += optimized.rawChars;
    stats.savedChars += optimized.savedChars;
    stats.redacted = stats.redacted || optimized.redacted;
    return optimized.text;
  }
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return slimValue(part, toolName, config, stats, command);
      if (part && typeof part === "object") {
        const next = {};
        for (const key of Object.keys(part)) {
          assignOwn(
            next,
            key,
            key === "text" && typeof part.text === "string"
              ? slimValue(part.text, toolName, config, stats, command)
              : redactNested(part[key], stats),
          );
        }
        return next;
      }
      return part;
    });
  }
  if (!value || typeof value !== "object") return value;
  const next = {};
  const compressed = new Set(TEXT_FIELDS);
  for (const key of Object.keys(value)) {
    let copied = value[key];
    if (compressed.has(key)) {
      if (typeof copied === "string") copied = slimValue(copied, toolName, config, stats, command);
      else if (Array.isArray(copied)) copied = slimValue(copied, toolName, config, stats, command);
      else if (copied && typeof copied === "object") copied = redactNested(copied, stats);
    } else {
      copied = redactNested(copied, stats);
    }
    assignOwn(next, key, copied);
  }
  if (stats.redacted && Object.prototype.hasOwnProperty.call(next, "uncutOutputNote")) delete next.uncutOutputNote;
  return next;
}

// A screenshot that is the same as the one before it. The words around it stay.
function sameScreen(payload, config) {
  const raw = payload.tool_response;
  if (config.settings?.rereadReferences === false || !BROWSER_TOOL.test(payload.tool_name || "") || !Array.isArray(raw)) return null;
  const images = raw.filter((part) => part?.type === "image");
  const target = screenTarget(payload, images);
  if (!target) return null;
  let same;
  try {
    same = updateRereads((entries) => observeRead(entries, target));
  } catch {
    return null;
  }
  if (!same) return null;
  const note = { type: "text", text: "[StingyRoute: the screen is exactly the same as in your previous screenshot, so nothing visible has changed. Take another screenshot to see it in full.]" };
  let noted = false;
  return raw.flatMap((part) => {
    if (part?.type !== "image") return [part];
    if (noted) return [];
    noted = true;
    return [note];
  });
}

function claudeOutput(payload, config) {
  const toolName = payload.tool_name || payload.toolName || "";
  const raw = payload.tool_response ?? payload.tool_output;
  if (raw == null) return {};
  const reread = rereadOutput(payload, config);
  if (reread) return reread;
  // File contents stay exact. A placeholder in place of a key could be written back over the real one.
  if (/^(Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit)$/.test(toolName)) return {};
  const stats = { rawChars: 0, savedChars: 0, redacted: false };
  const unchanged = sameScreen(payload, config);
  const cleaned = slimValue(unchanged || raw, toolName, config, stats, commandOf(payload.tool_input));
  if (unchanged) return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: cleaned }, _stats: stats };
  // Claude Code already saved this output to a file and sends only a short preview, so trimming saves nothing.
  if (raw.persistedOutputPath) stats.savedChars = 0;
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
  const optimized = optimizeString(raw, toolName, config, commandOf(payload.toolArgs ?? payload.tool_input));
  if (!meaningful(optimized.rawChars, optimized.savedChars, optimized.redacted)) return {};
  return {
    modifiedResult: { resultType: payload.toolResult?.resultType || "success", textResultForLlm: optimized.text },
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

function parseCursorToolOutput(raw) {
  if (typeof raw !== "string") return { ok: true, value: raw };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ok: false, value: null };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: null };
  }
}

function cursorOutput(payload, config) {
  if (!isCursorMcp(payload)) return {};
  const toolName = payload.tool_name || payload.toolName || "mcp";
  const incoming = payload.tool_output ?? payload.tool_response;
  if (incoming == null) return {};
  const parsed = parseCursorToolOutput(incoming);
  if (!parsed.ok) return {};
  const raw = parsed.value;
  const stats = { rawChars: 0, savedChars: 0, redacted: false };
  let cleaned;
  cleaned = slimValue(raw, toolName, config, stats);
  if (!meaningful(stats.rawChars, stats.savedChars, stats.redacted)) return {};
  return { updated_mcp_tool_output: cleaned, _stats: stats };
}

function denyPayload(target, reason) {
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

function persistHookMetrics(args) {
  try {
    recordHookMetrics(args);
  } catch {
    // A metrics write must not override a loop-breaker deny or a successful rewrite.
  }
}

const EXPLAIN_FILE = "hook-explain.json";

// The popup for "explain first", or null when this call needs none.
function explainPopup(payload, { name, input }) {
  if (!canAsk(payload)) return null;
  let verdict = null;
  tryUpdate(EXPLAIN_FILE, (entries) => {
    const judged = beforeCall(entries, { session: loopSession(payload), prompt: String(payload.prompt_id || ""), tool: name, input, cwd: payload.cwd, now: Date.now() });
    verdict = judged.verdict;
    return judged.entries;
  });
  return verdict && { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: verdict.decision, permissionDecisionReason: verdict.reason } };
}

const NOW_FILE = "hook-now.json";
const entriesOf = (name) => {
  const { entries } = readTracking(hookHomeFile(name));
  return Array.isArray(entries) ? entries : [];
};
const NOW_EVENTS = new Set(["prompt", "asking", "pre-tool", "post-tool", "tool-failed", "stop", "notification", "session-end"]);

// Keeps what "Right now" shows. It must never disturb the agent, so a failure here is only written to the log.
function trackNow({ target, event, payload }, stdout) {
  if ((target !== "claude" && target !== "codex") || !NOW_EVENTS.has(event)) return;
  try {
    const call = event === "pre-tool" || event === "post-tool" ? identifyHookCall(target, payload) : null;
    const { session, prompt } = requestOf(payload);
    const files = event === "post-tool" && call ? changedBy({ tool: call.name, input: call.input, response: payload.tool_response, cwd: payload.cwd }) : [];
    const about = {
      session, prompt, target, root: projectOf(payload), event, files, now: Date.now(),
      tool: call?.name || "", type: String(payload.notification_type || ""), background: Boolean(payload.background_tasks?.length),
      asks: stdout?.hookSpecificOutput?.permissionDecision === "ask",
      agreed: files.length ? entriesOf(EXPLAIN_FILE).find((entry) => entry.session === session) || null : null,
    };
    // Most calls change nothing here, and then nothing is locked or written.
    if (noteNow(entriesOf(NOW_FILE), about)) updateStore(NOW_FILE, (entries) => noteNow(entries, about) || entries);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
  }
}

// Called by the plugin around its own question, which no hook sees.
export function noteAsking({ session, cwd, prompt = "", why }) {
  if (why) updateStore(NOW_FILE, (entries) => {
    const old = entries.find((entry) => entry.session === session);
    const noted = noteNow(entries, { session, prompt: old?.prompt || prompt, target: "claude", root: old?.root || cwd, event: "pre-tool", asks: true, now: Date.now() }) || entries;
    return noted.map((entry) => (entry.session === session ? { ...entry, why } : entry));
  });
}

// Whether the plugin itself asks in this session.
export const hooksAsk = (session, settings) => settings?.explainFirst === true && entriesOf(NOW_FILE).some((entry) => entry.session === session);

export function readNow({ fleet = [], watched = [], now = Date.now() } = {}) {
  return nowCards({ entries: entriesOf(NOW_FILE), explained: entriesOf(EXPLAIN_FILE), checked: entriesOf(CHECKED_FILE), fleet, watched, now, copied: (entry) => Boolean(entry.root) && hasCopy(entry.root, entry) });
}

const CHECKED_FILE = "hook-checked.json";
const SECRETS_FILE = "hook-secrets.json";
// Claude Code may move into a subfolder, so its own name for the project comes first.
const projectOf = (payload) => process.env.CLAUDE_PROJECT_DIR || payload.cwd || "";
const requestOf = (payload) => ({ session: loopSession(payload), prompt: String(payload.prompt_id || payload.turn_id || "") });

// Saves the project before the first call of a request that could change it. Returns a message when that failed.
function saveCopy(payload, tool) {
  if (!canChange(tool) || !projectOf(payload)) return "";
  try {
    const { session, prompt } = requestOf(payload);
    const entries = readTracking(hookHomeFile(EXPLAIN_FILE)).entries;
    const agreed = (Array.isArray(entries) ? entries : []).find((entry) => entry.session === session && (entry.prompt === null || entry.prompt === prompt));
    return copyBefore({ root: projectOf(payload), session, prompt, title: agreed?.title || "" });
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return "";
  }
}

// The keys that this call would show to others, or null.
function findExposed({ name, input }, cwd) {
  const command = String(Array.isArray(input?.command) ? input.command.join("\n") : input?.command || "");
  if (name === "apply_patch") {
    // The added lines, file by file.
    for (const part of command.split(/^(?=\*\*\* (?:Add|Update) File: )/m)) {
      const [file] = patchFiles(part);
      const found = file && isUsers(file, cwd) && exposedSecret(file, part.split("\n").filter((line) => line.startsWith("+")).map((line) => line.slice(1)).join("\n"));
      if (found) return found;
    }
    return null;
  }
  const file = input?.file_path || input?.notebook_path;
  if (typeof file === "string") {
    const text = [input.content, input.new_string, input.new_source, ...(Array.isArray(input.edits) ? input.edits.map((edit) => edit?.new_string) : [])].filter((item) => typeof item === "string").join("\n");
    return isUsers(file, cwd) ? exposedSecret(file, text) : null;
  }
  if (name !== "Bash" && name !== "PowerShell") return null;
  if (/\bgit\s+add\b[^|;&\n]*\s(?:-A\b|--all\b|\.(?:\s|$|\/)|\S*\.env)/.test(command)) {
    const git = findProgram("git");
    for (const env of git && cwd ? fs.readdirSync(cwd).filter(isEnvFile) : []) {
      const kind = secretIn(fs.readFileSync(path.join(cwd, env), "utf8"));
      if (kind && spawnSync(git, ["check-ignore", "-q", "--", env], { cwd, timeout: 3000, windowsHide: true }).status === 1) return { kind, file: env, name: "", added: true };
    }
  }
  const target = shellWrites(command, cwd) && />{1,2}\s*["']?([^\s"'|;&<>]+)/.exec(command)?.[1];
  return target && isUsers(target, cwd) ? exposedSecret(target, command) : null;
}

// Claude is told how to do it better first. When it tries the same again, the user decides.
function guardSecret(target, payload, call) {
  try {
    const found = findExposed(call, payload.cwd);
    if (!found) return null;
    const key = [loopSession(payload), found.file, found.kind, found.name].join("|");
    let again = false;
    updateStore(SECRETS_FILE, (entries) => {
      again = entries.some((entry) => entry.key === key);
      return [...entries.filter((entry) => entry.key !== key && Date.now() - entry.at < 86400000), { key, at: Date.now() }].slice(-100);
    });
    if (again && target === "claude" && canAsk(payload)) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: forUser(found, payload.cwd) } };
    return denyPayload(target, found.added ? `StingyRoute: ${found.file} holds ${found.kind}, and git would save it with the code, where others may read it. Add ${found.file} to .gitignore first. If git already has it, run "git rm --cached ${found.file}", and tell the user to replace the key if the code was ever shared.` : forAgent(found, payload.cwd));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return null;
  }
}

function noteChecked(payload, failed) {
  // A subagent works on the same files, so its changes and checks count as well.
  const call = identifyHookCall("claude", payload);
  if (!call) return;
  const file = call.input?.file_path || call.input?.notebook_path;
  if (typeof file === "string" && !isUsers(file, payload.cwd)) return;
  const writes = call.name === "Bash" || call.name === "PowerShell" ? shellWrites(call.input?.command, payload.cwd) : false;
  const note = (entries) => noteCall(entries, { ...requestOf(payload), tool: call.name, input: call.input, response: payload.tool_response, failed, writes, now: Date.now() });
  const entries = entriesOf(CHECKED_FILE);
  if (note(entries) !== entries) tryUpdate(CHECKED_FILE, note);
}

function checkedNotice(payload) {
  // Work in the background is not over yet, and nobody reads this in a background run.
  if (payload.agent_id || payload.background_tasks?.length || !canAsk(payload)) return "";
  const saved = readTracking(hookHomeFile(CHECKED_FILE)).entries;
  let entries = Array.isArray(saved) ? saved : [];
  try {
    if (projectOf(payload)) entries = withChanged(entries, requestOf(payload), changedSince(projectOf(payload), requestOf(payload)), projectOf(payload));
  } catch {
    // Too large to look through in time: what the calls named still counts.
  }
  const message = checkedMessage(entries, requestOf(payload));
  return message && projectOf(payload) && hasCopy(projectOf(payload), requestOf(payload)) ? `${message} To go back, say: "Undo that."` : message;
}

// The user agreed in the plugin's own question, which does not know the id of the request.
export function noteAgreed({ session, cwd, input }) {
  updateStore(EXPLAIN_FILE, (entries) => afterCall(entries, { session: String(session || ""), prompt: null, tool: EXPLAIN_TOOL, input, cwd, now: Date.now() }).entries);
}

// Codex: where the held back session of a ref works, or null.
export function heldBack(ref) {
  const entries = readTracking(hookHomeFile(EXPLAIN_FILE)).entries;
  const entry = (Array.isArray(entries) ? entries : []).find((item) => refOf(item.session) === ref);
  return entry ? { session: entry.session, cwd: entry.cwd } : null;
}

function holdCodex(payload, { name, input }) {
  if (!canAsk(payload)) return "";
  let reason = "";
  tryUpdate(EXPLAIN_FILE, (entries) => {
    const judged = holdBack(entries, { session: loopSession(payload), prompt: String(payload.turn_id || ""), tool: name, input, cwd: payload.cwd, now: Date.now() });
    reason = judged.reason;
    return judged.entries;
  });
  return reason;
}

// Codex learns the ref when the session starts, so that it can ask before its first change.
function startCodex(payload) {
  const session = loopSession(payload);
  tryUpdate(EXPLAIN_FILE, (entries) => (entries.some((entry) => entry.session === session) ? entries : [...entries, { session, cwd: payload.cwd, files: [], refused: 0, at: Date.now() }].slice(-100)));
  return { stdout: { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: askingNote(session) } }, exitCode: 0 };
}

function noteExplained(payload) {
  const call = canAsk(payload) ? identifyHookCall("claude", payload) : null;
  if (!call) return "";
  // The plugin's own question also answers "not yet" through this tool, so only its yes counts.
  const answer = JSON.stringify(payload.tool_response ?? "");
  if (call.name.endsWith(EXPLAIN_TOOL) && (answer.includes("NOT AGREED YET") || !answer.includes("The user agreed. Go ahead"))) return "";
  let message = "";
  tryUpdate(EXPLAIN_FILE, (entries) => {
    const noted = afterCall(entries, { session: loopSession(payload), prompt: String(payload.prompt_id || ""), tool: call.name, input: call.input, response: payload.tool_response, cwd: payload.cwd, now: Date.now() });
    message = noted.message;
    return noted.entries;
  });
  return message;
}

// A subagent works on the same request as the session it belongs to.
const loopSession = (payload) => String(payload?.session_id || "");

export function handleHookEvent({ target, event, payload, config = loadHookConfig(), persistMetrics = true }) {
  if (!TARGETS.has(target)) throw new Error(`Unknown hook target: ${target}`);
  if (event === "pre-tool") {
    const identified = identifyHookCall(target, payload);
    if (!identified) {
      if (persistMetrics) persistHookMetrics({ calls: 1, tokensSaved: 0 });
      return { stdout: {}, exitCode: 0 };
    }
    const limited = target === "claude" ? countSubagentCall(payload, identified.name, config.settings) : null;
    if (limited?.deny) {
      if (persistMetrics) persistHookMetrics({ calls: 1, tokensSaved: 0 });
      return { stdout: { ...denyPayload(target, limited.deny), ...(limited.stop ? { continue: false, stopReason: limited.deny } : {}) }, exitCode: 0 };
    }
    const allowed = limited?.warn ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: limited.warn } } : {};
    if (isWaiting(identified.name, identified.input)) return { stdout: allowed, exitCode: 0 };
    const refused = target === "claude" ? denySubagentStart(payload, identified.name, config.settings) : "";
    const explains = !refused && config.settings?.explainFirst === true;
    const secret = explains && (target === "claude" || target === "codex") ? guardSecret(target, payload, identified) : null;
    const popup = secret || (explains && target === "claude" ? explainPopup(payload, identified) : null);
    const held = !secret && explains && target === "codex" ? holdCodex(payload, identified) : "";
    // A change that was held back did not run, so it does not count against the same change after the user's yes.
    const heldBackCall = held || popup?.hookSpecificOutput?.permissionDecision === "deny" || popup?.decision === "block";
    const loop = recordHookLoop(heldBackCall ? `${identified.name} (held back)` : identified.name, identified.input, config.settings || DEFAULT_SETTINGS, Date.now(), loopScope(payload));
    if (persistMetrics) persistHookMetrics({ calls: 1, tokensSaved: 0 });
    if (!loop.blocked) {
      const problem = explains && !refused && !heldBackCall && (target === "claude" || target === "codex") ? saveCopy(payload, identified.name) : "";
      if (problem) return { stdout: { ...(popup || allowed), systemMessage: problem }, exitCode: 0 };
      return { stdout: refused || held ? denyPayload(target, refused || held) : popup || allowed, exitCode: 0 };
    }
    const denied = denyPayload(target, loopReason(loop));
    if (target === "gemini-cli") return denied;
    return { stdout: denied, exitCode: 0 };
  }
  if (event === "session-start" && target === "codex") return config.settings?.explainFirst === true && canAsk(payload) ? startCodex(payload) : { stdout: {}, exitCode: 0 };
  if (event === "tool-failed") {
    if (target === "claude") {
      noteLoopResult(payload);
      noteChecked(payload, true);
    }
    return { stdout: {}, exitCode: 0 };
  }
  if (event === "subagent-stop") {
    if (payload?.agent_id && fs.existsSync(hookHomeFile(SUBAGENT_FILE))) updateStore(SUBAGENT_FILE, (entries) => finishSubagent(entries, loopScope(payload)));
    return { stdout: {}, exitCode: 0 };
  }
  if (event === "pre-compact") {
    // Compaction removes earlier reads from context, so nothing may point back at them.
    if (target === "claude") updateRereads((entries) => ({ entries: forgetSession(entries, payload?.session_id) }));
    return { stdout: {}, exitCode: 0 };
  }
  if (event !== "post-tool") return { stdout: {}, exitCode: 0 };
  if (target === "codex" || target === "antigravity" || target === "gemini-cli") {
    if (persistMetrics) persistHookMetrics({ calls: 1, tokensSaved: 0 });
    return { stdout: {}, exitCode: 0 };
  }
  let result = {};
  if (target === "claude") {
    noteLoopResult(payload);
    result = claudeOutput(payload, config);
    noteChecked(payload, false);
    const message = config.settings?.explainFirst === true ? noteExplained(payload) : "";
    if (message) result = { ...result, systemMessage: message };
  }
  else if (target === "copilot") result = copilotOutput(payload, config);
  else if (target === "cursor") result = cursorOutput(payload, config);
  const stats = result._stats;
  if (stats) delete result._stats;
  if (persistMetrics) {
    const saved = stats ? estimateTokensFromText("x".repeat(stats.savedChars)) : 0;
    persistHookMetrics({ calls: 1, tokensSaved: saved });
  }
  return { stdout: result, exitCode: 0, stats };
}

// handleHookEvent plus the opt-in cheap digests, which need a network call. Any digest problem
// leaves the normal result in place.
export async function handleHookEventWithDigests(args) {
  const { target, event, payload, config = loadHookConfig(), persistMetrics = true, fetchImpl } = args;
  const settings = config.settings?.cheapDigests;
  if (target !== "claude" || settings?.enabled !== true) return handleHookEvent({ ...args, config });
  const { digestSource, forgetDigests, makeDigest, noteEdit } = await import("./digest.js");
  const result = handleHookEvent({ target, event, payload, config, persistMetrics: false });
  let saved = result.stats?.savedChars || 0;
  try {
    if (event === "pre-compact") forgetDigests(payload?.session_id, updateStore);
    if (event === "post-tool") {
      noteEdit(payload, updateStore);
      const source = result.stats?.reread ? null : digestSource(payload, settings);
      if (source) {
        const normalOutput = result.stdout.hookSpecificOutput?.updatedToolOutput ?? payload.tool_response;
        const digest = await makeDigest({ payload, source, normalOutput, config, store: updateStore, fetchImpl });
        if (digest) {
          result.stdout = { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: digest.output } };
          saved = digest.savedChars;
          // The agent never saw the full text, so a later read must not be told to reuse it.
          const read = readTarget(payload);
          if (read) updateRereads((entries) => ({ entries: forgetRead(entries, read) }));
        }
      }
    }
  } catch {
    // Keep the normal result.
  }
  if (persistMetrics) persistHookMetrics({ calls: 1, tokensSaved: Math.ceil(saved / 3) });
  return result;
}

function quoteCliArg(value) {
  const text = String(value);
  if (!/[\s"]/u.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function quoteBashArg(value) {
  const text = String(value);
  if (text && !/[^A-Za-z0-9_./:=+-]/u.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellArg(value) {
  return `"${String(value).replace(/`/g, "``").replace(/\$/g, "`$").replace(/"/g, '`"')}"`;
}

function defaultHookShell() {
  return process.platform === "win32" ? "powershell" : "cmd";
}

function hookCliCommand(target, event, shell = defaultHookShell()) {
  const tail = `hook --target ${target} ${event}`;
  if (shell === "powershell") {
    return `& ${quotePowerShellArg(process.execPath)} ${quotePowerShellArg(HOOK_BIN)} ${tail}`;
  }
  if (shell === "bash") {
    return `${quoteBashArg(process.execPath)} ${quoteBashArg(HOOK_BIN)} ${tail}`;
  }
  return `${quoteCliArg(process.execPath)} ${quoteCliArg(HOOK_BIN)} ${tail}`;
}

function cursorHookShell() {
  return process.platform === "win32" ? "powershell" : "bash";
}

export function printHookConfig(target) {
  const snippets = {
    claude: {
      path: "~/.claude/settings.json",
      note: "PostToolUse can rewrite tool output. PreToolUse denies loops, and calls past a subagent's limit. StingyRoute does not rewrite commands with updatedInput, including in auto mode. PreCompact resets unchanged re-read tracking. SubagentStop resets a subagent's call count. The matcher is * so any other tool call resets the loop streak. If your settings still use Bash|PowerShell, change it to *. Invoke node directly, not a .cmd or .bat shim.",
      config: {
        hooks: {
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCliCommand(target, "post-tool") }] }],
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCliCommand(target, "pre-tool") }] }],
          PreCompact: [{ hooks: [{ type: "command", command: hookCliCommand(target, "pre-compact") }] }],
          SubagentStop: [{ hooks: [{ type: "command", command: hookCliCommand(target, "subagent-stop") }] }],
        },
      },
    },
    copilot: {
      path: ".github/hooks/stingyroute.json or ~/.copilot/hooks/stingyroute.json",
      note: "Copilot expects camelCase modifiedResult and a version 1 hook file. Provide both bash and powershell commands.",
      config: {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", bash: hookCliCommand(target, "post-tool", "bash"), powershell: hookCliCommand(target, "post-tool", "powershell") }],
          preToolUse: [{ type: "command", bash: hookCliCommand(target, "pre-tool", "bash"), powershell: hookCliCommand(target, "pre-tool", "powershell") }],
        },
      },
    },
    cursor: {
      path: "~/.cursor/hooks.json",
      note: "updated_mcp_tool_output covers MCP tools only. Built-in Shell and Read are observe-only; use stingyroute mcp for those workflows.",
      config: {
        version: 1,
        hooks: {
          postToolUse: [{ command: hookCliCommand(target, "post-tool", cursorHookShell()) }],
          preToolUse: [{ command: hookCliCommand(target, "pre-tool", cursorHookShell()) }],
        },
      },
    },
    codex: {
      path: "~/.codex/hooks.json",
      note: "Codex rejects updatedToolOutput. Use the PreToolUse loop breaker only, and trust the hook with /hooks. SessionStart is for \"stingyroute explain on\", which also needs the MCP server.",
      config: {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: hookCliCommand(target, "session-start") }] }],
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCliCommand(target, "pre-tool") }] }],
        },
      },
    },
    antigravity: {
      path: "~/.gemini/config/hooks.json or .agents/hooks.json",
      note: "Antigravity PostToolUse carries no tool output. Use the PreToolUse loop breaker and pair it with stingyroute mcp.",
      config: {
        "stingyroute-loop": {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCliCommand(target, "pre-tool") }] }],
        },
      },
    },
    "gemini-cli": {
      path: "~/.gemini/settings.json",
      note: "Legacy Gemini CLI BeforeTool loop breaker only. Google moved Free/Pro/Ultra users to Antigravity CLI agy on June 18, 2026.",
      config: {
        hooks: {
          BeforeTool: [{ matcher: "*", hooks: [{ type: "command", command: hookCliCommand(target, "pre-tool") }] }],
        },
      },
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
    const payload = JSON.parse(stripBom(raw) || "{}");
    const result = await answerHook({ target, event, payload });
    if (result.stderr) process.stderr.write(`${result.stderr}\n`);
    if (result.stdout !== "") process.stdout.write(`${JSON.stringify(result.stdout)}\n`);
    return result.exitCode || 0;
  } catch (err) {
    process.stderr.write(`${err.message || err}\n`);
    process.stdout.write("{}\n");
    return 0;
  }
}
