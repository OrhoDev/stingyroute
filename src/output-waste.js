// Output tokens cost several times fresh input and far more than cache reads, so they get their own telemetry.
// Totals are kept in state.json. Per-session rows are held in memory and bounded.
import { redactLogText } from "./redact.js";
import { replyCost } from "./pricing.js";
import { THINKING_COUNTERS, describeThinking, outputAdvice, reportedThinking, thinkingCounters } from "./thinking-usage.js";

export const OUTPUT_ROW_MAX = 50;
// A spike is a large reply that is also far above what this agent usually produces.
export const SPIKE_MIN_TOKENS = 2000;
export const SPIKE_FACTOR = 3;
export const SPIKE_MIN_PRIOR_TURNS = 3;

// A turn over-thinks when the reasoning is large and dwarfs what it produced: the tool call or the reply.
export const OVERTHINK_MIN_TOKENS = 2000;
export const OVERTHINK_FACTOR = 4;
export const OVERTHINK_TURN_MAX = 20;
const CHARS_PER_TOKEN = 4;
const SPLIT = ["thinkingTokens", "toolCallTokens", "proseTokens"];

const rows = new Map();
const sessionRows = new Map();
const modelRows = new Map();
let overThinkingTurns = [];

export function resetOutputRows() {
  rows.clear();
  sessionRows.clear();
  modelRows.clear();
  overThinkingTurns = [];
}

const length = (value) => (typeof value === "string" ? value.length : value == null ? 0 : JSON.stringify(value).length);

/**
 * Sizes the parts of one reply from parsed SSE events or a JSON body, in Anthropic, Responses or Chat shape.
 * Only character counts are kept, never the text, and nothing observed is changed.
 */
export function createSplitMeter() {
  const meter = { thinkingChars: 0, toolChars: 0, proseChars: 0, reasoned: false, reportedThinking: null, thinkingKind: null };

  const think = (text) => {
    meter.reasoned = true;
    meter.thinkingChars += length(text);
  };

  // Anthropic content blocks and Responses output items.
  const block = (part, streamed) => {
    const type = String(part?.type || "");
    if (type === "thinking" || type === "redacted_thinking") think(part.thinking);
    else if (type === "reasoning") think((part.summary || []).concat(part.content || []).map((item) => item?.text || "").join(""));
    else if (type === "text" || type === "output_text") meter.proseChars += length(part.text);
    else if (type === "refusal") meter.proseChars += length(part.refusal);
    else if (type === "message") for (const item of part.content || []) block(item);
    else if (type.endsWith("tool_use") || type.endsWith("_call")) {
      // A streamed block starts empty and its arguments follow as deltas.
      const input = part.arguments ?? part.input ?? part.action;
      meter.toolChars += length(part.name) + (streamed && type.endsWith("tool_use") ? 0 : length(input));
    }
  };

  const chat = (message) => {
    if (!message) return;
    const reasoning = message.reasoning_content || message.reasoning;
    if (reasoning) think(reasoning);
    if (typeof message.content === "string") meter.proseChars += message.content.length;
    for (const call of message.tool_calls || []) meter.toolChars += length(call?.function?.name) + length(call?.function?.arguments);
  };

  meter.observeUsage = (usage) => {
    const reported = reportedThinking(usage);
    if (!reported) return;
    meter.reportedThinking = reported.tokens;
    meter.thinkingKind = reported.kind;
  };

  meter.observe = (payload) => {
    if (!payload || typeof payload !== "object") return;
    for (const usage of [payload.usage, payload.message?.usage, payload.response?.usage]) meter.observeUsage(usage);
    const type = String(payload.type || "");
    const delta = payload.delta;
    if (type === "content_block_start") block(payload.content_block, true);
    else if (type === "content_block_delta") {
      if (delta?.type === "text_delta") meter.proseChars += length(delta.text);
      else if (delta?.type === "thinking_delta") think(delta.thinking);
      else if (delta?.type === "signature_delta") meter.reasoned = true;
      else if (delta?.type === "input_json_delta") meter.toolChars += length(delta.partial_json);
    } else if (type === "response.output_text.delta" || type === "response.refusal.delta") meter.proseChars += length(delta);
    else if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") think(delta);
    else if (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") meter.toolChars += length(delta);
    else if (type === "response.output_item.added") {
      if (payload.item?.type === "reasoning") meter.reasoned = true;
      else if (/^(function|custom_tool)_call$/.test(payload.item?.type)) meter.toolChars += length(payload.item.name);
    } else if (type === "response.output_item.done") {
      // Built-in tools such as local shell send their call whole, with no argument deltas.
      if (payload.item?.action) meter.toolChars += length(payload.item.action);
    } else if (Array.isArray(payload.choices)) chat(payload.choices[0]?.delta || payload.choices[0]?.message);
    else if (type === "message" && Array.isArray(payload.content)) for (const part of payload.content) block(part);
    else if (Array.isArray(payload.output)) for (const item of payload.output) block(item);
  };

  // A whole buffered stream, as the routed path holds it.
  meter.observeSse = (text, read = meter.observe) => {
    for (const line of String(text || "").split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        read(JSON.parse(line.slice(5)));
      } catch {
        // [DONE] and malformed lines only cost telemetry.
      }
    }
  };
  return meter;
}

/**
 * Splits billed output tokens into thinking, tool calls and prose. A thinking count from the provider is used as
 * is. Tool calls and prose are estimates from their size. Reasoning the provider neither counts nor shows in full
 * is taken to be whatever the visible parts do not account for.
 */
export function splitOutput(outputTokens, meter) {
  const none = { thinkingTokens: 0, toolCallTokens: 0, proseTokens: 0 };
  const output = Math.max(0, Math.round(Number(outputTokens) || 0));
  if (!output || !meter) return none;
  const visible = meter.toolChars + meter.proseChars;
  let thinking = 0;
  if (meter.reportedThinking != null) thinking = Math.min(output, Math.round(meter.reportedThinking));
  else if (meter.reasoned) thinking = Math.max(Math.min(output, Math.ceil(meter.thinkingChars / CHARS_PER_TOKEN)), output - Math.ceil(visible / CHARS_PER_TOKEN));
  const rest = output - thinking;
  if (!visible) return { ...none, thinkingTokens: thinking };
  const tool = Math.round((rest * meter.toolChars) / visible);
  return { thinkingTokens: thinking, toolCallTokens: tool, proseTokens: rest - tool };
}

export function isOverThinking({ outputTokens, thinkingTokens }) {
  return thinkingTokens >= OVERTHINK_MIN_TOKENS && thinkingTokens >= OVERTHINK_FACTOR * (outputTokens - thinkingTokens);
}

export function emptyOutput() {
  return { turns: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, toolCallTokens: 0, proseTokens: 0, overThinking: 0, outputUsd: 0, totalUsd: 0, spikes: 0, ...Object.fromEntries(THINKING_COUNTERS.map((name) => [name, 0])) };
}

function add(target, turn) {
  target.turns += 1;
  target.inputTokens += turn.inputTokens;
  target.outputTokens += turn.outputTokens;
  target.outputUsd += turn.outputUsd;
  target.totalUsd += turn.totalUsd;
  target.spikes += turn.spike ? 1 : 0;
  for (const name of [...SPLIT, ...THINKING_COUNTERS]) target[name] = (target[name] || 0) + turn[name];
  target.overThinking = (target.overThinking || 0) + (turn.overThinking ? 1 : 0);
}

// One bounded row per key, most recently used last.
function rowFor(map, key, create) {
  const row = map.get(key) || { ...create, ...emptyOutput() };
  map.delete(key);
  map.set(key, row);
  while (map.size > OUTPUT_ROW_MAX) map.delete(map.keys().next().value);
  return row;
}

// `identity` comes from fleetIdentity and may be null. `turn.inputTokens` is uncached input only.
export function recordOutputTurn(totals, identity, turn, { providers, fallback } = {}) {
  const count = (value) => Math.max(0, Number(value) || 0);
  const tokens = {
    inputTokens: count(turn.inputTokens),
    cacheReadTokens: count(turn.cacheReadTokens),
    cacheWriteTokens: count(turn.cacheWriteTokens),
    cacheWrite1hTokens: count(turn.cacheWrite1hTokens),
    outputTokens: count(turn.outputTokens),
  };
  // A reply without usage says nothing.
  const input = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  if (!input && !tokens.outputTokens) return null;
  const cost = replyCost({ ...tokens, model: turn.model, isFree: turn.isFree, providers, fallback });
  const key = identity ? `${identity.session}|${identity.agentId || identity.agentType || identity.requestClass || "main"}` : "";
  const model = redactLogText(String(turn.model || "")).slice(0, 200);
  let row = null;
  if (key) {
    row = rowFor(rows, key, { session: identity.session, agent: identity.agentType || identity.requestClass || "main", agentId: identity.agentId, maxOutputTokens: 0 });
    row.model = model;
  }
  const spike = Boolean(row && row.turns >= SPIKE_MIN_PRIOR_TURNS && tokens.outputTokens >= SPIKE_MIN_TOKENS
    && tokens.outputTokens > SPIKE_FACTOR * (row.outputTokens / row.turns));
  const split = splitOutput(tokens.outputTokens, turn.meter);
  const overThinking = isOverThinking({ outputTokens: tokens.outputTokens, ...split });
  const record = { inputTokens: input, outputTokens: tokens.outputTokens, spike, overThinking, ...split, ...thinkingCounters(turn.meter, split.thinkingTokens), ...cost };
  if (identity?.session) add(rowFor(sessionRows, identity.session, { session: identity.session }), record);
  if (model) add(rowFor(modelRows, model, { model }), record);
  if (overThinking) {
    const at = new Date().toISOString();
    overThinkingTurns = [{ at, session: identity?.session || "", agent: row?.agent || "", agentId: row?.agentId || "", model, outputTokens: tokens.outputTokens, ...split }, ...overThinkingTurns].slice(0, OVERTHINK_TURN_MAX);
  }
  if (row) {
    add(row, record);
    row.maxOutputTokens = Math.max(row.maxOutputTokens, tokens.outputTokens);
  }
  add(totals, record);
  return record;
}

const withShares = (value) => ({
  ...value,
  outputPerInput: value.inputTokens ? value.outputTokens / value.inputTokens : null,
  outputCostShare: value.totalUsd ? value.outputUsd / value.totalUsd : null,
  thinking: describeThinking(value),
  ...outputAdvice(value),
});

const ranked = (map) => [...map.values()].map(withShares).sort((a, b) => b.outputUsd - a.outputUsd || b.outputTokens - a.outputTokens);

// Costliest output first.
export function outputStats(totals) {
  return {
    totals: withShares({ ...emptyOutput(), ...totals }),
    // One row per session and agent lane.
    sessions: ranked(rows),
    bySession: ranked(sessionRows),
    models: ranked(modelRows),
    overThinkingTurns: [...overThinkingTurns],
  };
}
