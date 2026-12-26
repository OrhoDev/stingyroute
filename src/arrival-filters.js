// Arrival-side tool-result filters for the proxy, so runtimes without hooks get them too. Off unless
// STINGYROUTE_ARRIVAL_FILTERS=1.
//
// Only the tool results that answer the latest model turn are considered. The decision for each is recorded, and every
// later resend of the same output gets the identical replacement. An older result that has no record was already
// forwarded in full, so it is never touched.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { carriesSafeguards, guardedReason } from "./auto-mode.js";
import { filterLint } from "./cli-filters.js";
import { spillMarker, writeBlob } from "./blobs.js";
import { conversationKey } from "./cache-boosters.js";
import { atomicWriteFile } from "./config.js";
import { isFileReadCall } from "./loop-guard.js";
import { classifyContentKind, collapseProgressBars, isUnifiedDiff, nativeTrimmedLength, stripAnsi } from "./optimizer.js";
import { jsonRawHasUnsafeInteger, jsonUnsafeToRewrite } from "./prefix-diet.js";
import { redactLogText, redactSecrets } from "./redact.js";

export const ARRIVAL_MIN_CHARS = 1500;
const MIN_SAVED_BYTES = 200;
const MAX_TEXT_CHARS = 2_000_000;
const MAX_SESSIONS = 200;
const MAX_ENTRIES = 1000;
const MAX_CACHED_CHARS = 8_000_000;
const STORE_FILE = "arrival-filters.json";

const JSON_MIN_CHARS = 3000;
const JSON_MIN_ITEMS = 12;

export function arrivalFiltersEnabled(env = process.env) {
  return /^(?:1|true|on|yes)$/i.test(String(env.STINGYROUTE_ARRIVAL_FILTERS || "").trim());
}

// --- What ran -------------------------------------------------------------------------------------------------------

// Tools that run commands. Their output may be any file, printed by cat or a script.
const SHELL_NAME = /bash|shell|terminal|powershell|pwsh|(?:^|[_.\- ])(?:cmd|command|exec|console|process)(?:$|[_.\- ])/i;
const RUNNER_NAME = /(?:^|[_.\- ])(?:run_?)?(?:tests?|build|lint|compile|typecheck|install)(?:$|[_.\- ])/i;
const PRINTER = /^(?:(?:[A-Z_][A-Z0-9_]*=\S+|sudo|time)\s+)*(?:cat|type|head|tail|sed|awk|less|more|bat|jq|grep|egrep|rg|find|Get-Content|gc|Select-String|git\s+(?:diff|show|log|blame|grep))\b/i;

function commandOf(call) {
  let args = call?.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return "";
    }
  }
  let command = args?.command ?? args?.cmd ?? args?.script ?? "";
  if (Array.isArray(command)) {
    const flag = command.findIndex((part) => /^(?:-l?c|-Command|\/c)$/i.test(String(part)));
    command = flag >= 0 ? command.slice(flag + 1).join(" ") : command.join(" ");
  }
  return typeof command === "string" ? command : "";
}

// Any step that prints a file makes the whole output a possible file read.
const printsFile = (command) => command.split(/&&|\|\||;|\n/).some((step) => PRINTER.test(step.trim()));

const ECOSYSTEMS = {
  cargo: /\bcargo\b/,
  pytest: /\b(?:pytest|py\.test|tox|nox)\b|\s-m\s+(?:pytest|unittest)\b/,
  js: /\b(?:npm|pnpm|yarn|bun|npx|node|jest|vitest|tsc|webpack|vite|eslint)\b/,
  go: /\b(?:go\s+(?:test|build|vet|mod)|gotestsum)\b/,
  gradle: /\bgradlew?(?:\.bat)?\b/,
  maven: /\b(?:mvn|mvnw)\b/,
  dotnet: /\bdotnet\b/,
  python: /\b(?:pip3?|uv|poetry)\b/,
};
// Wrappers can run anything, so every rule is tried.
const WRAPPER = /\bmake\b|\bjust\s|(?:^|\s)\.\/\S*(?:test|build|check|ci)\S*/;

function ecosystemsOf(toolName, command) {
  if (!command) return RUNNER_NAME.test(toolName) ? new Set(Object.keys(ECOSYSTEMS)) : new Set();
  if (WRAPPER.test(command)) return new Set(Object.keys(ECOSYSTEMS));
  return new Set(Object.keys(ECOSYSTEMS).filter((name) => ECOSYSTEMS[name].test(command)));
}

// --- Line filters ----------------------------------------------------------------------------------------------------

const PROBLEM = /\b(?:warn(?:ing)?|errors?|err!|fail(?:ed|ure|s)?|exception|fatal|panic(?:ked)?|deprecated|vulnerabilit(?:y|ies)|cannot|can't|could not|unable|unresolved|missing|not found|refused|denied|rejected|time[d-]? ?out|abort(?:ed|ing)?|killed|conflicts?|corrupt(?:ed)?|mismatch|retry(?:ing)?|e(?:conn|notfound|timedout|acces|perm|noent|resolve|integrity|again|pipe|noversion)\w*|(?:GET|HEAD|PUT|POST) [45]\d\d)\b/i;

// Yarn prints this for every ordinary download.
const ROUTINE = /can't be found in the cache and will be fetched/g;
const hasProblem = (line) => PROBLEM.test(line.replace(ROUTINE, ""));

// `pass: true` rules mark lines whose status is explicitly a pass, so a test named "handles error" still collapses.
const RULES = [
  { in: ["pytest"], pass: true, re: /::.* PASSED(?:\s+\[\s*\d+%\])?\s*$|^\S+\.py [.sx]+\s*\[\s*\d+%\]\s*$/ },
  { in: ["js"], pass: true, re: /^\s*(?:✓|✔|√) (?!built in |\d+ modules transformed)|^\s*PASS\s+\S|^\s*ok \d+\b(?!.*# TODO)/ },
  // The YAML block node:test and TAP print under each result.
  { in: ["js"], tapDetail: true, re: /^\s+(?:---|\.\.\.|duration_ms: [\d.]+|type: '(?:test|suite)')\s*$/ },
  { in: ["cargo"], pass: true, re: /^test \S.* \.\.\. ok$/ },
  { in: ["go"], pass: true, re: /^\s*(?:=== (?:RUN|PAUSE|CONT|NAME)\s|--- PASS: )/ },
  { in: ["gradle", "maven"], pass: true, re: /^\S.* > .* PASSED$/ },
  { in: ["dotnet"], pass: true, re: /^\s*Passed \S.*\[[<\d.,\s]+(?:ms|s|m)\]\s*$/ },

  { in: ["cargo"], re: /^\s*(?:Compiling|Checking|Documenting|Downloading|Downloaded(?! \d+ crates)|Fetching|Updating|Locking|Adding|Fresh)\s/ },
  { in: ["js"], re: /^npm (?:http|timing|sill|verb)\b|^\s*\d+ packages? (?:is|are) looking for funding|^\s*run `npm fund` for details/ },
  { in: ["js"], re: /^Progress: resolved \d+|^\s*Downloading \S+: [\d.]+ ?[kMG]?B|^\s*\++\s*$|^\[\d+\/\d+\] |^info |^➤ YN(?:0013|0019): / },
  { in: ["js"], re: /File change detected\. Starting incremental compilation|Starting compilation in watch mode/ },
  { in: ["js"], re: /^\s*(?:transforming\b|rendering chunks|computing gzip)|^\s*dist\/\S+\s+[\d.,]+ [kMG]?B\b/ },
  { in: ["js"], webpack: true, re: /^\s*(?:asset |orphan modules |runtime modules |cacheable modules |modules by path |javascript modules|built modules|\| )|\[webpack\.Progress\]|^\s*\d+% (?:building|sealing|emitting)/ },
  { in: ["python"], re: /^\s*(?:Collecting|Downloading|Using cached|Obtaining|Requirement already satisfied:|Preparing metadata|Building wheels? |Created wheel|Stored in directory|Installing build dependencies|Getting requirements)/ },
  { in: ["python"], re: /^\s*[━╸╺]+[━╸╺\s]*[\d.]+\/[\d.]+ ?[kMG]?B|^ \+ \S+==\S+$|^\s*Downloaded \S+$/ },
  { in: ["gradle"], task: true, re: /^> (?:Task|Configure project) (?!.*FAILED)|^Download(?:ing)? https?:\/\// },
  { in: ["maven"], re: /^Progress \(\d+\)|^(?:\[INFO\] )?Download(?:ing|ed) from |^\[INFO\](?!.*(?:BUILD|Tests run:|Total time|Finished at|Results|Reactor Summary|FAIL|ERROR|WARN))/ },
  { in: ["dotnet"], re: /^\s*(?:Determining projects to restore|Restored |All projects are up-to-date)|^\s*\S+ -> .*\.(?:dll|exe)\s*$/ },
];

// Failure reports are copied through whole, whatever their lines look like.
const BLOCK_START = /^={3,} (?:FAILURES|ERRORS)\b|^={3,} warnings summary|^---- .+ (?:stdout|stderr) ----$|^failures:$|^\s*● |^⎯+ Failed /;
const BLOCK_END = /^={3,} short test summary|^={3,} .*\b(?:passed|failed)\b.* in |^test result:|^Test Suites:|^\s*Test Files\s|^\s*(?:PASS|FAIL)\s+\S+\.[cm]?[jt]sx?\b/;
const TSC_CLEAN = /Found 0 errors\. Watching for file changes/;

function noiseLabels(lines, ecosystems, webpack) {
  const rules = RULES.filter((rule) => rule.in.some((name) => ecosystems.has(name)) && (!rule.webpack || webpack));
  let lastClean = -1;
  lines.forEach((line, i) => {
    if (TSC_CLEAN.test(line)) lastClean = i;
  });
  let inBlock = false;
  let previous = null;
  return lines.map((line, i) => {
    if (inBlock && BLOCK_END.test(line)) inBlock = false;
    if (BLOCK_START.test(line)) inBlock = true;
    let label = null;
    if (!inBlock && i < lastClean && ecosystems.has("js") && TSC_CLEAN.test(line)) label = "progress";
    else if (!inBlock) {
      const rule = rules.find((candidate) => candidate.re.test(line) && (candidate.pass || !hasProblem(line)));
      // Gradle prints a task header above that task's errors, so the last header before real output stays.
      const heads = rule?.task && line.startsWith("> ") && !/^(?:> |$)/.test(lines.slice(i + 1).find((next) => next.trim()) || "");
      // YAML detail only counts when it follows a passing result, so a failure keeps its block.
      const orphan = rule?.tapDetail && previous !== "passing test";
      if (rule && !heads && !orphan) label = rule.pass || rule.tapDetail ? "passing test" : "progress";
    }
    previous = label;
    return label;
  });
}

function collapse(lines, labels) {
  const out = [];
  for (let i = 0; i < lines.length;) {
    if (!labels[i]) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    // Blank lines inside a run of noise go with it.
    let end = i + 1;
    for (let j = i + 1; j < lines.length && (labels[j] || !lines[j].trim()); j += 1) if (labels[j]) end = j + 1;
    const counts = {};
    for (let j = i; j < end; j += 1) if (labels[j]) counts[labels[j]] = (counts[labels[j]] || 0) + 1;
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (total < 2) out.push(...lines.slice(i, end));
    else out.push(`[${Object.entries(counts).map(([label, n]) => `${n} ${label} lines`).join(", ")} omitted]`);
    i = end;
  }
  return out;
}

const TEST_COMMAND = /\b(?:test|tests|jest|vitest|pytest|py\.test|tox|nox|gotestsum)\b/;
const LINT_COMMAND = /\b(?:eslint|tsc|ruff|clippy|cargo\s+(?:build|check)|lint|typecheck|type-check)\b/;

function filterRunnerOutput(text, toolName, command) {
  const ecosystems = ecosystemsOf(toolName, command);
  if (!ecosystems.size) return null;
  const clean = collapseProgressBars(stripAnsi(text.replace(/\r\n/g, "\n")));
  const lines = clean.split("\n");
  let out = collapse(lines, noiseLabels(lines, ecosystems, /\bwebpack\b/i.test(`${command}\n${clean}`))).join("\n");
  // Diagnostics are grouped by the existing hook filter. Watch mode is left alone, since grouping would mix cycles.
  if (LINT_COMMAND.test(command) && !TEST_COMMAND.test(command) && !/--watch|\s-w\b|Watching for file changes/.test(`${command}\n${clean}`)) {
    const lint = filterLint(out);
    if (lint && lint.text.length < out.length) out = lint.text;
  }
  return out;
}

// --- Structured records ----------------------------------------------------------------------------------------------

const BAD_KEY = /error|fail|exception/i;
const BAD_VALUE = /\b(?:errors?|errored|fail(?:ed|ure|ing|s)?|fatal|exception|critical|denied|rejected|unauthorized|forbidden|timeout|timed.?out|crash(?:ed|ing)?|panic|unhealthy|degraded)\b/i;
const STATUS_KEY = /^(?:status|status_?code|http_?status|code|exit_?code)$/i;

function signalsProblem(value, key = "") {
  if (typeof value === "string") return Boolean(value) && (BAD_VALUE.test(value) || (BAD_KEY.test(key) && !/^(?:none|null|no|0|ok|false)$/i.test(value)));
  if (typeof value === "number") return (BAD_KEY.test(key) && value !== 0) || (STATUS_KEY.test(key) && (value >= 400 || (/exit/i.test(key) && value !== 0)));
  if (typeof value === "boolean") return (value && BAD_KEY.test(key)) || (!value && /^(?:ok|success|succeeded|passed|healthy)$/i.test(key));
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((child) => signalsProblem(child, key));
  return Object.entries(value).some(([name, child]) => signalsProblem(child, name));
}

const isRecordArray = (value) => Array.isArray(value) && value.length >= JSON_MIN_ITEMS && value.every((item) => item && typeof item === "object" && !Array.isArray(item));

// Keeps the first two records as a sample of the shape and every record that signals a problem.
function sampleRecords(items) {
  const out = [];
  const keys = new Set();
  let omitted = 0;
  const gap = () => {
    if (omitted) out.push({ _omitted: omitted });
    omitted = 0;
  };
  items.forEach((item, index) => {
    for (const key of Object.keys(item)) keys.add(key);
    if (index < 2 || signalsProblem(item)) {
      gap();
      out.push(item);
    } else omitted += 1;
  });
  gap();
  out.push({ _records: items.length, _keys: [...keys] });
  return out;
}

function filterRecords(text) {
  // Some runtimes put a short header above the tool's own output.
  const header = /^[\s\S]{0,400}?\nOutput:\n/.exec(text)?.[0] || "";
  const trimmed = text.slice(header.length).trim();
  if (trimmed.length < JSON_MIN_CHARS || !/^[[{]/.test(trimmed) || jsonRawHasUnsafeInteger(trimmed)) return null;
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (jsonUnsafeToRewrite(trimmed, value)) return null;
  if (isRecordArray(value)) return header + JSON.stringify(sampleRecords(value));
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.some(([, child]) => isRecordArray(child))) return null;
  return header + JSON.stringify(Object.fromEntries(entries.map(([key, child]) => [key, isRecordArray(child) ? sampleRecords(child) : child])));
}

// --- One result ------------------------------------------------------------------------------------------------------

// Output an earlier stage already cut, spilled or replaced.
const ALREADY_FILTERED = /\[truncated(?:\]|; blob:|; full raw output saved:| older tool output;)|blob:[0-9a-f]{16}|\[StingyRoute[ :]|\[Unchanged from earlier turn|\[\.\.\. \d+ [^\]]+ omitted \.\.\.\]/;

// Browser snapshots are left whole. Every ref is a target for the next action ([ref=e2] in Playwright, [ref_2] from
// Anthropic read_page), and a Playwright diff section only reads correctly with all of its lines.
const SNAPSHOT_TEXT = /\[ref(?:=[A-Za-z0-9]+|_\d+)\]|["']ref["']?\s*:\s*["'](?:ref_\d+|[a-z]*\d*e\d+)["']|Snapshot changes since r\d+|^\s*#{0,6}\s*Snapshot r\d+|^### Snapshot\b/m;

const blobIdOf = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

// Pure: the replacement and the raw text to keep, or null. Exported for tests and fixture measurements.
export function filterResult(text, call, { canRecover = true } = {}) {
  if (typeof text !== "string" || text.length < ARRIVAL_MIN_CHARS || text.length > MAX_TEXT_CHARS) return null;
  const name = String(call?.name || "");
  // Without the call there is no telling whether this was a file read.
  if (!name || classifyContentKind(name) === "file" || isFileReadCall(call)) return null;
  if (ALREADY_FILTERED.test(text) || SNAPSHOT_TEXT.test(text) || isUnifiedDiff(text) || /data:image\//i.test(text)) return null;
  const command = commandOf(call);
  if (printsFile(command)) return null;
  const shell = SHELL_NAME.test(name) || Boolean(command);
  let next = shell || RUNNER_NAME.test(name) ? filterRunnerOutput(text, name, command) : null;
  // Omitted records exist only in the blob, so this needs a client that can read it back.
  if (next == null && !shell && canRecover) next = filterRecords(text);
  if (next == null || next === text) return null;
  const raw = redactSecrets(text);
  const out = `${next.replace(/\n+$/, "")}\n${spillMarker(blobIdOf(raw))}`;
  return Buffer.byteLength(text) - Buffer.byteLength(out) >= MIN_SAVED_BYTES ? { text: out, raw } : null;
}

// --- Per-session record ----------------------------------------------------------------------------------------------

// session -> Map(key -> null for "forwarded in full", otherwise { text } where text may be dropped to save memory).
const sessions = new Map();
const loaded = new Set();
const guardedSessions = new Set();
// Sessions that sent `safeguards`. Their full history went out, so replacements are no longer replayed.
const verbatimSessions = new Set();
let cachedChars = 0;

export function resetArrivalFilters() {
  sessions.clear();
  loaded.clear();
  guardedSessions.clear();
  verbatimSessions.clear();
  cachedChars = 0;
}

function sessionEntries(id) {
  const entries = sessions.get(id) || new Map();
  sessions.delete(id);
  sessions.set(id, entries);
  while (sessions.size > MAX_SESSIONS) {
    const [oldest, dropped] = sessions.entries().next().value;
    for (const entry of dropped.values()) cachedChars -= entry?.text?.length || 0;
    sessions.delete(oldest);
  }
  return entries;
}

// Only which outputs were filtered survives a restart. Their replacements are recomputed from the resent originals.
function load(blobDir) {
  if (loaded.has(blobDir)) return;
  loaded.add(blobDir);
  try {
    for (const [id, keys] of JSON.parse(fs.readFileSync(path.join(blobDir, STORE_FILE), "utf8"))) {
      const entries = sessionEntries(id);
      for (const key of keys) if (!entries.has(key)) entries.set(key, {});
    }
  } catch {
    // No record yet, or an unreadable one.
  }
}

function save(blobDir) {
  const rows = [...sessions].map(([id, entries]) => [id, [...entries].filter(([, entry]) => entry).map(([key]) => key)]);
  atomicWriteFile(path.join(blobDir, STORE_FILE), JSON.stringify(rows.filter(([, keys]) => keys.length)));
}

// A missing blob is written again, since the original is in hand.
function keepRaw(raw, blobDir) {
  if (!fs.existsSync(path.join(blobDir, `${blobIdOf(raw)}.txt`))) writeBlob(raw, blobDir);
}

function replacementFor(text, call, turn) {
  const key = blobIdOf(JSON.stringify([call?.id || call?.name || "", text]));
  const known = turn.entries.get(key);
  if (known === null) return text;
  if (known) {
    const result = known.text == null ? filterResult(text, call, { canRecover: true }) : { text: known.text, raw: redactSecrets(text) };
    if (!result) return text;
    try {
      keepRaw(result.raw, turn.blobDir);
    } catch {
      // The bytes already sent matter more than a recovery copy.
    }
    return result.text;
  }
  // A full record stops new filtering, so nothing filtered can ever lose its entry.
  if (turn.entries.size >= MAX_ENTRIES) return text;
  let result = null;
  if (turn.newest) {
    try {
      result = filterResult(text, call, { canRecover: turn.canRecover });
      // The same-protocol trimmers run next. An output they already shorten as well needs no second filter or blob.
      if (result && turn.trimCompression && nativeTrimmedLength(text, call, turn.trimCompression) - result.text.length < MIN_SAVED_BYTES) result = null;
      if (result) keepRaw(result.raw, turn.blobDir);
    } catch (err) {
      console.log(`[arrival] filter skipped: ${redactLogText(err.message)}`);
      result = null;
    }
  }
  const cache = result && cachedChars + result.text.length <= MAX_CACHED_CHARS;
  turn.entries.set(key, result ? (cache ? { text: result.text } : {}) : null);
  if (!result) return text;
  if (cache) cachedChars += result.text.length;
  turn.added = true;
  return result.text;
}

// --- Request shapes --------------------------------------------------------------------------------------------------

const OUTPUT_FIELDS = ["output", "content", "result", "stdout"];
const IMAGE_PART = /image|document|file|audio|video/i;

// Text results only. A result that carries an image or a document is left whole.
function mapContent(content, fn) {
  if (typeof content === "string") return fn(content);
  if (!Array.isArray(content) || content.some((part) => IMAGE_PART.test(String(part?.type || "")))) return content;
  let changed = false;
  const next = content.map((part) => {
    if (typeof part?.text !== "string") return part;
    const text = fn(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? next : content;
}

const isModelItem = (item) => item?.role === "assistant" || item?.role === "model" || item?.type === "reasoning" || /_call$/.test(String(item?.type || ""));

function mapHistory(history, apply) {
  const calls = new Map();
  const lastModel = history.findLastIndex(isModelItem);
  let changed = false;
  const next = history.map((item, index) => {
    const newest = index > lastModel;
    const run = (id, content) => mapContent(content, (text) => apply(text, calls.get(id), newest));
    let out = item;
    if (item?.type === "function_call" || item?.type === "custom_tool_call") calls.set(item.call_id, { id: item.call_id, name: item.name, arguments: item.arguments ?? item.input });
    for (const call of item?.tool_calls || []) calls.set(call?.id, { id: call?.id, name: call?.function?.name, arguments: call?.function?.arguments });
    if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      const output = run(item.call_id, item.output);
      if (output !== item.output) out = { ...item, output };
    } else if (item?.role === "tool") {
      const content = run(item.tool_call_id, item.content);
      if (content !== item.content) out = { ...item, content };
    } else if (Array.isArray(item?.content)) {
      let touched = false;
      const content = item.content.map((block) => {
        if (block?.type === "tool_use") calls.set(block.id, { id: block.id, name: block.name, arguments: block.input });
        if (block?.type !== "tool_result") return block;
        const inner = run(block.tool_use_id, block.content);
        if (inner === block.content) return block;
        touched = true;
        return { ...block, content: inner };
      });
      if (touched) out = { ...item, content };
    }
    if (out !== item) changed = true;
    return out;
  });
  return changed ? next : history;
}

// Gemini `contents`. Calls and replies pair by id, or by name in order when there is none.
function mapContents(contents, apply) {
  const open = new Map();
  const byId = new Map();
  const lastModel = contents.findLastIndex((turn) => turn?.role === "model");
  let changed = false;
  const next = contents.map((turn, index) => {
    if (!Array.isArray(turn?.parts)) return turn;
    let touched = false;
    const parts = turn.parts.map((part) => {
      const made = part?.functionCall;
      if (made) {
        const call = { id: made.id, name: made.name, arguments: made.args };
        if (made.id) byId.set(made.id, call);
        else open.set(made.name, [...(open.get(made.name) || []), call]);
      }
      const reply = part?.functionResponse;
      if (!reply?.response || typeof reply.response !== "object") return part;
      const call = byId.get(reply.id) || open.get(reply.name)?.shift() || { name: reply.name };
      const response = { ...reply.response };
      let edited = false;
      for (const field of OUTPUT_FIELDS) {
        if (typeof response[field] !== "string") continue;
        const text = apply(response[field], call, index > lastModel);
        if (text === response[field]) continue;
        response[field] = text;
        edited = true;
      }
      if (!edited) return part;
      touched = true;
      return { ...part, functionResponse: { ...reply, response } };
    });
    if (!touched) return turn;
    changed = true;
    return { ...turn, parts };
  });
  return changed ? next : contents;
}

const SESSION_HEADERS = ["x-stingyroute-session", "x-claude-code-session-id", "x-session-id", "session_id", "session-id"];

function sessionOf(body, headers, history) {
  const named = SESSION_HEADERS.map((name) => headers[name]).find(Boolean) || body.prompt_cache_key || body.metadata?.user_id;
  // conversationKey reads text only, so a cache marker that moves off the opening message keeps the same session.
  const opening = named ? "" : body.contents ? history.find((item) => item?.role !== "model") : conversationKey(body, headers);
  return blobIdOf(JSON.stringify([named || opening || "", headers["x-claude-code-agent-id"] || ""]));
}

// MCP tools may be listed flat, under a namespace, or as Gemini function declarations.
function hasReadBlob(tools) {
  return Array.isArray(tools) && tools.some((tool) => /(^|__|\.)read_blob$/.test(String(tool?.function?.name || tool?.name || ""))
    || hasReadBlob(tool?.tools) || hasReadBlob(tool?.functionDeclarations));
}

// Takes an Anthropic, Chat Completions, Responses or Gemini body. Returns `body` itself when nothing changes, and
// never throws. `trimCompression` is the level of the same-protocol trimmer that runs after this, if one does.
export function filterArrivals(body, { headers = {}, blobDir, env = process.env, trimCompression = "" } = {}) {
  const unchanged = { body, savedTokens: 0 };
  try {
    if (!arrivalFiltersEnabled(env)) return unchanged;
    const field = ["messages", "input", "contents"].find((name) => Array.isArray(body?.[name]));
    if (!field) return unchanged;
    const session = sessionOf(body, headers, body[field]);
    if (guardedReason(body)) {
      for (const set of carriesSafeguards(body) ? [guardedSessions, verbatimSessions] : [guardedSessions]) {
        set.add(session);
        if (set.size > MAX_SESSIONS) set.delete(set.values().next().value);
      }
      return unchanged;
    }
    if (verbatimSessions.has(session)) return unchanged;
    const dir = blobDir || path.join(process.cwd(), "blobs");
    load(dir);
    const turn = { entries: sessionEntries(session), blobDir: dir, canRecover: hasReadBlob(body.tools), added: false, newest: false, trimCompression };
    let savedChars = 0;
    const apply = (text, call, newest) => {
      // A conversation that has sent guarded requests gets no new rewrites.
      turn.newest = newest && !guardedSessions.has(session);
      const out = replacementFor(text, call, turn);
      savedChars += text.length - out.length;
      return out;
    };
    const history = field === "contents" ? mapContents(body[field], apply) : mapHistory(body[field], apply);
    if (turn.added) {
      try {
        save(dir);
      } catch (err) {
        console.log(`[arrival] record not saved: ${redactLogText(err.message)}`);
      }
    }
    if (history === body[field]) return unchanged;
    return { body: { ...body, [field]: history }, savedTokens: Math.max(0, Math.ceil(savedChars / 3)) };
  } catch (err) {
    console.log(`[arrival] skipped: ${redactLogText(err.message)}`);
    return unchanged;
  }
}
