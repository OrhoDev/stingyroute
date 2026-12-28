// API-key /v1/messages requests that must stay native (auto mode, and Anthropic's own computer and browser tools):
// the client's bytes go to Anthropic with the configured Anthropic key, and the response comes back untouched. No
// routing, translation, trimming or ledger.
import { resolveApiKey } from "./config.js";
import { leaseCredential, sessionKeyFor, warmWindowMs } from "./credential-pool.js";
import { conversationKey } from "./cache-boosters.js";
import { guardedMessage, hasSafeguardResults } from "./auto-mode.js";
import { limitMessage, spentLimit } from "./agent-budgets.js";
import { effectiveRoutingMode, resolveAgent, resolveCost, skipReason, headerHasFlag, budgetOnlyHeld } from "./router.js";
import { clientHeaders, relay } from "./passthrough-common.js";
import { responseHeaders, upstreamOrigin } from "./passthrough-claude.js";
import { estimateInputTokens, loadState, recordCompletion, recordOutput, recordSafeguardResponse, reserveBudget } from "./state.js";
import { createSplitMeter } from "./output-waste.js";
import { fleetIdentity } from "./fleet.js";
import { priceFor, shadowFor } from "./pricing.js";
import { redactLogText } from "./redact.js";

// Only Anthropic itself. An Anthropic-compatible endpoint elsewhere is another provider.
function isAnthropicProvider(provider) {
  if (provider.enabled === false || provider.dialect !== "anthropic") return false;
  try {
    return new URL(provider.baseUrl).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

// Anthropic's computer and browser tools are declared by type and run batched calls tagged `toolset_name`. No other
// request format can say either, so translating such a request would break it.
const NATIVE_TOOL = /^(?:computer|browser)_(?:toolset_)?\d{8}$/;

export function usesNativeScreenTools(body) {
  if (Array.isArray(body?.tools) && body.tools.some((tool) => NATIVE_TOOL.test(String(tool?.type || "")))) return true;
  // A history that carries toolset calls needs the field kept even when the tools are not declared again.
  return Array.isArray(body?.messages) && body.messages.some((msg) => Array.isArray(msg?.content) && msg.content.some((block) => block?.toolset_name));
}

const NATIVE_MESSAGE = "Anthropic computer and browser tools need an Anthropic provider on api.anthropic.com with a key, and a claude- model. StingyRoute cannot translate them to another provider.";

// The price of the model the client asked for. An unlisted model keeps the router's conservative default.
function pricedAs(provider, model, config) {
  const price = priceFor(model, config.providers);
  const listed = price ? { [model]: { inputCostPer1M: price.input, outputCostPer1M: price.output, cachedInputCostPer1M: price.cacheRead } } : {};
  return { ...provider, model, configuredModel: provider.model, modelPrices: { ...listed, ...provider.modelPrices } };
}

function sendError(res, status, type, message, headers = {}) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const payload = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

const MONEY_STOPS = {
  budget: "Daily paid budget exceeded.",
  "max-request-cost": "max_request_cost_exceeded: uncached worst-case input cost exceeds maxRequestCostUsd.",
  free_only: "Paid providers are disabled for this request.",
};

export async function handleGuardedApi(req, res, config, { raw, parsed, reason, keepWarm }) {
  // A newer main turn cancels this thread's pending ping. A classifier request is not a turn of the thread.
  if (reason === "safeguards") keepWarm?.begin({ mode: "api", headers: req.headers, body: parsed });
  const found = (config.providers || []).find((provider) => isAnthropicProvider(provider) && resolveApiKey(provider));
  if (!found || !/^claude-/.test(String(parsed.model || ""))) {
    return sendError(res, 400, "invalid_request_error", reason === "native_tools" ? NATIVE_MESSAGE : guardedMessage(reason));
  }
  const provider = pricedAs(found, parsed.model, config);
  const headers = req.headers;
  const profileName = Object.hasOwn(config.profiles || {}, String(headers["x-stingy-profile"] || "")) ? String(headers["x-stingy-profile"]) : "auto";
  const profile = config.profiles[profileName];
  const agent = resolveAgent(headers);
  const state = loadState();
  const routingMode = effectiveRoutingMode(config, profile, headers);
  const estimatedTokens = estimateInputTokens(parsed, 1);
  // Only the money rules apply here. A cooldown or rate limit is Anthropic's to report.
  const stop = skipReason(provider, {
    moneyOnly: true, config, profile, profileName, agent, state, now: Date.now(), headers, estimatedTokens, routingMode,
    freeOnly: routingMode === "free-only" || Boolean(config.runtime?.freeOnly) || headerHasFlag(headers, "x-stingy-free-only"),
  });
  if (stop === "budget" && budgetOnlyHeld(state, config, profile, profileName, agent, routingMode)) {
    return sendError(res, 429, "rate_limit_error", "The paid budget is held by a request still in flight. Try again shortly.", { "retry-after": "5" });
  }
  const spent = stop === "budget" ? spentLimit({ state, config, profile, profileName, agent, routingMode }) : null;
  if (MONEY_STOPS[stop]) return sendError(res, 429, "rate_limit_error", spent ? limitMessage(spent) : MONEY_STOPS[stop], { "x-should-retry": "false" });

  const session = sessionKeyFor(parsed, headers, conversationKey(parsed, headers));
  const lease = leaseCredential(found, session, { warmMs: warmWindowMs(found, parsed, config.settings) });
  const upstream = clientHeaders(req);
  delete upstream.authorization;
  upstream["x-api-key"] = resolveApiKey(lease ? lease.provider : found);
  upstream["anthropic-version"] ||= "2023-06-01";
  const release = reserveBudget(agent, profileName);
  const meter = createSplitMeter();
  try {
    await relay(req, res, config, {
      url: new URL(`${upstreamOrigin(config)}/v1/messages${new URL(req.url || "/", "http://127.0.0.1").search}`),
      headers: upstream,
      payload: raw,
      stream: Boolean(parsed.stream),
      responseHeaders,
      onStatus: (status) => lease?.report(status),
      pickUsage: (event) => [event.message?.usage, event.usage],
      inspect: hasSafeguardResults,
      observe: meter.observe,
      onDone: (reported, reviewed) => {
        if (reviewed) recordSafeguardResponse(state);
        const usage = {
          prompt: reported.input_tokens || 0,
          cached: reported.cache_read_input_tokens || 0,
          cacheWrite: reported.cache_creation_input_tokens || 0,
          cacheWrite1h: reported.cache_creation?.ephemeral_1h_input_tokens || 0,
          completion: reported.output_tokens || 0,
          promptIncludesCached: false,
        };
        const { costUsd, costSource } = resolveCost(provider, usage, config);
        const promptTokens = usage.prompt + usage.cached + usage.cacheWrite;
        const shadow = shadowFor({ runtime: config.runtime, providers: config.providers, model: parsed.model, rawTokens: promptTokens, promptTokens, cacheReadTokens: usage.cached, cacheWriteTokens: usage.cacheWrite, outputTokens: usage.completion });
        recordOutput(state, fleetIdentity(headers, parsed), { model: redactLogText(parsed.model), inputTokens: usage.prompt, cacheReadTokens: usage.cached, cacheWriteTokens: usage.cacheWrite, cacheWrite1hTokens: usage.cacheWrite1h, outputTokens: usage.completion, meter }, config);
        recordCompletion(state, {
          isFree: false, cachedTokens: usage.cached, cacheWriteTokens: usage.cacheWrite, rawTokens: promptTokens, forwardedTokens: promptTokens,
          promptTokens, completionTokens: usage.completion, costUsd, costSource, shadowUsd: shadow.usd, shadowBasis: shadow.basis,
          agent, profile: profileName, provider: provider.id, model: redactLogText(parsed.model), route: [provider.id], routingMode, routeType: reason === "native_tools" ? "native-tools" : "guarded",
        });
      },
      onUnreachable: (err) => sendError(res, 502, "api_error", `Could not reach Anthropic: ${redactLogText(err.code || err.message)}`),
    });
  } finally {
    release();
  }
}
