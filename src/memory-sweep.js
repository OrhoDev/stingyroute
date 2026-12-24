import { writeBlob } from "./blobs.js";
import { protectedToolIndexes } from "./optimizer.js";

function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.text) return part.text;
      return "";
    })
    .join("\n");
}

function assignOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) assignOwn(out, key, sortKeysDeep(value[key]));
  return out;
}

function parseArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : { value: parsed };
  } catch {
    return { value: text };
  }
}

function canonicalArgs(raw) {
  return JSON.stringify(sortKeysDeep(parseArgs(raw)));
}

function rangeKey(args) {
  const parsed = parseArgs(args);
  const filePath = parsed.path || parsed.file || parsed.filepath || parsed.target;
  const start = parsed.start_line ?? parsed.startLine ?? parsed.start;
  const end = parsed.end_line ?? parsed.endLine ?? parsed.end;
  if (filePath && start != null && end != null) return `${filePath}::${start}::${end}`;
  return "";
}

function urlKey(args) {
  const parsed = parseArgs(args);
  return parsed.url || parsed.href || "";
}

export function sameToolTarget(left, right) {
  if (!left || !right) return false;
  if (left.name !== right.name) return false;
  return canonicalArgs(left.arguments) === canonicalArgs(right.arguments);
}

function attemptTarget(args) {
  const parsed = parseArgs(args);
  const target = parsed.path || parsed.file || parsed.filepath || parsed.target || parsed.url || parsed.href || parsed.command || parsed.cmd;
  if (target != null && target !== "") return String(target);
  return canonicalArgs(args);
}

function archiveBlob(raw, blobDir, writeBlobs = true) {
  if (writeBlobs === false) return "sizing";
  return writeBlob(raw, blobDir);
}

function assistantToolCalls(msg) {
  const calls = [];
  if (Array.isArray(msg?.tool_calls)) {
    for (const call of msg.tool_calls) {
      calls.push({
        id: call.id || call.tool_call_id || "",
        name: call.function?.name || call.name || "",
        arguments: call.function?.arguments ?? call.arguments ?? {},
      });
    }
  }
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (part?.type === "tool_use" || part?.type === "tool_call") {
        calls.push({
          id: part.id || "",
          name: part.name || part.function?.name || "",
          arguments: part.input ?? part.arguments ?? part.function?.arguments ?? {},
        });
      }
    }
  }
  return calls;
}

// Clients may reuse a call ID such as call_0 on every turn, so each tool result is
// matched to the nearest preceding call with that ID, not the last one in the history.
function matchToolCalls(messages) {
  const latest = new Map();
  const matched = new Array(messages.length).fill(null);
  messages.forEach((msg, index) => {
    if (msg?.role === "assistant") {
      for (const call of assistantToolCalls(msg)) {
        if (call.id) latest.set(call.id, { ...call, assistantIndex: index });
      }
    } else if (msg?.role === "tool" && msg.tool_call_id) {
      matched[index] = latest.get(msg.tool_call_id) || null;
    }
  });
  return matched;
}

export function isFailedToolOutput(msg) {
  if (!msg || msg.role !== "tool") return false;
  if (msg.is_error === true) return true;
  const text = contentToText(msg.content).trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const hasPayload = parsed.content != null || parsed.data != null || parsed.result != null;
      if (parsed.error && !hasPayload) return true;
    }
  } catch {
    // Non-JSON bodies are checked only against the strict prefix list below.
  }
  return /^(Error:|ENOENT:|EACCES:|TypeError:|SyntaxError:|HTTP [45]\d\d\b)/.test(text);
}

function recentToolIndexes(messages, keep) {
  return protectedToolIndexes(messages, keep);
}

function isProtectedIndex(messages, index, protectedTools) {
  const role = messages[index]?.role;
  if (role === "system" || role === "developer") return true;
  if (messages[index]?.role === "tool" && protectedTools.has(index)) return true;
  return false;
}

export function shouldRunMemorySweep(provider, settings, estimatedTokens) {
  const mode = settings?.memorySweep || "free-only";
  if (mode === "off") return false;
  if (provider?.isFree) return mode === "free-only" || mode === "milestone";
  if (mode !== "milestone") return false;
  return Number(estimatedTokens || 0) >= Number(settings?.compactAtTokens ?? 80000);
}

function replaceToolContent(msg, text) {
  if (typeof msg.content === "string" || msg.content == null) return { ...msg, content: text };
  if (!Array.isArray(msg.content)) return { ...msg, content: text };
  const kept = msg.content.filter((part) => !(typeof part === "string" || (part && typeof part === "object" && typeof part.text === "string")));
  return { ...msg, content: [{ type: "text", text }, ...kept] };
}

export function sweepWorkingMemory(messages, options = {}) {
  const stats = { memorySupersededCount: 0, memoryErrorsCollapsedCount: 0, memorySweepTokensSaved: 0 };
  if (!Array.isArray(messages)) return { messages, ...stats };
  const blobDir = options.blobDir;
  const writeBlobs = options.writeBlobs !== false;
  const keep = options.keepRecentToolMessages ?? 2;
  const next = messages.map((msg) => ({ ...msg }));
  const protectedTools = recentToolIndexes(next, keep);
  for (const index of options.referenced || []) protectedTools.add(index);
  const calls = matchToolCalls(next);

  const toolTurns = [];
  next.forEach((msg, index) => {
    if (msg?.role !== "tool") return;
    const call = calls[index];
    toolTurns.push({ index, msg, call });
  });

  for (let i = 0; i < toolTurns.length; i += 1) {
    const older = toolTurns[i];
    if (!older.call || isProtectedIndex(next, older.index, protectedTools)) continue;
    for (let j = i + 1; j < toolTurns.length; j += 1) {
      const newer = toolTurns[j];
      if (!newer.call) continue;
      if (!sameToolTarget(older.call, newer.call)) continue;
      if (isFailedToolOutput(next[newer.index])) continue;
      if (!contentToText(next[newer.index].content).trim()) continue;
      const original = contentToText(next[older.index].content);
      if (!original || original.startsWith("[Superseded by later identical call")) break;
      const hash = archiveBlob(original, blobDir, writeBlobs);
      const replacement = `[Superseded by later identical call to ${older.call.name} — blob:${hash}]`;
      stats.memorySweepTokensSaved += Math.max(0, estimateTokensFromText(original) - estimateTokensFromText(replacement));
      next[older.index] = replaceToolContent(next[older.index], replacement);
      stats.memorySupersededCount += 1;
      break;
    }
  }

  const attempts = [];
  next.forEach((msg, index) => {
    if (msg?.role !== "tool") return;
    const call = calls[index];
    if (!call) return;
    attempts.push({
      index,
      name: call.name,
      target: attemptTarget(call.arguments),
      failed: isFailedToolOutput(next[index]),
      assistantIndex: call.assistantIndex,
    });
  });

  let cursor = 0;
  while (cursor < attempts.length) {
    const start = attempts[cursor];
    if (!start.failed) {
      cursor += 1;
      continue;
    }
    let end = cursor;
    while (end + 1 < attempts.length && attempts[end + 1].failed && attempts[end + 1].name === start.name && attempts[end + 1].target === start.target) end += 1;
    const run = attempts.slice(cursor, end + 1);
    const laterSuccess = attempts.slice(end + 1).some((item) => (
      item.name === start.name
      && item.target === start.target
      && !item.failed
      && Boolean(contentToText(next[item.index].content).trim())
    ));
    if (run.length >= 2 && laterSuccess) {
      run.forEach((item, offset) => {
        if (isProtectedIndex(next, item.index, protectedTools)) return;
        const original = contentToText(next[item.index].content);
        if (!original || original.startsWith("[Resolved failed attempt")) return;
        const hash = archiveBlob(original, blobDir, writeBlobs);
        const preview = original.replace(/\s+/g, " ").slice(0, 100);
        const replacement = `[Resolved failed attempt #${offset + 1}: ${preview} — blob:${hash}]`;
        stats.memorySweepTokensSaved += Math.max(0, estimateTokensFromText(original) - estimateTokensFromText(replacement));
        next[item.index] = replaceToolContent(next[item.index], replacement);
        stats.memoryErrorsCollapsedCount += 1;
      });
    }
    cursor = end + 1;
  }

  return { messages: next, ...stats };
}
