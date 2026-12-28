// Opt-in policies for side lanes of API-key traffic: offload to a cheaper model (settings.auxOffload) and lower effort
// and output limits (settings.laneCaps). Both are decided on a lane's first request and then held for its whole life,
// so the lane keeps one model and one cache. Subscription passthrough never comes through here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { conversationKey } from "./cache-boosters.js";
import { atomicWriteJson, providerById, stingyHome } from "./config.js";
import { redactLogText } from "./redact.js";
import { longContextDefaults, priceFor, rateCard } from "./pricing.js";
import { clientEffort } from "./lane-caps.js";
import { effectiveRoutingMode, resolveAgent, resolveRoute, routeChat } from "./router.js";
import { paidBudget, spentLimit } from "./agent-budgets.js";
import { estimateInputTokens, loadState } from "./state.js";

const LANE_MAX = 2000;
const LANE_FILE = "offload-lanes.json";

const CODEX_KINDS = { review: "explorer", compact: "compaction", memory_consolidation: "auxiliary", collab_spawn: "worker" };
const ROLE_KINDS = { explorer: "explorer", reviewer: "explorer", summarizer: "auxiliary", heartbeat: "heartbeat" };

const header = (headers, name) => String(headers?.[name] || "").trim();

function hintKind(requestClass, agentType) {
  // A fork shares its parent's prefix, whatever class it reports.
  if (agentType === "fork") return "fork";
  if (requestClass === "auxiliary" || requestClass === "compaction") return requestClass;
  if (requestClass && requestClass !== "subagent" && requestClass !== "workflow") return "main";
  return agentType === "explore" ? "explorer" : "worker";
}

// The first source that says anything decides: Claude Code hints, Claude Code agent ids, Codex, then StingyRoute's own.
// Kinds: main, worker, fork (left alone), explorer, auxiliary, compaction, heartbeat (capped, never offloaded).
export function classifyTraffic(headers = {}) {
  const agentId = header(headers, "x-claude-code-agent-id");
  const requestClass = header(headers, "x-claude-code-request-class").toLowerCase();
  const agentType = header(headers, "x-claude-code-agent-type").toLowerCase();
  if (requestClass || agentType) return { source: "claude-hint", kind: hintKind(requestClass, agentType), agentId };
  // An id separates the lane from the main one but says nothing about what it may do, or whether it is a fork.
  if (agentId || header(headers, "x-claude-code-parent-agent-id")) return { source: "claude-agent-id", kind: "worker", agentId };
  const codex = header(headers, "x-openai-subagent").toLowerCase();
  if (codex) return { source: "codex", kind: Object.hasOwn(CODEX_KINDS, codex) ? CODEX_KINDS[codex] : "worker", agentId: "" };
  const role = header(headers, "x-stingyroute-role").toLowerCase();
  const named = header(headers, "x-stingyroute-agent").slice(0, 120);
  if (role || named) return { source: "stingyroute", kind: Object.hasOwn(ROLE_KINDS, role) ? ROLE_KINDS[role] : "worker", agentId: named };
  return { source: "none", kind: "main", agentId: "" };
}

// Why this request must not leave its normal route, or "".
export function offloadSkipReason(body, headers = {}) {
  if (body?.safeguards !== undefined) return "safeguards";
  const userId = body?.metadata?.user_id;
  const text = typeof userId === "string" ? userId : JSON.stringify(userId ?? "");
  if (/"fallback_check"\s*:\s*1(?![\d.])/.test(text)) return "fallback_check";
  if (header(headers, "x-claude-code-agent-type").toLowerCase() === "fork") return "fork";
  return "";
}

function kindEnabled(settings, kind) {
  return (kind === "explorer" || kind === "auxiliary" || kind === "compaction") && settings[kind] === true;
}

function laneId(traffic, body, headers) {
  // A named agent keeps one lane even if its history is compacted. Anything else is told apart by its conversation.
  const parts = traffic.agentId
    ? [header(headers, "x-claude-code-session-id") || header(headers, "x-stingyroute-session"), traffic.agentId, traffic.kind]
    : [conversationKey(body, headers), header(headers, "x-openai-subagent"), traffic.kind];
  return crypto.createHash("sha256").update(JSON.stringify([traffic.source, ...parts])).digest("hex").slice(0, 32);
}

// Pins are written to disk, so a restart cannot move a running lane to another model. They hold no request content.
let lanes = new Map();
let loadedFrom = "";
const pending = new Map();

export function resetAuxOffload() {
  lanes = new Map();
  loadedFrom = "";
  pending.clear();
}

function laneStore() {
  const file = path.join(stingyHome(), LANE_FILE);
  if (file === loadedFrom) return lanes;
  loadedFrom = file;
  lanes = new Map();
  try {
    for (const [key, pin] of JSON.parse(fs.readFileSync(file, "utf8"))) {
      if (pin?.native === true || pin?.caps !== undefined || (typeof pin?.providerId === "string" && typeof pin.model === "string")) lanes.set(key, pin);
    }
  } catch {
    // No file yet, or a damaged one.
  }
  return lanes;
}

function getPin(key) {
  const store = laneStore();
  const pin = store.get(key);
  if (pin) {
    store.delete(key);
    store.set(key, pin);
  }
  return pin;
}

function setPin(key, pin) {
  const store = laneStore();
  const old = store.get(key);
  if (old && JSON.stringify(old) === JSON.stringify(pin)) return;
  store.delete(key);
  store.set(key, pin);
  while (store.size > LANE_MAX) store.delete(store.keys().next().value);
  try {
    atomicWriteJson(loadedFrom, [...store]);
  } catch (err) {
    console.log(`[aux-offload] could not save lanes: ${redactLogText(err.message)}`);
  }
}

const hasReplies = (messages) => messages.some((message) => message?.role === "assistant");

// The effort and max_tokens caps for this request, or null. The lane's first request decides, so a warm lane never
// sees its effort change. Explicit client values stay when they are stricter.
function laneCapsFor(args, requestHeaders) {
  const settings = args.config.settings?.laneCaps;
  if (settings?.enabled !== true) return null;
  const traffic = classifyTraffic(requestHeaders);
  if (!["explorer", "auxiliary", "heartbeat"].includes(traffic.kind) || settings[traffic.kind] !== true) return null;
  const request = args.clientBody || args.body;
  const key = `caps:${laneId(traffic, request, requestHeaders)}`;
  if (offloadSkipReason(request, requestHeaders)) {
    // Auxiliary calls are one-shot. Other lanes go on, and stay uncapped from here.
    if (traffic.kind !== "auxiliary") setPin(key, { caps: null });
    return null;
  }
  let pin = getPin(key);
  if (!pin) {
    // Replies already in the history mean the lane, or the conversation it continues, may be warm.
    const caps = hasReplies(args.body.messages) ? null : { effort: settings.effort, maxTokens: settings.maxTokens };
    pin = { caps };
    setPin(key, pin);
  }
  return pin.caps ? { ...pin.caps, asked: clientEffort(request) } : null;
}

// Output assumed when comparing targets. Side lanes reply briefly and read a lot.
const COMPARE_OUTPUT_TOKENS = 1000;

// Estimated cost of one call on a provider for a prompt of this size, or null when its price is unknown.
function callUsd(provider, promptTokens) {
  if (provider.isFree === true) return 0;
  const listed = provider.modelPrices?.[provider.model] || provider;
  let input = Number(listed.inputCostPer1M);
  let output = Number(listed.outputCostPer1M);
  if (!(input > 0)) {
    const table = priceFor(provider.model);
    if (!table) return null;
    ({ input, output } = table);
  }
  const tier = provider.longContextThreshold == null ? longContextDefaults(provider.model) : provider;
  const over = tier.longContextThreshold && promptTokens > tier.longContextThreshold;
  const inputRate = input * (over ? Number(tier.longContextInputMultiplier ?? 2) : 1);
  const outputRate = (output || 0) * (over ? Number(tier.longContextOutputMultiplier ?? 2) : 1);
  return (promptTokens * inputRate + COMPARE_OUTPUT_TOKENS * outputRate) / 1_000_000;
}

// Haiku 5.5 is 5x dearer past 100k prompt tokens. Such a lane tries it only after the targets that are now cheaper.
// Every other provider keeps the order the user gave.
export function cliffOrder(providers, waterfall, promptTokens) {
  const order = [...(waterfall || [])];
  const find = (id) => providers.find((provider) => provider.id === id);
  for (const id of waterfall || []) {
    const haiku = find(id);
    if (!haiku || !rateCard(haiku.model, [], promptTokens)?.longContext || !/haiku-5[-.]5/i.test(haiku.model)) continue;
    const cost = callUsd(haiku, promptTokens);
    const at = order.indexOf(id);
    let last = -1;
    for (let i = at + 1; i < order.length; i += 1) {
      const other = find(order[i]);
      const usd = other ? callUsd(other, promptTokens) : null;
      if (usd != null && usd < cost) last = i;
    }
    if (last >= 0) {
      order.splice(at, 1);
      order.splice(last, 0, id);
    }
  }
  return order;
}

// The routeChat arguments for an offloaded request, or null when the client's own limits rule the target out.
// The target never loosens what the original route allowed: free-only, paid-only, training, budget and cost caps.
function offloadArgs(args, settings, pin) {
  const { config, body, headers } = args;
  const origin = resolveRoute(config, body, headers);
  const base = config.profiles?.[settings.target];
  if (origin.error || !base) return null;
  const mode = effectiveRoutingMode(config, origin.profile, headers);
  const targetMode = effectiveRoutingMode(config, base, headers);
  if (mode === "paid-only" && targetMode !== "paid-only") return null;
  const originBudget = paidBudget(origin.profile, config, mode);
  const spent = Boolean(spentLimit({ state: loadState(), config, profile: origin.profile, profileName: origin.profileName, agent: resolveAgent(headers), routingMode: mode }));
  const costCaps = [origin.profile.maxRequestCostUsd, base.maxRequestCostUsd].filter((cap) => cap != null);
  const profile = {
    ...base,
    // Only the first request of a lane chooses. The pin then holds, however far the prompt grows.
    waterfall: pin ? [pin.providerId] : cliffOrder(config.providers, base.waterfall, estimateInputTokens(args.clientBody || body, 1)),
    excludeTrainingFree: Boolean(base.excludeTrainingFree || origin.profile.excludeTrainingFree),
    dailyBudgetUsd: Math.min(originBudget, paidBudget(base, config, targetMode)),
    ...(costCaps.length ? { maxRequestCostUsd: Math.min(...costCaps) } : {}),
  };
  const providers = pin
    ? config.providers.map((provider) => (provider.id === pin.providerId ? { ...provider, model: pin.model } : provider))
    : config.providers;
  return {
    ...args,
    config: { ...config, providers, profiles: { ...config.profiles, [settings.target]: profile } },
    body: { ...body, model: settings.target },
    headers: {
      ...headers,
      "x-stingy-profile": settings.target,
      // A spent cap on the original profile leaves only free providers.
      ...(mode === "free-only" || (spent && mode !== "paid-only") ? { "x-stingy-free-only": "1" } : {}),
    },
    // Warming belongs to the model the client asked for.
    keepWarm: null,
    laneOffload: { requestedModel: String(body.model || "") },
  };
}

// Auto mode answers safeguards and fallback_check requests before the lane policies run (native to Anthropic, or a
// 400). The lane still has to learn about them, so a long-lived lane stays native and uncapped from then on.
export function noteGuardedLane(config, body, headers = {}) {
  const reason = offloadSkipReason(body, headers);
  if (reason !== "safeguards" && reason !== "fallback_check") return;
  const traffic = classifyTraffic(headers);
  const key = laneId(traffic, body, headers);
  const offload = config.settings?.auxOffload;
  if (offload?.enabled === true && kindEnabled(offload, traffic.kind) && traffic.kind === "explorer") setPin(key, { native: true });
  const caps = config.settings?.laneCaps;
  if (caps?.enabled === true && ["explorer", "heartbeat"].includes(traffic.kind) && caps[traffic.kind] === true) setPin("caps:" + key, { caps: null });
}

// routeChat with the side-lane policies applied. `requestHeaders` and `args.clientBody` are the request as the client
// sent it.
export async function routeWithLanePolicies(args, requestHeaders) {
  return routeWithAuxOffload({ ...args, laneCaps: laneCapsFor(args, requestHeaders) }, requestHeaders);
}

async function routeWithAuxOffload(args, requestHeaders) {
  const settings = args.config.settings?.auxOffload;
  if (settings?.enabled !== true) return routeChat(args);
  const traffic = classifyTraffic(requestHeaders);
  if (!kindEnabled(settings, traffic.kind)) return routeChat(args);
  const request = args.clientBody || args.body;
  const key = laneId(traffic, request, requestHeaders);
  // Explorers run for many turns. Auxiliary and compaction calls are one-shot and carry history from the start.
  const longLived = traffic.kind === "explorer";
  if (offloadSkipReason(request, requestHeaders)) {
    if (longLived) setPin(key, { native: true });
    return routeChat(args);
  }
  // Parallel first requests on one lane must not pick different providers.
  while (pending.has(key)) await pending.get(key);
  const pin = getPin(key);
  if (pin?.native) return routeChat(args);

  if (pin) {
    const provider = providerById(args.config, pin.providerId);
    const next = provider && provider.enabled !== false ? offloadArgs(args, settings, pin) : null;
    // Quota, budget and upstream errors are returned as they are: falling back would switch the lane's model.
    if (next) return routeChat(next);
    setPin(key, { native: true });
    return routeChat(args);
  }

  // A lane that already has replies started on another model.
  const started = longLived && hasReplies(args.body.messages);
  const next = started ? null : offloadArgs(args, settings, null);
  if (!next) {
    setPin(key, { native: true });
    return routeChat(args);
  }
  let release;
  pending.set(key, new Promise((resolve) => { release = resolve; }));
  try {
    let result = null;
    try {
      result = await routeChat(next);
    } catch (err) {
      if (args.signal?.aborted) throw err;
      console.log(`[aux-offload] offload failed: ${redactLogText(err.message)}`);
    }
    if (result?.status === 200) {
      setPin(key, { providerId: result.provider.id, model: result.provider.model });
      console.log(`[aux-offload] ${traffic.kind} lane (${traffic.source}) pinned to ${result.provider.id}/${result.provider.model}`);
      return result;
    }
    // The client left, so nothing is known about the lane yet.
    if (args.signal?.aborted || result?.status === 499) return result;
    setPin(key, { native: true });
  } finally {
    pending.delete(key);
    release();
  }
  return routeChat(args);
}
