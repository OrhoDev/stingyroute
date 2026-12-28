// /v1/responses forwarded to OpenAI's own Responses API, for what Chat Completions cannot express: a stored chain
// (`previous_response_id`) and the computer tool. A stateful request goes out as the client's own bytes, apart from
// the model name when the proxy picked the model. Usage is read from a copy of the reply.
import { resolveApiKey, providerById } from "./config.js";
import { isOpenAIUrl, joinUrl } from "./adapters/http.js";
import { openaiHeaders } from "./adapters/openai.js";
import { COMPUTER_ITEM_TYPES, COMPUTER_TOOL_TYPES, chatResponseToResponses, streamChatToResponsesSse } from "./adapters/responses-front.js";
import { applyCooldown, budgetOnlyHeld, effectiveRoutingMode, isForwardedModelFree, resolveAgent, resolveCost, resolveRoute, skipReason, billedUsageParts } from "./router.js";
import {
  estimateInputTokens, loadState, recordBudgetCap, recordCompletion, recordLoopBlock, recordOutput, recordVisualLoopBlock,
  recordRequestStart, reserveBudget,
} from "./state.js";
import { conversationKey } from "./cache-boosters.js";
import { isCredentialFailure, isPooled, leaseCredential, sessionKeyFor, warmWindowMs } from "./credential-pool.js";
import { applyComputerUse, checkChainLoop, storedChainKey } from "./computer-use.js";
import { filterArrivals } from "./arrival-filters.js";
import { relay, spliceJson } from "./passthrough-common.js";
import { confirmedCodexLoop } from "./passthrough-codex.js";
import { openaiBlockedJson } from "./loop-guard.js";
import { limitMessage, spentLimit } from "./agent-budgets.js";
import { sendStop } from "./agent-guard.js";
import { shapeStop, writeStop } from "./stop-shape.js";
import { fleetIdentity, nativeAnatomy, recordFleetTurn } from "./fleet.js";
import { createSplitMeter } from "./output-waste.js";
import { shadowFor } from "./pricing.js";
import { noteUpstreamRequest } from "./mcp-bloat.js";

const PIN_MAX = 2000;
const RELAYED_HEADERS = /^(content-type|content-length|content-encoding|cache-control|retry-after|retry-after-ms|x-should-retry|x-request-id|x-ratelimit-.*)$/;
// Which provider and key hold each stored response or conversation, and how many tokens it put in the context. A chain
// cannot move to another account, and the upstream bills its whole history again on every turn.
const pins = new Map();

const items = (body) => (Array.isArray(body?.input) ? body.input : []);

// The request refers to history that only the upstream holds.
const isStateful = (body) => body.previous_response_id != null || body.conversation != null || items(body).some((item) => item?.type === "item_reference");

function requiresNative(body) {
  return body.previous_response_id != null
    || items(body).some((item) => item?.type === "item_reference" || COMPUTER_ITEM_TYPES.has(item?.type))
    || (Array.isArray(body.tools) && body.tools.some((tool) => COMPUTER_TOOL_TYPES.has(tool?.type)));
}

// `nativeResponses` on a provider: true or "always" for another host that serves the Responses API, false to opt out.
function servesResponses(provider, settings) {
  if (provider?.dialect !== "openai" || provider.nativeResponses === false) return false;
  // A native body is not redacted, so a free tier that asks for redaction stays on the translated path.
  if (settings?.redactSecretsOnFreeTiers && provider.isFree && provider.mayLogOrTrain) return false;
  return Boolean(provider.nativeResponses) || isOpenAIUrl(provider.baseUrl);
}

/**
 * Null when the request should be translated as usual. A request that only works natively is planned when any
 * provider of its route serves Responses. `nativeResponses: "always"` also takes a route's ordinary requests,
 * so that the first turn of a chain gets a response id the upstream knows.
 */
export function planNativeResponses(config, body, headers) {
  const route = resolveRoute(config, body, headers);
  if (route.error || route.blockedFreeSlug) return null;
  const routingMode = effectiveRoutingMode(config, route.profile, headers);
  let providers = route.routeType === "passthrough" ? route.providers : (route.profile?.waterfall || []).map((id) => providerById(config, id));
  providers = providers.filter((provider) => provider && provider.enabled !== false && resolveApiKey(provider));
  if (route.routeType !== "passthrough" && routingMode === "free-first") {
    providers = [...providers.filter((p) => p.isFree === true), ...providers.filter((p) => p.isFree !== true)];
  }
  if (!requiresNative(body)) {
    const first = providers[0];
    if (!first || !servesResponses(first, config.settings) || (first.nativeResponses !== "always" && body.conversation == null)) return null;
  }
  const native = providers.filter((provider) => servesResponses(provider, config.settings));
  return native.length ? { route, routingMode, providers: native } : null;
}

function choose(config, plan, body, headers, agent, estimated, bytes) {
  const { route, routingMode } = plan;
  const pin = pins.get(storedChainKey(body));
  const pinned = pin && plan.providers.find((provider) => provider.id === pin.id);
  const state = loadState();
  const skipped = [];
  for (const candidate of pinned ? [pinned] : plan.providers) {
    const model = route.routeType === "passthrough" ? route.forwardModel || candidate.model : candidate.model;
    const lease = pinned ? null : leaseCredential(candidate, sessionKeyFor(body, headers, conversationKey(body, headers)), { warmMs: warmWindowMs(candidate, body, config.settings) });
    const env = pinned ? pin.env : lease?.env ?? candidate.apiKeyEnv;
    const provider = { ...candidate, apiKeyEnv: env, model, configuredModel: candidate.model };
    const reason = skipReason(provider, {
      config, profile: route.profile, profileName: route.profileName, agent, state, now: Date.now(), headers,
      estimatedTokens: estimated, bodyBytes: bytes, routingMode, freeOnly: routingMode === "free-only",
      // The upstream checks what its own model can take.
      hasImages: false, hasTools: false,
    });
    if (!reason) return { provider, lease, skipped };
    skipped.push({ id: provider.id, reason });
  }
  return { skipped };
}

function sendJson(res, status, payload, extra = {}) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body), ...extra });
  res.end(body);
}

function refuse(req, res, config, plan, agent, skipped) {
  const { profile, profileName } = plan.route;
  const state = loadState();
  const money = skipped.find((row) => row.reason === "budget" || row.reason === "max-request-cost");
  const freeOnly = skipped.length && skipped.every((row) => row.reason === "free_only");
  if (!money && !freeOnly) {
    return sendJson(res, 503, { error: { type: "no_provider", message: "No eligible provider is available for this request.", skipped } });
  }
  if (money) recordBudgetCap(state, { agent, profile: profileName, skipReasons: skipped, routingMode: plan.routingMode });
  const type = money ? (money.reason === "budget" ? "budget_exceeded" : "max_request_cost_exceeded") : "free_only";
  const message = money
    ? money.reason === "budget" ? limitMessage(spentLimit({ state, config, profile, profileName, agent, routingMode: plan.routingMode })) : "max_request_cost_exceeded: uncached worst-case input cost exceeds maxRequestCostUsd."
    : "No free provider is available and paid providers are disabled for this request.";
  // Money held by a request still in flight frees up, so only that refusal may be retried.
  const final = !(money?.reason === "budget" && budgetOnlyHeld(state, config, profile, profileName, agent, plan.routingMode));
  const shaped = final && shapeStop(req.headers, { kind: "daily_budget", message }, "openai");
  if (shaped) return writeStop(res, shaped);
  return sendJson(res, 429, { error: { type, message, skipped } }, final ? { "x-should-retry": "false" } : {});
}

// Records one turn the upstream billed, or may have billed. `usage` is the Responses usage object, or null.
function account(config, turn, usage) {
  const { provider, plan, agent, estimated, identity, body, meter } = turn;
  const cached = usage?.input_tokens_details?.cached_tokens || 0;
  const cacheWrite = usage?.input_tokens_details?.cache_write_tokens || 0;
  // `input_tokens` holds cache reads and writes too. Each token is billed at one of the three rates.
  const fresh = Math.max(0, (usage ? usage.input_tokens || 0 : estimated) - cached - cacheWrite);
  const billed = { prompt: fresh, completion: usage?.output_tokens || 0, cached, cacheWrite, promptIncludesCached: false };
  const parts = billedUsageParts(billed);
  const resolved = resolveCost(provider, { ...billed, cost: usage?.cost, is_byok: usage?.is_byok }, config);
  const isFree = isForwardedModelFree({ ...provider, model: provider.configuredModel }, provider.model, config);
  const shadow = shadowFor({
    runtime: config.runtime, providers: config.providers, model: String(body.model || ""), rawTokens: parts.promptTokens,
    promptTokens: parts.promptTokens, cacheReadTokens: parts.cached, cacheWriteTokens: parts.cacheWrite, outputTokens: parts.completion,
  });
  // Reasoning is left out of later turns, so counting it could refuse a request that fits the cap.
  if (usage) turn.contextTokens = parts.promptTokens + Math.max(0, parts.completion - (Number(usage.output_tokens_details?.reasoning_tokens) || 0));
  const state = loadState();
  const tokens = { model: provider.model, inputTokens: parts.uncached, cacheReadTokens: parts.cached, cacheWriteTokens: parts.cacheWrite, outputTokens: parts.completion };
  recordFleetTurn(identity, { ...tokens, costUsd: resolved.costUsd, anatomy: nativeAnatomy(body) });
  recordOutput(state, identity, { ...tokens, isFree, meter }, config);
  recordCompletion(state, {
    isFree,
    cachedTokens: parts.cached,
    cacheWriteTokens: parts.cacheWrite,
    rawTokens: parts.promptTokens,
    forwardedTokens: parts.promptTokens,
    costUsd: resolved.costUsd,
    costSource: resolved.costSource,
    generationId: turn.responseId || "",
    shadowUsd: shadow.usd,
    shadowBasis: shadow.basis,
    agent,
    profile: plan.route.profileName,
    provider: provider.id,
    model: provider.model,
    promptTokens: parts.promptTokens,
    completionTokens: parts.completion,
    skipReasons: turn.skipped,
    failovers: [],
    route: [provider.id],
    routingMode: plan.routingMode,
    routeType: plan.route.routeType,
  });
  console.log(`[${agent}/${plan.route.profileName}] ${provider.id}/${provider.model} (native responses) | in:${parts.promptTokens}(cached:${parts.cached}) out:${parts.completion} | $${resolved.costUsd.toFixed(4)}`);
}

export async function handleNativeResponses(req, res, config, { plan, raw, parsed }) {
  const headers = req.headers;
  const agent = resolveAgent(headers);
  const stateful = isStateful(parsed);
  const loopCheck = checkChainLoop(parsed, { headers, settings: config.settings });
  if (loopCheck?.stop) {
    recordVisualLoopBlock(loadState());
    return sendStop(res, loopCheck.stop, "openai");
  }

  let body = parsed;
  if (!stateful) {
    const blocked = confirmedCodexLoop(parsed.input, config.settings);
    if (blocked.blocked) {
      recordLoopBlock(loadState());
      const reply = openaiBlockedJson(parsed.model, blocked.message);
      if (!parsed.stream) return sendJson(res, 200, chatResponseToResponses(reply, parsed.model));
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      return res.end(streamChatToResponsesSse(reply, parsed.model));
    }
    // A full history can be optimized as on the translated path. A stored chain is never rewritten.
    body = applyComputerUse(body, { headers, settings: config.settings, blobDir: config.runtime.blobSpilloverDir });
    body = filterArrivals(body, { headers, blobDir: config.runtime.blobSpilloverDir }).body;
  }

  // For a known chain the new items come on top of what the last turn was billed for, tools and instructions included.
  const held = pins.get(storedChainKey(parsed))?.tokens || 0;
  const estimated = held + estimateInputTokens(held ? { input: body.input } : body, 1);
  const { provider, lease, skipped } = choose(config, plan, parsed, headers, agent, estimated, raw.length);
  if (!provider) return refuse(req, res, config, plan, agent, skipped);

  const sent = provider.model === parsed.model ? body : { ...body, model: provider.model };
  let payload = raw;
  if (sent !== parsed) payload = spliceJson(raw.toString("utf8"), parsed, sent, { addKeys: true }) ?? JSON.stringify(sent);
  noteUpstreamRequest(sent);

  const state = loadState();
  const meter = createSplitMeter();
  const turn = { provider, plan, agent, estimated, skipped, meter, body: sent, identity: fleetIdentity(headers, parsed), responseId: "", contextTokens: estimated };
  const output = [];
  let billed = false;
  const bill = (usage) => {
    if (billed) return;
    billed = true;
    account(config, turn, usage);
  };
  const observe = (event) => {
    meter.observe(event);
    const response = event?.response || (event?.object === "response" ? event : null);
    if (typeof response?.id === "string") turn.responseId = response.id;
    if (event?.type === "response.output_item.done" && event.item) output.push(event.item);
    // The finished response lists every item, which replaces what the stream sent one by one.
    if (Array.isArray(response?.output) && response.output.length) output.splice(0, output.length, ...response.output);
  };

  const release = isForwardedModelFree({ ...provider, model: provider.configuredModel }, provider.model, config)
    ? () => {}
    : reserveBudget(agent, plan.route.profileName);
  recordRequestStart(state, provider.quotaGroup || provider.id, provider.resetUtcHour ?? 0, estimated);
  const stream = Boolean(parsed.stream);
  const url = new URL(joinUrl(provider.baseUrl, "responses"));
  const upstream = { ...openaiHeaders(provider, resolveApiKey(provider)), accept: stream ? "text/event-stream" : "application/json", "accept-encoding": "identity" };
  for (const name of ["openai-beta", "idempotency-key", "user-agent"]) if (headers[name]) upstream[name] = headers[name];
  let status = 0;
  try {
    await relay(req, res, config, {
      url,
      headers: upstream,
      payload,
      stream,
      responseHeaders: (all) => Object.fromEntries(Object.entries(all).filter(([name]) => RELAYED_HEADERS.test(name))),
      pickUsage: (event) => [event.response?.usage, event.usage],
      observe,
      onDone: (usage, _inspected) => bill(usage.input_tokens != null || usage.output_tokens != null ? usage : null),
      takeOver: (code, replyHeaders) => {
        status = code;
        lease?.report(code);
        // One key of a pool running out says nothing about the others.
        if (code === 429 && !lease && !isPooled(provider)) applyCooldown(state, provider, config.settings, code, replyHeaders, "");
        if (code !== 401 && code !== 403) return false;
        // The upstream's text can quote part of the key, which belongs to the proxy, not to this client.
        sendJson(res, code, { error: { type: "upstream_error", message: `Provider ${provider.id} refused StingyRoute's API key (HTTP ${code}).` } });
        return true;
      },
      onUnreachable: (err) => {
        status = 502;
        if (!res.destroyed && lease && isCredentialFailure(502)) lease.report(502);
        sendJson(res, 502, { error: { type: "upstream_error", message: `Could not reach provider ${provider.id}: ${err.code || "request failed"}` } });
      },
    });
    // The client left while the upstream may still have been working on the prompt.
    if (!res.writableFinished && (status === 0 || status === 200)) bill(null);
    if (status === 200 && turn.responseId) {
      const stored = storedChainKey(parsed);
      for (const id of new Set([turn.responseId, ...(stored.startsWith("conversation:") ? [stored] : [])])) {
        pins.delete(id);
        pins.set(id, { id: provider.id, env: provider.apiKeyEnv, tokens: turn.contextTokens });
      }
      while (pins.size > PIN_MAX) pins.delete(pins.keys().next().value);
      loopCheck?.remember(turn.responseId, output);
    }
  } finally {
    release();
  }
}
