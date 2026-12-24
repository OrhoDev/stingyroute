import { sortKeysDeep } from "./optimizer.js";

export const BLOCKED_PREFIX = "BLOCKED: Loop detected";

export function blockedMessage(count) {
  return `BLOCKED: Loop detected — repeated the same tool call ${count} times with identical arguments. Change approach or stop.`;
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

function trailingIdentical(calls, allowlist) {
  if (!calls.length) return { count: 0, fingerprint: null, name: null };
  const last = calls[calls.length - 1];
  const name = last?.function?.name || last?.name || "";
  if (allowlisted(name, allowlist)) return { count: 0, fingerprint: null, name };
  const fingerprint = fingerprintToolCall(last);
  let count = 0;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const current = calls[i];
    const currentName = current?.function?.name || current?.name || "";
    if (allowlisted(currentName, allowlist)) break;
    if (fingerprintToolCall(current) !== fingerprint) break;
    count += 1;
  }
  return { count, fingerprint, name };
}

export function checkHistoryLoop(messages, settings) {
  const threshold = loopThresholdOf(settings);
  if (!(threshold >= 1)) return { blocked: false, count: 0 };
  const calls = recentAssistantCalls(messages);
  const trail = trailingIdentical(calls, settings?.loopAllowlist);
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
  for (const call of incoming) {
    const name = call?.function?.name || call?.name || "";
    if (allowlisted(name, settings?.loopAllowlist)) continue;
    const fingerprint = fingerprintToolCall(call);
    let count = 1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (fingerprintToolCall(history[i]) !== fingerprint) break;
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
