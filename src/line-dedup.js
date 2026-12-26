// Backward-only dedup of repeated line runs across tool outputs. A later output that repeats at least 3 lines and
// 120 characters of an earlier one points back to it. Earlier messages are never touched, and the result for one
// output depends only on the outputs before it, so every later turn resends the same bytes.
import { guardedReason } from "./auto-mode.js";
import { isFileReadCall } from "./loop-guard.js";
import { classifyContentKind, isUnifiedDiff } from "./optimizer.js";

export const MIN_RUN_LINES = 3;
export const MIN_RUN_CHARS = 120;
const MAX_TEXT_CHARS = 400_000;
const MAX_INDEXED_LINES = 100_000;
const MAX_POSITIONS = 16;
const PIN_MAX = 1000;

const choices = new Map();

export function resetLineDedup() {
  choices.clear();
}

// Fixed per conversation lane, so switching the setting mid-session does not rewrite a cached prefix. A lane that
// ever sends safeguards or fallback_check is left alone from then on.
export function lineDedupAllowed(body, key, settings) {
  const guarded = Boolean(guardedReason(body));
  let choice = choices.get(key);
  if (choice === undefined) choice = settings?.lineDedup === true;
  if (guarded) choice = false;
  choices.delete(key);
  choices.set(key, choice);
  while (choices.size > PIN_MAX) choices.delete(choices.keys().next().value);
  // Server-side context editing can drop the copy a reference would point to.
  return choice && !body?.context_management;
}

const clip = (line) => JSON.stringify(line.trim().slice(0, 60));

function createIndex() {
  const positions = new Map();
  let indexed = 0;

  function longestRun(lines, at) {
    let best = null;
    for (const [doc, start] of positions.get(lines[at]) || []) {
      let length = 0;
      while (at + length < lines.length && doc.lines[start + length] === lines[at + length]) length += 1;
      if (!best || length > best.length) best = { doc, start, length };
    }
    return best;
  }

  return function dedup(text, id, rewrite) {
    if (text.length > MAX_TEXT_CHARS) return text;
    const lines = text.split("\n");
    const out = [];
    // Lines as forwarded. A reference is null, so nothing points at text that is not there.
    const doc = { id, lines: [] };
    for (let at = 0; at < lines.length;) {
      const run = rewrite ? longestRun(lines, at) : null;
      if (run && run.length >= MIN_RUN_LINES) {
        const repeated = lines.slice(at, at + run.length);
        const chars = repeated.join("\n").length;
        const filled = repeated.filter((line) => line.trim());
        const marker = `[${run.length} lines identical to lines ${run.start + 1}-${run.start + run.length} of the earlier tool result ${run.doc.id}, from ${clip(filled[0] || "")} to ${clip(filled.at(-1) || "")}]`;
        if (chars >= MIN_RUN_CHARS && marker.length < chars) {
          out.push(marker);
          doc.lines.push(null);
          at += run.length;
          continue;
        }
      }
      out.push(lines[at]);
      doc.lines.push(lines[at]);
      at += 1;
    }
    for (let line = 0; line < doc.lines.length && indexed < MAX_INDEXED_LINES; line += 1) {
      if (doc.lines[line] == null) continue;
      const list = positions.get(doc.lines[line]) || [];
      if (list.length < MAX_POSITIONS) list.push([doc, line]);
      positions.set(doc.lines[line], list);
      indexed += 1;
    }
    return out.length === lines.length && out.every((line, i) => line === lines[i]) ? text : out.join("\n");
  };
}

// File reads, diffs and unnamed tools must stay exact for later edits. They can still be pointed at.
const rewritable = (call, text) => Boolean(call?.name) && classifyContentKind(call.name) !== "file" && !isFileReadCall(call) && !isUnifiedDiff(text);

function mapContent(content, id, call, dedup) {
  if (typeof content === "string") return dedup(content, id, rewritable(call, content));
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((part) => {
    if (typeof part?.text !== "string") return part;
    const text = dedup(part.text, id, rewritable(call, part.text));
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? next : content;
}

// Works on native Anthropic messages, OpenAI chat messages and Responses `input`. Returns `body` itself when
// nothing changes.
export function dedupToolLines(body) {
  const field = Array.isArray(body?.messages) ? "messages" : "input";
  const history = body?.[field];
  if (!Array.isArray(history)) return body;
  const dedup = createIndex();
  const calls = new Map();
  let changed = false;
  const next = history.map((item) => {
    if (item?.type === "function_call" || item?.type === "custom_tool_call") calls.set(item.call_id, { name: item.name, arguments: item.arguments ?? item.input });
    for (const call of item?.tool_calls || []) calls.set(call?.id, { name: call?.function?.name, arguments: call?.function?.arguments });
    let out = item;
    if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      const output = mapContent(item.output, item.call_id, calls.get(item.call_id), dedup);
      if (output !== item.output) out = { ...item, output };
    } else if (item?.role === "tool") {
      const content = mapContent(item.content, item.tool_call_id, calls.get(item.tool_call_id), dedup);
      if (content !== item.content) out = { ...item, content };
    } else if (Array.isArray(item?.content)) {
      for (const block of item.content) if (block?.type === "tool_use") calls.set(block.id, { name: block.name, arguments: block.input });
      let touched = false;
      const content = item.content.map((block) => {
        if (block?.type !== "tool_result") return block;
        const inner = mapContent(block.content, block.tool_use_id, calls.get(block.tool_use_id), dedup);
        if (inner === block.content) return block;
        touched = true;
        return { ...block, content: inner };
      });
      if (touched) out = { ...item, content };
    }
    if (out !== item) changed = true;
    return out;
  });
  return changed ? { ...body, [field]: next } : body;
}
