// Attributes each request's cost to the tool calls whose results arrived in it. Read-only, in memory and bounded.
// The provider's usage split is priced at list price, the same way replyCost does it, and divided among the arriving
// results by their estimated size. The parts always add up to the request cost.
// STINGYROUTE_TOOL_COST=off turns it off.
import { requestContext } from "./mcp-bloat.js";
import { estimateTokensFromText } from "./optimizer.js";
import { fallbackPrice, priceFor } from "./pricing.js";
import { redactLogText } from "./redact.js";

export const TOOL_COST_LIMITS = { calls: 200, names: 100, lanes: 50, largePerLane: 20, top: 15 };
// A result this large is followed into later turns, where it is read from cache again.
export const LARGE_RESULT_TOKENS = 2000;
const IMAGE_TOKENS = 1500;
const PARTS = ["inputUsd", "cacheReadUsd", "cacheWriteUsd", "outputUsd"];
const OTHER = "(other)";

const calls = new Map();
const names = new Map();
const lanes = new Map();
let totals = emptyTotals();

function emptyCost() {
  return { inputUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0, totalUsd: 0 };
}

function emptyTotals() {
  return { requests: 0, toolRequests: 0, ...emptyCost(), toolUsd: 0, noToolUsd: 0 };
}

export function resetToolCost() {
  calls.clear();
  names.clear();
  lanes.clear();
  totals = emptyTotals();
}

const enabled = () => !/^(0|off|false)$/i.test(String(process.env.STINGYROUTE_TOOL_COST || ""));
const clean = (value, max = 80) => redactLogText(String(value || "")).slice(0, max);

const IMAGE_TYPES = new Set(["image", "input_image", "image_url", "computer_screenshot"]);

// Base64 image data would read as hundreds of thousands of tokens, so an image counts as a fixed amount.
function resultTokens(content) {
  let images = 0;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "", (key, value) => {
    if (value && typeof value === "object" && IMAGE_TYPES.has(value.type)) {
      images += 1;
      return undefined;
    }
    return value;
  });
  return estimateTokensFromText(text || "") + images * IMAGE_TOKENS;
}

const isCall = (type) => /(_call|tool_use)$/.test(String(type || ""));
const isOutput = (type) => /_call_output$/.test(String(type || ""));

// The tool results in a request: `arrived` are those after the last model turn, `history` every id it carries.
export function toolResults(body) {
  const called = new Map();
  const items = [];
  // Each entry is either a model turn or one result.
  const result = (id, name, content) => items.push({ id: String(id || ""), name, content });
  const modelTurn = () => items.push(null);

  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (msg?.role === "assistant") {
        modelTurn();
        for (const block of Array.isArray(msg.content) ? msg.content : []) if (isCall(block?.type)) called.set(String(block.id), block.name);
        for (const call of msg.tool_calls || []) called.set(String(call?.id), call?.function?.name);
      } else if (msg?.role === "tool") result(msg.tool_call_id, msg.name, msg.content);
      else {
        for (const block of Array.isArray(msg?.content) ? msg.content : []) {
          if (block?.type === "tool_result") result(block.tool_use_id, "", block.content);
        }
      }
    }
  } else if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (isOutput(item?.type)) result(item.call_id, "", item.output);
      else if (isCall(item?.type) || item?.type === "reasoning" || item?.role === "assistant") {
        modelTurn();
        if (item.call_id) called.set(String(item.call_id), item.name || item.type);
      }
    }
  } else if (Array.isArray(body?.contents)) {
    for (const [turn, content] of body.contents.entries()) {
      if (content?.role === "model") modelTurn();
      else {
        for (const [index, part] of (content?.parts || []).entries()) {
          const response = part?.functionResponse;
          if (response) result(response.id || `${response.name}@${turn}.${index}`, response.name, response.response);
        }
      }
    }
  }

  const named = (item) => ({ id: item.id, name: clean(called.get(item.id) || item.name || "unknown", 120), content: item.content });
  const last = items.lastIndexOf(null);
  return {
    arrived: items.slice(last + 1).map(named),
    history: new Set(items.filter(Boolean).map((item) => item.id)),
  };
}

function usageCost(price, turn) {
  const usd = (tokens, per1M) => (Math.max(0, Number(tokens) || 0) * per1M) / 1_000_000;
  const cost = {
    inputUsd: usd(turn.inputTokens, price.input),
    cacheReadUsd: usd(turn.cacheReadTokens, price.cacheRead),
    // Cache writes are billed at 1.25x input on the short TTL.
    cacheWriteUsd: usd(turn.cacheWriteTokens, price.input * 1.25),
    outputUsd: usd(turn.outputTokens, price.output),
  };
  cost.totalUsd = PARTS.reduce((sum, part) => sum + cost[part], 0);
  return cost;
}

function addCost(target, cost) {
  for (const part of [...PARTS, "totalUsd"]) target[part] += cost[part];
}

function nameRow(name) {
  let row = names.get(name);
  if (row) return row;
  // A full table folds new names into one row, so the sums stay whole.
  if (names.size >= TOOL_COST_LIMITS.names && name !== OTHER) return nameRow(OTHER);
  row = { name, calls: 0, resultTokens: 0, ...emptyCost(), directUsd: 0, laterCacheReadUsd: 0 };
  names.set(name, row);
  return row;
}

const worth = (call) => call.totalUsd + call.laterCacheReadUsd;

function keepCall(key, call) {
  calls.set(key, call);
  if (calls.size <= TOOL_COST_LIMITS.calls) return;
  let cheapest = null;
  for (const [id, row] of calls) if (id !== key && (!cheapest || worth(row) < worth(cheapest[1]))) cheapest = [id, row];
  calls.delete(cheapest[0]);
}

function laneRow(key) {
  const large = lanes.get(key) || new Map();
  lanes.delete(key);
  lanes.set(key, large);
  while (lanes.size > TOOL_COST_LIMITS.lanes) lanes.delete(lanes.keys().next().value);
  return large;
}

// The body is the client's own and may be odd. This runs as a response ends, so it must never throw.
function readResults(body) {
  try {
    return toolResults(body);
  } catch {
    return { arrived: [], history: new Set() };
  }
}

// `turn.inputTokens` is uncached input only.
export function recordToolTurn(identity, turn, { providers, fallback } = {}, body = requestContext()?.client) {
  if (!enabled()) return null;
  const tokens = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"].reduce((sum, name) => sum + (Number(turn?.[name]) || 0), 0);
  if (!tokens) return null;
  const price = turn.isFree ? { input: 0, output: 0, cacheRead: 0 } : priceFor(turn.model, providers) || fallback || fallbackPrice();
  const cost = usageCost(price, turn);
  totals.requests += 1;
  addCost(totals, cost);

  const session = identity?.session || "";
  const agent = identity?.agentId || identity?.agentType || identity?.requestClass || "main";
  const lane = `${session}|${agent}`;
  const { arrived, history } = readResults(body);
  const large = laneRow(lane);
  const fresh = new Set(arrived.map((item) => item.id));
  if (turn.cacheReadTokens > 0) {
    for (const [id, call] of large) {
      if (!history.has(id) || fresh.has(id)) continue;
      const later = (Math.min(call.resultTokens, turn.cacheReadTokens) * price.cacheRead) / 1_000_000;
      call.laterCacheReadUsd += later;
      call.laterReads += 1;
      nameRow(call.name).laterCacheReadUsd += later;
    }
  }

  if (!arrived.length) {
    totals.noToolUsd += cost.totalUsd;
    return { cost, calls: [] };
  }
  totals.toolRequests += 1;
  totals.toolUsd += cost.totalUsd;
  const sizes = arrived.map((item) => Math.max(1, resultTokens(item.content)));
  const size = sizes.reduce((sum, value) => sum + value, 0);
  // Cache writes, when there are any, are where new content is billed.
  const newRate = turn.cacheWriteTokens > 0 ? price.input * 1.25 : price.input;
  const left = { ...cost };
  const shares = arrived.map((item, index) => {
    const share = {};
    for (const part of [...PARTS, "totalUsd"]) {
      // The last result takes what is left, so the parts add up exactly.
      share[part] = index === arrived.length - 1 ? left[part] : (cost[part] * sizes[index]) / size;
      left[part] -= share[part];
    }
    const key = `${lane}|${item.id}`;
    const row = nameRow(item.name);
    let call = calls.get(key);
    if (!call) {
      call = { id: clean(item.id, 40), name: item.name, session, agent, model: clean(turn.model, 200), resultTokens: sizes[index], ...emptyCost(), directUsd: 0, laterCacheReadUsd: 0, laterReads: 0 };
      row.calls += 1;
      row.resultTokens += sizes[index];
    }
    const direct = (sizes[index] * newRate) / 1_000_000;
    addCost(call, share);
    addCost(row, share);
    call.directUsd += direct;
    row.directUsd += direct;
    keepCall(key, call);
    if (sizes[index] >= LARGE_RESULT_TOKENS && item.id) {
      large.set(item.id, call);
      while (large.size > TOOL_COST_LIMITS.largePerLane) large.delete(large.keys().next().value);
    }
    return { id: item.id, name: item.name, ...share };
  });
  return { cost, calls: shares };
}

export function toolCostStats() {
  const top = (map, score) => [...map.values()].sort((a, b) => score(b) - score(a)).slice(0, TOOL_COST_LIMITS.top).map((row) => ({ ...row }));
  return {
    totals: { ...totals },
    topTools: top(names, (row) => row.totalUsd),
    topCalls: top(calls, (row) => row.totalUsd),
    // Both are estimates: list prices, and result sizes counted from characters.
    estimated: ["directUsd", "laterCacheReadUsd"],
  };
}
