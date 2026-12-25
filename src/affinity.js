// Cache-aware offload decisions: one model per user turn, no offload that costs more than a warm cache read, and one
// step up when a cheap model stalls. Only the order of providers changes here. Request bytes are never touched.
// State is held in memory, so a restart forgets it.
import crypto from "node:crypto";
import { conversationKey } from "./cache-boosters.js";
import { checkHistoryLoop } from "./loop-guard.js";

// The default provider prompt-cache TTL. An older cache read says nothing about what is cached now.
export const WARM_TTL_MS = 5 * 60 * 1000;
export const STALL_REPEATS = 2;
export const STALL_ERRORS = 2;
const LANE_TTL_MS = 60 * 60 * 1000;
const LANE_MAX = 1000;

const lanes = new Map();

export function resetAffinity() {
  lanes.clear();
}

function laneEntry(lane, now) {
  let entry = lanes.get(lane);
  if (!entry || now - entry.at > LANE_TTL_MS) entry = {};
  lanes.delete(lane);
  entry.at = now;
  lanes.set(lane, entry);
  while (lanes.size > LANE_MAX) lanes.delete(lanes.keys().next().value);
  return entry;
}

// Subagents share a session id with the main thread, so each one is its own lane.
export function laneKey(body, headers = {}) {
  const agent = headers["x-claude-code-agent-id"] || headers["x-claude-code-agent-type"] || headers["x-claude-code-request-class"] || "";
  return `${conversationKey(body, headers)}:${String(agent).slice(0, 120)}`;
}

const isToolResult = (msg) => msg?.role === "tool" || (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result"));

// Text only, so a cache marker that moves between requests does not look like a new prompt.
function promptText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text || part?.image_url?.url || part?.source?.data || "")).join("\n");
}

// Finds the user prompt this request belongs to. `continuation` is true while tool results are being answered.
// Takes OpenAI or native Anthropic messages.
export function turnOf(messages) {
  let start = -1;
  let toolSinceAssistant = false;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (msg?.role === "assistant") toolSinceAssistant = false;
    else if (isToolResult(msg)) toolSinceAssistant = true;
    // Text sent next to tool results, such as a reminder, is part of the running turn.
    else if (msg?.role === "user" && !toolSinceAssistant) start = i;
  }
  const text = start < 0 ? "" : promptText(list[start].content);
  const anchor = `${start}:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
  return { anchor, start, continuation: toolSinceAssistant };
}

export function cacheAwareOptions(settings) {
  const raw = settings?.cacheAwareRouting || {};
  return {
    userTurn: (raw.classificationMode ?? "user_turn") === "user_turn",
    breakEven: raw.breakEven !== false,
    stallEscalation: raw.stallEscalation !== false,
  };
}

// True when rewriting the whole prompt on the cheap model costs more than reading the warm cache.
export function warmCacheWins({ warmReadPer1M, cacheReadTokens, cheapInputPer1M, promptTokens }) {
  return cacheReadTokens > 0 && cheapInputPer1M * promptTokens > warmReadPer1M * cacheReadTokens;
}

// Why the current model looks stuck, or "" when it does not. Only messages from `from` on are judged.
export function stallReason(messages, settings, from = 0) {
  const recent = messages.slice(Math.max(0, from));
  const repeats = checkHistoryLoop(recent, { ...settings, loopThreshold: Number.MAX_SAFE_INTEGER }).count;
  if (repeats >= STALL_REPEATS) return "repeated-call";
  let errors = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (recent[i]?.role !== "tool") continue;
    if (recent[i].is_error !== true) break;
    errors += 1;
  }
  return errors >= STALL_ERRORS ? "tool-errors" : "";
}

// The next provider up from `currentId`. Tiers follow list price, and waterfall order breaks ties.
function nextTier(candidates, current, price) {
  const ladder = [...candidates].sort((a, b) => price(a).input - price(b).input);
  const at = ladder.findIndex((provider) => provider.id === current.id);
  if (at >= 0) return ladder[at + 1] || null;
  return ladder.find((provider) => price(provider).input > price(current).input) || null;
}

const toFront = (list, first) => [first, ...list.filter((provider) => provider !== first)];

// Orders the eligible providers for one routed request. `price(provider)` returns { input, cacheRead } per 1M tokens,
// `promptTokens(provider)` the estimated prompt size, and `findProvider(id)` a configured provider.
// Returns { selected, bypassed, ticket }. An empty `selected` means the turn belongs back on the subscription.
export function planRoute({ lane, scope, messages, candidates, settings, offloaded = false, price, promptTokens, findProvider, now = Date.now() }) {
  const options = cacheAwareOptions(settings);
  const entry = laneEntry(lane, now);
  const turn = turnOf(messages);
  const pin = entry.route?.scope === scope ? entry.route : null;
  const sameTurn = Boolean(pin && pin.anchor === turn.anchor);
  const watermark = sameTurn && pin.watermark <= messages.length ? pin.watermark : 0;
  const ticket = { lane, scope, anchor: turn.anchor, watermark, offloaded };
  const plan = { selected: candidates, bypassed: [], ticket };
  if (!candidates.length) return plan;
  const current = pin ? candidates.find((provider) => provider.id === pin.providerId) || findProvider(pin.providerId) : null;
  const held = options.userTurn && sameTurn && turn.continuation ? candidates.find((provider) => provider.id === pin.providerId) : null;

  const stalled = options.stallEscalation && current
    && (entry.stallPending || (turn.continuation && stallReason(messages, settings, Math.max(turn.start + 1, watermark))));
  if (stalled) {
    const next = nextTier(candidates, current, price);
    if (next) {
      ticket.escalatedTo = next.id;
      ticket.escalatedWatermark = messages.length;
      plan.selected = toFront(candidates, next);
      plan.bypassed.push({ id: current.id, reason: "stall_escalation" });
      return plan;
    }
    // An offloaded turn with no provider left above it goes back to the model the client asked for.
    if (offloaded) {
      plan.selected = [];
      plan.bypassed = candidates.map((provider) => ({ id: provider.id, reason: "stall_escalation" }));
      return plan;
    }
    // Already on the top tier: the attempt after a block stays there instead of starting over on the cheapest.
    if (entry.stallPending && candidates.includes(current)) {
      plan.selected = toFront(candidates, current);
      return plan;
    }
  }
  if (held) {
    plan.selected = toFront(candidates, held);
    return plan;
  }
  if (!options.breakEven) return plan;

  const costsMore = (cheap, warm) => price(cheap).input < warm.input && warmCacheWins({
    warmReadPer1M: warm.cacheRead,
    cacheReadTokens: warm.cacheReadTokens,
    cheapInputPer1M: price(cheap).input,
    promptTokens: promptTokens(cheap),
  });
  if (offloaded) {
    // The warm model is the subscription one, which is not in the waterfall.
    const primary = entry.primary && now - entry.primary.at <= WARM_TTL_MS ? entry.primary : null;
    if (!primary?.price) return plan;
    const warm = { ...primary.price, cacheReadTokens: primary.cacheReadTokens };
    plan.selected = candidates.filter((provider) => !costsMore(provider, warm));
    plan.bypassed = candidates.filter((provider) => costsMore(provider, warm)).map((provider) => ({ id: provider.id, reason: "warm_cache" }));
    return plan;
  }
  const warm = pin && now - pin.at <= WARM_TTL_MS ? candidates.find((provider) => provider.id === pin.providerId) : null;
  const first = candidates[0];
  if (warm && first !== warm && costsMore(first, { ...price(warm), cacheReadTokens: pin.cacheReadTokens })) {
    plan.selected = toFront(candidates, warm);
    plan.bypassed.push({ id: first.id, reason: "warm_cache" });
  }
  return plan;
}

// Records which provider answered, which is what the rest of the turn is pinned to.
export function noteServed(ticket, providerId, now = Date.now()) {
  if (!ticket) return;
  const entry = laneEntry(ticket.lane, now);
  const same = entry.route?.scope === ticket.scope && entry.route.providerId === providerId;
  const escalated = ticket.escalatedTo === providerId;
  entry.route = {
    scope: ticket.scope,
    anchor: ticket.anchor,
    providerId,
    watermark: escalated ? ticket.escalatedWatermark : ticket.watermark,
    cacheReadTokens: same ? entry.route.cacheReadTokens : 0,
    at: now,
  };
  // A failed escalation is tried again on the next request.
  if (!ticket.escalatedTo || escalated) entry.stallPending = false;
  // The subscription model is no longer the one this lane is warm on.
  if (ticket.offloaded) delete entry.primary;
}

export function noteCacheRead(ticket, providerId, cacheReadTokens, now = Date.now()) {
  const route = ticket && lanes.get(ticket.lane)?.route;
  if (!route || route.providerId !== providerId) return;
  route.cacheReadTokens = cacheReadTokens || 0;
  route.at = now;
}

// The loop guard answered for this lane, so its next request should use a stronger model.
export function noteStall(lane, now = Date.now()) {
  laneEntry(lane, now).stallPending = true;
}

// What the subscription model last read from its cache on this lane. `price` is null when it is unknown.
export function notePrimaryCache(lane, { price, cacheReadTokens }, now = Date.now()) {
  laneEntry(lane, now).primary = { price, cacheReadTokens: cacheReadTokens || 0, at: now };
}

// The native-or-offload choice the current turn already made, or "" for a new turn.
export function heldChoice(lane, messages, settings, now = Date.now()) {
  if (!cacheAwareOptions(settings).userTurn) return "";
  const turn = turnOf(messages);
  const choice = lanes.get(lane)?.choice;
  if (!turn.continuation || !choice || choice.anchor !== turn.anchor || now - choice.at > LANE_TTL_MS) return "";
  return choice.value;
}

export function noteChoice(lane, messages, value, now = Date.now()) {
  laneEntry(lane, now).choice = { anchor: turnOf(messages).anchor, value, at: now };
}
