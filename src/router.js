import { budgetLimits, limitMessage, overBudget, paidBudget, spentLimit } from "./agent-budgets.js";
import { fleetIdentity, recordFleetTurn } from "./fleet.js";
import { createSplitMeter } from "./output-waste.js";
import { laneKey, noteCacheRead, noteServed, planRoute } from "./affinity.js";
import { fallbackPrice, longContextDefaults, normalizeModel, priceFor, rateCard, routedSavings, shadowFor } from "./pricing.js";
import { resolveApiKey, apiKeysFor, providerById, isLocalBaseUrl, builtInFreeProfile, readOpenRouterModelCache } from "./config.js";
import { redactLogText } from "./redact.js";
import { applyLaneCaps } from "./lane-caps.js";
import { missingFilteredTool } from "./prefix-diet.js";
import {
  loadState,
  quotaBucket,
  calibrationFactor,
  updateCalibration,
  estimateInputTokens,
  recordRequestStart,
  setCooldown,
  budgetHolds,
  budgetReleased,
  reserveBudget,
  recordCompletion,
  recordOutput,
  recordFailedAttempt,
  recordBudgetCap,
  recordCacheBooster,
  recordCacheKeyRpm,
  recordKeepWarmSpend,
} from "./state.js";
import { guardedMessage, guardedReason } from "./auto-mode.js";
import { isCredentialFailure, isPooled, leaseCredential, sessionKeyFor, warmWindowMs } from "./credential-pool.js";
import { dedupToolLines, lineDedupAllowed } from "./line-dedup.js";
import { splitSystemCache } from "./system-split.js";
import { boostForProvider, boosterSettings, sessionPinFor, conversationKey, hasConversationAnchor, stabilizeToolOrder, trackCacheKeyRequest, isOneShotScreenshot, wantsAutoCache } from "./cache-boosters.js";
import { optimizeRequest, optimizeRequestAsync, detectCapabilities } from "./optimizer.js";
import { DESCRIBE_PROMPT, rawVisionRequested } from "./image-cache.js";
import { maybeReconcileOpenRouterCost } from "./reconcile.js";
import { callOpenAI, prepareOpenAIBody, parseUsage, captureThoughtSignaturesFromResponse, isThoughtSignatureError, normalizeOpenAIJson, normalizeOpenAISse } from "./adapters/openai.js";
import { callGemini, geminiToOpenAI, geminiChunkToOpenAI, convertGeminiSseOnce as convertGeminiSseOnceNative } from "./adapters/gemini.js";
import { flattenToolSearch } from "./adapters/anthropic-front.js";
import { callAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "./adapters/anthropic-up.js";
import {
  readStream,
  parseRetryAfter,
  looksLikeDailyQuota,
  isCapabilityRejection,
  splitSseBlocks,
  isOpenRouterUrl,
} from "./adapters/http.js";
import { claudeProvider, nativePayload } from "./native-claude.js";

export function stripContextHint(model) {
  return String(model || "").replace(/\[1m\]$/i, "");
}

export function unknownModelError(name, anthropic = false) {
  const message = `Unknown model or profile '${name}'. Configure a profile, use providerId/model, or check GET /v1/models.`;
  if (anthropic) {
    return { status: 404, json: { type: "error", error: { type: "not_found_error", message } } };
  }
  return {
    status: 404,
    json: { error: { message, type: "invalid_request_error", code: "model_not_found" } },
  };
}

function providerMap(config) {
  const map = Object.create(null);
  for (const provider of config.providers || []) {
    if (provider?.id) map[provider.id] = provider;
  }
  return map;
}

function enabledProviders(config) {
  return (config.providers || []).filter((provider) => provider && provider.enabled !== false);
}

function orderMatchedProviders(providers, routingMode) {
  if (routingMode === "free-first") {
    return [...providers.filter((provider) => provider.isFree === true), ...providers.filter((provider) => provider.isFree !== true)];
  }
  return providers;
}

function matchPassthrough(config, model, profile, headers) {
  if (config.settings?.passthroughRouting === false) return null;
  const routingMode = effectiveRoutingMode(config, profile, headers);
  const byId = providerMap(config);
  const slash = model.indexOf("/");
  if (slash > 0) {
    const providerId = model.slice(0, slash);
    const remainder = model.slice(slash + 1);
    if (remainder && Object.hasOwn(byId, providerId) && byId[providerId].enabled !== false) {
      if (isRejectedFreeWildcard(byId[providerId], remainder)) return null;
      return { providers: [byId[providerId]], forwardModel: remainder, match: "provider" };
    }
  }
  const exact = enabledProviders(config).filter((provider) => provider.model === model);
  if (exact.length) return { providers: orderMatchedProviders(exact, routingMode), forwardModel: model, match: "model" };

  let best = 0;
  const prefixed = [];
  for (const provider of enabledProviders(config)) {
    for (const prefix of provider.modelPrefixes || []) {
      if (typeof prefix === "string" && prefix && model.startsWith(prefix) && prefix.length >= best) {
        if (prefix.length > best) {
          best = prefix.length;
          prefixed.length = 0;
        }
        if (!prefixed.includes(provider)) prefixed.push(provider);
      }
    }
  }
  if (prefixed.length) {
    const upgraded = upgradeNonFreePrefixMatch(config, model, prefixed, routingMode);
    if (upgraded) return upgraded;
    if (prefixed.some((provider) => isForwardedModelFree(provider, model, config))) {
      return { providers: orderMatchedProviders(prefixed, routingMode), forwardModel: model, match: "prefix" };
    }
    // A free prefix hit that is not free for this model must not be forwarded.
    // free-only still matches so skipReason can 429; otherwise unknown models 404.
    if (routingMode === "free-only") {
      const freePrefixed = prefixed.filter((provider) => provider.isFree === true);
      if (freePrefixed.length) {
        return { providers: orderMatchedProviders(freePrefixed, routingMode), forwardModel: model, match: "prefix" };
      }
    }
    return null;
  }

  const freeSuffix = matchFreeSuffixSlash(config, model, routingMode);
  if (freeSuffix) return freeSuffix;
  const mapped = matchVendorPassthrough(config, model, routingMode);
  if (mapped) return mapped;
  const cached = matchOpenRouterCache(config, model, routingMode);
  if (cached) return cached;
  return null;
}

function isRejectedFreeWildcard(provider, forwardedModel) {
  if (provider?.isFree !== true) return false;
  const model = String(forwardedModel || "");
  return model === "*" || model === "*/*";
}

function matchFreeSuffixSlash(config, model, routingMode) {
  if (!String(model || "").includes("/") || !String(model).endsWith(":free")) return null;
  if (/:online(?=:|$)/i.test(model)) return null;
  const matched = enabledProviders(config).filter((provider) => provider.isFree === true && honorsFreeSuffix(provider));
  if (!matched.length) return null;
  return { providers: orderMatchedProviders(matched, routingMode), forwardModel: model, match: "free-suffix" };
}

function paidCatalogProviders(config) {
  return enabledProviders(config).filter((provider) => provider.isFree !== true && (prefixMapOf(provider) || isOpenRouterUrl(provider.baseUrl)));
}

function matchPaidProvidersForModel(config, model, routingMode) {
  const paid = enabledProviders(config).filter((provider) => provider.isFree !== true);
  const exact = paid.filter((provider) => provider.model === model);
  if (exact.length) return { providers: orderMatchedProviders(exact, routingMode), forwardModel: model, match: "model" };

  let best = 0;
  const prefixed = [];
  for (const provider of paid) {
    for (const prefix of provider.modelPrefixes || []) {
      if (typeof prefix === "string" && prefix && model.startsWith(prefix) && prefix.length >= best) {
        if (prefix.length > best) {
          best = prefix.length;
          prefixed.length = 0;
        }
        if (!prefixed.includes(provider)) prefixed.push(provider);
      }
    }
  }
  if (prefixed.length) return { providers: orderMatchedProviders(prefixed, routingMode), forwardModel: model, match: "prefix" };

  const mapped = matchVendorPassthrough(config, model, routingMode);
  if (mapped) return mapped;
  return matchOpenRouterCache(config, model, routingMode);
}

function upgradeNonFreePrefixMatch(config, model, prefixed, routingMode) {
  if (prefixed.some((provider) => isForwardedModelFree(provider, model, config))) return null;
  const paidPrefixed = prefixed.filter((provider) => provider.isFree !== true);
  if (paidPrefixed.length) {
    return { providers: orderMatchedProviders(paidPrefixed, routingMode), forwardModel: model, match: "prefix" };
  }
  return matchPaidProvidersForModel(config, model, routingMode);
}

function matchOpenRouterCache(config, model, routingMode) {
  const providers = paidCatalogProviders(config);
  if (!providers.length) return null;
  const cache = readOpenRouterModelCache(config);
  if (!cache.length) return null;
  if (cache.includes(model)) {
    return { providers: orderMatchedProviders(providers, routingMode), forwardModel: model, match: "cache" };
  }
  if (model.includes("/")) return null;
  const hits = cache.filter((id) => id.endsWith(`/${model}`));
  if (hits.length !== 1) return null;
  return { providers: orderMatchedProviders(providers, routingMode), forwardModel: hits[0], match: "cache" };
}

function prefixMapOf(provider) {
  if (!provider || provider.isFree === true || provider.enabled === false) return null;
  const map = provider.passthroughPrefixMap;
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  return map;
}

function rewriteVendorModel(model, map) {
  if (!model || model.includes("/")) return "";
  let best = "";
  let rewritten = "";
  for (const [prefix, vendor] of Object.entries(map)) {
    if (typeof prefix !== "string" || typeof vendor !== "string" || !prefix || !vendor) continue;
    if (prefix === "*" || prefix === "*/*" || vendor.includes("*")) continue;
    if (model.startsWith(prefix) && prefix.length >= best.length) {
      best = prefix;
      rewritten = `${vendor}${model}`;
    }
  }
  return rewritten;
}

function matchVendorPassthrough(config, model, routingMode) {
  const slashSlug = model.includes("/");
  const matched = [];
  let forwardModel = "";
  for (const provider of enabledProviders(config)) {
    const map = prefixMapOf(provider);
    if (!map) continue;
    if (slashSlug) {
      matched.push(provider);
      forwardModel = model;
      continue;
    }
    const rewritten = rewriteVendorModel(model, map);
    if (!rewritten) continue;
    matched.push(provider);
    forwardModel = rewritten;
  }
  if (!matched.length || !forwardModel) return null;
  return { providers: orderMatchedProviders(matched, routingMode), forwardModel, match: slashSlug ? "slash" : "vendor" };
}

function passthroughProfile(config, profile, scopedName) {
  if (scopedName) return profile;
  const compression = config.settings?.passthroughCompression;
  const outputStyle = config.settings?.passthroughOutputStyle;
  return {
    ...profile,
    compression: compression === "off" || compression === "aggressive" || compression === "light" ? compression : "light",
    outputStyle: outputStyle === "terse" ? "terse" : "off",
  };
}

export function headerHasFlag(headers, name) {
  const raw = headers?.[name];
  if (raw == null || raw === "") return false;
  return String(raw)
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === "1" || part === "true");
}

function syncedFreeIdCatalog(config) {
  const ids = readOpenRouterModelCache(config);
  if (!ids.length) return [];
  return ids.filter((id) => id === "openrouter/free" || String(id).endsWith(":free"));
}

export function isForwardedModelFree(provider, forwardedModel, config) {
  if (provider?.isFree !== true) return false;
  if (provider.local === true) return true;
  if (provider.local !== false && isLocalBaseUrl(provider?.baseUrl)) return true;
  const configured = provider?.model == null ? "" : String(provider.model);
  const model = forwardedModel == null || forwardedModel === "" ? configured : String(forwardedModel);
  if (model === configured) return true;
  if (Array.isArray(provider.freeModels) && provider.freeModels.includes(model)) return true;
  // The :online variant adds a billed web search, even on a :free model.
  if (/:online(?=:|$)/i.test(model)) return false;
  if (model === "*" || model === "*/*") return false;
  // A synced catalog can confirm default :free slash slugs without opening arbitrary suffixes.
  if (model.endsWith(":free") && honorsFreeSuffix(provider) && syncedFreeIdCatalog(config).includes(model)) return true;
  // Invented :free suffixes are paid unless the provider opts into arbitrary suffixes.
  if (model.endsWith(":free") && honorsFreeSuffix(provider) && provider.allowArbitraryFreeSuffix === true) return true;
  return false;
}

function honorsFreeSuffix(provider) {
  if (provider?.freeSuffix === true) return true;
  if (provider?.freeSuffix === false) return false;
  if (String(provider?.model || "").endsWith(":free")) return true;
  return isOpenRouterUrl(provider?.baseUrl);
}

function requestUsesFreeModel(provider, config) {
  const forwarded = provider?.model;
  const configured = provider?.configuredModel || provider?.model;
  return isForwardedModelFree({ ...provider, model: configured }, forwarded, config);
}

export function resolveRoute(config, body, headers = {}) {
  const rawModel = body?.model == null ? "" : String(body.model);
  const model = stripContextHint(rawModel);
  const headerProfile = headers["x-stingy-profile"];
  const scopedName = headerProfile && Object.hasOwn(config.profiles || {}, headerProfile) ? headerProfile : "";
  const autoMeansScoped = Boolean(scopedName) && (!model || model === "auto");

  if (model && Object.hasOwn(config.profiles || {}, model) && !autoMeansScoped) {
    return { routeType: "profile", profileName: model, profile: config.profiles[model], forwardModel: "", rawModel };
  }
  if (model === "free" && !autoMeansScoped && config.profiles?.auto && !Object.hasOwn(config.profiles || {}, "free")) {
    const profile = builtInFreeProfile(config.profiles.auto);
    if (profile.waterfall.length) {
      return { routeType: "profile", profileName: "free", profile, forwardModel: "", rawModel };
    }
  }

  const profileName = scopedName || "auto";
  const profile = config.profiles?.[profileName] || config.profiles?.auto;
  if (!model || autoMeansScoped) {
    return { routeType: "profile", profileName, profile, forwardModel: "", rawModel };
  }

  const matched = matchPassthrough(config, model, profile, headers);
  if (matched) {
    if (matched.providers.some((provider) => isRejectedFreeWildcard(provider, matched.forwardModel))) {
      return { error: unknownModelError(rawModel || model), rawModel };
    }
    const freeSlug = matched.forwardModel.endsWith(":free");
    const providers = freeSlug ? matched.providers.filter((provider) => provider.isFree === true) : matched.providers;
    return {
      routeType: "passthrough",
      profileName,
      profile: passthroughProfile(config, profile, scopedName),
      forwardModel: matched.forwardModel,
      configuredModel: providers[0]?.model || matched.providers[0]?.model || "",
      providers: providers.length ? providers : matched.providers,
      blockedFreeSlug: freeSlug && providers.length === 0,
      rawModel,
    };
  }

  if ((config.settings?.unknownModelBehavior || "error") === "auto") {
    return { routeType: "profile", profileName, profile, forwardModel: "", rawModel, unknownFallback: model };
  }
  return { error: unknownModelError(rawModel || model), rawModel };
}

export function resolveProfile(config, body, headers = {}) {
  const resolved = resolveRoute(config, body, headers);
  if (resolved.error) return { name: "auto", profile: config.profiles.auto };
  return { name: resolved.profileName, profile: resolved.profile };
}

export function resolveAgent(headers = {}) {
  const named = headers["x-stingy-agent"];
  const value = named && String(named).trim();
  if (value && /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(value) && !(value in Object.prototype)) return value;
  return "default";
}

export function cliffMultipliers(provider, inputTokens) {
  const threshold = provider?.longContextThreshold;
  const nearCliff = Boolean(threshold && Number(inputTokens || 0) > Number(threshold));
  return {
    nearCliff,
    input: nearCliff ? Number(provider.longContextInputMultiplier ?? 2) : 1,
    output: nearCliff ? Number(provider.longContextOutputMultiplier ?? 2) : 1,
  };
}

function finiteNonNeg(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function truthyByok(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

export function billedUsageParts(usage = {}) {
  const cached = finiteNonNeg(usage.cached);
  const cacheWrite = finiteNonNeg(usage.cacheWrite);
  const prompt = finiteNonNeg(usage.prompt);
  const uncached = usage.promptIncludesCached === false ? prompt : Math.max(0, prompt - cached);
  const promptTokens = usage.promptIncludesCached === false ? uncached + cached + cacheWrite : prompt;
  return { uncached, cached, cacheWrite, completion: finiteNonNeg(usage.completion), promptTokens };
}

export function cacheRoi(provider, usage) {
  const inputRate = provider.inputCostPer1M || 0;
  const cachedReadRate = provider.cachedInputCostPer1M ?? inputRate * (provider.cacheReadMultiplier ?? 0.1);
  const writeRate = inputRate * (provider.cacheWriteMultiplier ?? 1.25);
  const cachedTokens = usage.cached || 0;
  const cacheWriteTokens = usage.cacheWrite || 0;
  const cacheReadSavingsUsd = (cachedTokens * (inputRate - cachedReadRate)) / 1_000_000;
  const hourTokens = Math.min(cacheWriteTokens, usage.cacheWrite1h || 0);
  const hourRate = inputRate * (provider.cacheWrite1hMultiplier ?? 2);
  const cacheWritePremiumUsd = ((cacheWriteTokens - hourTokens) * (writeRate - inputRate) + hourTokens * (hourRate - inputRate)) / 1_000_000;
  return {
    cacheReadSavingsUsd,
    cacheWritePremiumUsd,
    netCacheRoiUsd: cacheReadSavingsUsd - cacheWritePremiumUsd,
  };
}

const UNKNOWN_PAID_INPUT_PER_1M = 15;
const UNKNOWN_PAID_OUTPUT_PER_1M = 75;

function modelPriceEntry(provider) {
  const prices = provider?.modelPrices;
  const model = provider?.model;
  if (!prices || typeof prices !== "object" || Array.isArray(prices) || typeof model !== "string") return null;
  if (!Object.hasOwn(prices, model)) return null;
  const priced = prices[model];
  if (!priced || typeof priced !== "object" || Array.isArray(priced)) return null;
  const input = Number(priced.inputCostPer1M);
  const output = Number(priced.outputCostPer1M);
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null;
  return priced;
}

function unknownPaidPassthrough(provider, config) {
  if (!provider?.configuredModel || provider.model === provider.configuredModel) return false;
  if (requestUsesFreeModel(provider, config)) return false;
  return !modelPriceEntry(provider) && !listPrice(provider.model);
}

// List price of a model the provider entry has no price for. A ":free" name is not trusted here: the provider bills.
function listPrice(model) {
  const price = priceFor(String(model || "").replace(/:free$/i, ""));
  return price?.input > 0 ? price : null;
}

// A model with a long-prompt tier keeps it unless the provider entry sets its own threshold.
function pricingProvider(provider, config) {
  const priced = configuredPricing(provider, config);
  return priced?.longContextThreshold == null ? { ...priced, ...longContextDefaults(priced?.model) } : priced;
}

function configuredPricing(provider, config) {
  const priced = modelPriceEntry(provider);
  if (priced) return { ...provider, ...priced };
  if (provider?.configuredModel && provider.model !== provider.configuredModel && !requestUsesFreeModel(provider, config)) {
    const listed = listPrice(provider.model);
    if (listed) return { ...provider, inputCostPer1M: listed.input, cachedInputCostPer1M: listed.cacheRead, outputCostPer1M: listed.output };
  }
  if (unknownPaidPassthrough(provider, config)) {
    return {
      ...provider,
      inputCostPer1M: UNKNOWN_PAID_INPUT_PER_1M,
      cachedInputCostPer1M: UNKNOWN_PAID_INPUT_PER_1M,
      outputCostPer1M: UNKNOWN_PAID_OUTPUT_PER_1M,
    };
  }
  return provider;
}

export function worstCaseInputCost(provider, inputTokens, config) {
  const priced = pricingProvider(provider, config);
  const cliff = cliffMultipliers(priced, inputTokens);
  return ((inputTokens || 0) * (priced.inputCostPer1M || 0) * cliff.input) / 1_000_000;
}

// Used when a request sets no output limit: the most a current model writes in one reply.
const MAX_OUTPUT_TOKENS = 128_000;

// The most a request can cost: every input token at the 1h cache write rate and the longest reply it allows.
function worstCaseCost(provider, inputTokens, body, config) {
  if (!body) return Infinity;
  const limit = Number(body.max_tokens ?? body.max_completion_tokens ?? provider.maxOutputTokens ?? MAX_OUTPUT_TOKENS);
  const completion = (limit > 0 ? limit : MAX_OUTPUT_TOKENS) * Math.max(1, Number(body.n) || 1);
  return estimateTokenCost(provider, { prompt: 0, cacheWrite: inputTokens, cacheWrite1h: inputTokens, completion, promptIncludesCached: false }, config);
}

export function estimateTokenCost(provider, usage, config) {
  const priced = pricingProvider(provider, config);
  const parts = billedUsageParts(usage);
  const cliff = cliffMultipliers(priced, (usage.promptIncludesCached === false ? parts.uncached + parts.cached + parts.cacheWrite : usage.prompt) || 0);
  const inputRate = (priced.inputCostPer1M || 0) * cliff.input;
  const cachedRate = (priced.cachedInputCostPer1M ?? priced.inputCostPer1M ?? 0) * cliff.input;
  const writeRate = inputRate * (priced.cacheWriteMultiplier ?? 1.25);
  // A 1h write costs 2x input.
  const hour = Math.min(parts.cacheWrite, finiteNonNeg(usage.cacheWrite1h));
  const hourRate = inputRate * (priced.cacheWrite1hMultiplier ?? 2);
  const outputRate = (priced.outputCostPer1M || 0) * cliff.output;
  return (parts.uncached * inputRate + parts.cached * cachedRate + (parts.cacheWrite - hour) * writeRate + hour * hourRate + parts.completion * outputRate) / 1_000_000;
}

function safeCostUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

export function resolveCost(provider, usage = {}, config) {
  const reported = usage?.cost;
  const byok = truthyByok(usage?.is_byok) || truthyByok(usage?.isByok);
  if (!byok && typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    return { costUsd: reported, costSource: "reported" };
  }
  if (unknownPaidPassthrough(provider, config)) {
    return { costUsd: safeCostUsd(estimateTokenCost(provider, usage, config)), costSource: "estimated_unknown_model" };
  }
  return { costUsd: safeCostUsd(estimateTokenCost(provider, usage, config)), costSource: "estimated" };
}

export function computeCost(provider, usage, config) {
  return resolveCost(provider, usage, config).costUsd;
}

// Dollar value of what this request saved, for the dashboard. The client's requested model is the baseline.
function requestSavings(config, { provider, requestedModel, offloaded, rawTokens, forwardedTokens, completionTokens, costUsd, billed }) {
  const fallback = fallbackPrice(config.runtime);
  const own = pricingProvider(provider, config);
  const cliff = cliffMultipliers(own, billed?.promptTokens);
  const ownInput = Number(own.inputCostPer1M || 0) * cliff.input;
  const ownRead = Number(own.cachedInputCostPer1M ?? own.inputCostPer1M ?? 0) * cliff.input;
  return routedSavings({
    rawTokens,
    forwardedTokens,
    completionTokens,
    costUsd,
    isFree: requestUsesFreeModel(provider, config),
    offloaded,
    switched: normalizeModel(requestedModel) !== normalizeModel(provider.model),
    baseline: rateCard(requestedModel, config.providers, billed?.promptTokens),
    parts: billed && { promptTokens: billed.promptTokens, cacheReadTokens: billed.cached, cacheWriteTokens: billed.cacheWrite },
    served: { input: ownInput, output: Number(own.outputCostPer1M || 0) * cliff.output, cacheRead: ownRead, write: ownInput * (own.cacheWriteMultiplier ?? 1.25) },
    fallback,
  });
}

export function computeShadow(runtime, rawTokens, outputTokens) {
  return ((rawTokens || 0) * (runtime.shadowBillInputPer1M || 0) + (outputTokens || 0) * (runtime.shadowBillOutputPer1M || 0)) / 1_000_000;
}

// What this request would have cost without StingyRoute, at the price of the model the client asked for.
// Savings are counted on billed tokens, so the bill without StingyRoute is never priced on fewer than those plus what was stripped.
function requestShadow(config, model, rawEstimate, billed, optimized) {
  const stripped = Math.max(0, (optimized.rawTokens || 0) - (optimized.forwardedTokens || 0));
  const rawTokens = Math.max(rawEstimate || 0, (billed.promptTokens || 0) + stripped);
  return shadowFor({
    runtime: config.runtime, providers: config.providers, model, rawTokens, promptTokens: billed.promptTokens,
    cacheReadTokens: billed.cached, cacheWriteTokens: billed.cacheWrite, outputTokens: billed.completion,
  });
}

// List price per 1M tokens as the break-even check and the tier ladder see it. A free route costs nothing.
function routePrice(provider, config) {
  if (requestUsesFreeModel(provider, config)) return { input: 0, cacheRead: 0 };
  const priced = pricingProvider(provider, config);
  const input = Number(priced.inputCostPer1M || 0);
  return { input, cacheRead: Number(priced.cachedInputCostPer1M ?? input * (priced.cacheReadMultiplier ?? 0.1)) };
}

export function quotaKey(provider) {
  return provider.quotaGroup || provider.id;
}

function sidecarVisionPending(profile, headers = {}) {
  return (profile?.visionOffload || "off") === "sidecar" && !rawVisionRequested(headers);
}

export function effectiveRoutingMode(config, profile, headers = {}, options = {}) {
  const headerFreeOnly = headerHasFlag(headers, "x-stingy-free-only") || Boolean(config?.runtime?.freeOnly);
  const globalMode = config?.settings?.globalFreeTierMode || "profile";
  const profileMode = profile?.routingMode || "free-first";
  const sidecar = options.isSidecar === true;
  if (headerFreeOnly || globalMode === "free-only") return "free-only";
  const parentMode = sidecar ? options.parentRoutingMode || "" : "";
  // A paid-only request must not send its images to free vision, whatever the vision profile says.
  if (parentMode === "paid-only" && config?.settings?.allowFreeVisionSidecarOnPaidOnly !== true) return "paid-only";
  // Global paid-only overrides a free-only profile. Header free-only stays highest priority.
  if (globalMode === "paid-only" && !sidecar) return "paid-only";
  if (profileMode === "free-only") return "free-only";
  if (sidecar) {
    if (config?.settings?.allowFreeVisionSidecar === false) return "paid-only";
    if (parentMode === "paid-only") return "free-first";
    if (globalMode === "paid-only" || profileMode === "paid-only") return "paid-only";
    return "free-first";
  }
  if (globalMode === "paid-only" || profileMode === "paid-only") return "paid-only";
  return "free-first";
}

function orderedWaterfall(config, profile, routingMode) {
  const ids = Array.isArray(profile?.waterfall) ? profile.waterfall : [];
  if (routingMode !== "free-first") return ids;
  const free = [];
  const paid = [];
  for (const id of ids) {
    const provider = providerById(config, id);
    if (provider?.isFree === true) free.push(id);
    else paid.push(id);
  }
  return free.concat(paid);
}

function bodyStillHasImages(body) {
  return detectCapabilities(body).hasImages;
}

// Whether a "budget" skip comes only from a paid request still in flight, with money left once it is billed.
export function budgetOnlyHeld(state, config, profile, profileName, agent, routingMode) {
  return !spentLimit({ state, config, profile, profileName, agent, routingMode });
}

// `moneyOnly` leaves out capability, cooldown and rate limits, so none of them can answer before the spend caps do.
export function skipReason(provider, ctx) {
  if (!provider || provider.enabled === false) return "disabled";
  if (!resolveApiKey(provider)) return "missing-key";
  if ((ctx.routingMode === "free-only" || ctx.freeOnly) && !requestUsesFreeModel(provider, ctx.config)) return "free_only";
  if (ctx.routingMode === "paid-only" && provider.isFree === true) return "paid_only_mode";
  return (ctx.moneyOnly ? null : capacityReason(provider, ctx)) || moneyReason(provider, ctx);
}

function capacityReason(provider, ctx) {
  if (ctx.profile.requireVision && !provider.supportsVision) return "vision";
  if (ctx.hasImages && !provider.supportsVision && !sidecarVisionPending(ctx.profile, ctx.headers)) return "vision";
  if (ctx.hasTools && !provider.supportsTools) return "tools";
  if (ctx.profile.excludeTrainingFree && provider.isFree && provider.mayLogOrTrain) return "training";
  const deferBodyForSidecar = sidecarVisionPending(ctx.profile, ctx.headers);
  if (!deferBodyForSidecar && provider.maxBodyBytes && ctx.bodyBytes > provider.maxBodyBytes) return "max-body";
  const state = ctx.state;
  const key = quotaKey(provider);
  const bucket = quotaBucket(state, key, provider.resetUtcHour ?? 0, ctx.now);
  if (bucket.cooldownUntil && bucket.cooldownUntil > ctx.now) return "cooldown";
  if (provider.rpmLimit && bucket.rpm.length >= provider.rpmLimit) return "rpm";
  const tpmUsed = bucket.tpm.reduce((sum, e) => sum + e.n, 0);
  if (provider.tpmLimit && tpmUsed + ctx.estimatedTokens > provider.tpmLimit) return "tpm";
  if (provider.rpdLimit && bucket.rpd >= provider.rpdLimit) return "rpd";
  if (provider.tpdLimit && bucket.tpd + ctx.estimatedTokens > provider.tpdLimit) return "tpd";
  return null;
}

function moneyReason(provider, ctx) {
  if (!requestUsesFreeModel(provider, ctx.config)) {
    if (overBudget({ ...ctx, now: new Date(ctx.now), worstUsd: worstCaseCost(provider, ctx.estimatedTokens, ctx.outputBody, ctx.config) })) return "budget";
    const cap = ctx.profile.maxRequestCostUsd ?? ctx.config.settings?.maxRequestCostUsd;
    if (cap != null && cap !== "" && worstCaseInputCost(provider, ctx.estimatedTokens, ctx.config) > Number(cap)) return "max-request-cost";
  }
  return null;
}

export function optimizedSizeFor(config, body, provider, profile) {
  const optimized = optimizeRequest(body, provider, config.settings || {}, profile, { ...(config.runtime || {}), observePrefix: false, writeBlobs: false });
  let estimatedTokens = estimateInputTokens(optimized.body, 1);
  if ((profile?.visionOffload || "off") === "sidecar" && provider?.isFree === false) {
    const images = JSON.stringify(optimized.body).match(/data:image\//gi) || [];
    estimatedTokens = Math.max(1, estimatedTokens - images.length * 700);
  }
  return {
    optimized,
    estimatedTokens,
    bodyBytes: Buffer.byteLength(JSON.stringify(optimized.body)),
  };
}

export function selectCandidates(config, body, profile, profileName, agent, state, now = Date.now(), headers = {}, options = {}) {
  const caps = detectCapabilities(body);
  const selected = [];
  const skipped = [];
  const routingMode = effectiveRoutingMode(config, profile, headers, options);
  for (const id of orderedWaterfall(config, profile, routingMode)) {
    const provider = providerById(config, id);
    if (!provider || provider.enabled === false || !resolveApiKey(provider)) {
      skipped.push({ id, reason: !provider || provider.enabled === false ? "disabled" : "missing-key" });
      continue;
    }
    const sized = optimizedSizeFor(config, body, provider, profile);
    const ctx = {
      config,
      profile,
      profileName,
      agent,
      state,
      now,
      headers,
      estimatedTokens: sized.estimatedTokens,
      bodyBytes: sized.bodyBytes,
      freeOnly: routingMode === "free-only" || Boolean(config.runtime?.freeOnly),
      routingMode,
      outputBody: body,
      ...caps,
    };
    const reason = skipReason(provider, ctx);
    if (reason) skipped.push({ id, reason });
    else selected.push(provider);
  }
  return { selected, skipped, caps, estimatedTokens: estimateInputTokens(body, 1), routingMode };
}

export function shouldFailover(status, text) {
  if (status >= 200 && status < 300) return false;
  if (status === 400) {
    return isThoughtSignatureError(status, text) || isCapabilityRejection(status, text) || /stream_options/i.test(String(text || ""));
  }
  return true;
}

export function applyCooldown(state, provider, settings, status, headers, text) {
  const retry = parseRetryAfter(headers?.["retry-after"]);
  let seconds = retry ?? settings.defaultCooldownSeconds ?? 60;
  if (status === 429 && looksLikeDailyQuota(text)) seconds = settings.dailyQuotaCooldownSeconds ?? 3600;
  setCooldown(state, quotaKey(provider), Date.now() + seconds * 1000, provider.resetUtcHour ?? 0);
}

async function invokeProvider(provider, request, profile, config, stream, signal, warm, beta, laneCaps, split, native) {
  const apiKey = resolveApiKey(provider) || "ollama";
  const timeoutMs = config.settings.requestTimeoutMs || 60000;
  const capped = applyLaneCaps(request, provider, profile, laneCaps);
  // Only Anthropic can defer tools, so every other provider gets them loaded.
  const body = provider.dialect === "anthropic" ? capped.body : flattenToolSearch(capped.body);
  if (provider.dialect === "gemini") return callGemini(provider, body, { apiKey, timeoutMs, stream, signal });
  if (provider.dialect === "anthropic") {
    // Pings and longer cache times are made for Anthropic's own API.
    if (provider.viaOpenRouter) warm = null;
    const own = provider.native && native ? nativePayload(native.body, provider, { maxTokens: laneCaps ? capped.body.max_tokens : null, autoCache: native.autoCache }) : null;
    const laysOut = split && !provider.viaOpenRouter && provider.explicitCacheControl !== false && !(provider.stripFields || []).includes("cache_control");
    const prepare = warm || capped.finish || laysOut
      ? (payload) => {
        const laid = laysOut ? split(payload) : payload;
        const sent = capped.finish ? capped.finish(laid) : laid;
        return warm ? warm.promote(sent) : sent;
      }
      : undefined;
    const reply = await callAnthropic(provider, body, { apiKey, timeoutMs, stream, signal, beta, prepare, native: own, version: native?.version });
    if (reply.status < 200 || reply.status >= 300) warm?.failed(reply.status);
    return reply;
  }
  const prepared = prepareOpenAIBody(body, provider, profile);
  let result = await callOpenAI(provider, prepared, { apiKey, timeoutMs, stream, signal });
  if (stream && result.status === 400 && prepared.stream_options) {
    const retryBody = { ...prepared };
    delete retryBody.stream_options;
    result = await callOpenAI(provider, retryBody, { apiKey, timeoutMs, stream, signal });
  } else if (!stream && result.status === 400 && prepared.stream_options) {
    // non-stream path never sends stream_options
  }
  return result;
}

function normalizeSuccess(provider, result, model) {
  if (provider.dialect === "gemini") return geminiToOpenAI(result.json, model);
  if (provider.dialect === "anthropic") return anthropicToOpenAI(result.json, model);
  return normalizeOpenAIJson(result.json);
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let event = "message";
  const data = [];
  for (const line of lines) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trim());
  }
  return { event, data: data.join("\n") };
}

export function iterateSse(text) {
  return splitSseBlocks(text)
    .map((block) => block.trim())
    .filter(Boolean)
    .map(parseSseBlock);
}

const GEMINI_SSE_CACHE_MAX = 32;
const geminiSseConversions = new Map();

function convertGeminiSseOnce(provider, sseText, model) {
  const key = `${model}\0${sseText}`;
  const cached = geminiSseConversions.get(key);
  if (cached) return cached;
  const converted = convertGeminiSseOnceNative(sseText, model, provider);
  geminiSseConversions.set(key, converted);
  while (geminiSseConversions.size > GEMINI_SSE_CACHE_MAX) {
    const oldest = geminiSseConversions.keys().next().value;
    geminiSseConversions.delete(oldest);
  }
  return converted;
}

function sseToOpenAIResponse(provider, sseText, model) {
  const events = iterateSse(sseText);
  if (provider.dialect === "gemini") {
    return convertGeminiSseOnce(provider, sseText, model).assembled;
  }
  if (provider.dialect === "anthropic") {
    const state = { usage: { prompt_tokens: 0, completion_tokens: 0, cached: 0 } };
    let content = "";
    const tools = [];
    const thinking = [];
    let finish = "stop";
    for (const event of events) {
      if (!event.data) continue;
      try {
        const parsed = JSON.parse(event.data);
        const chunk = anthropicSseToOpenAIChunks(parsed, model, state);
        if (chunk?.choices?.[0]?.delta?.content) content += chunk.choices[0].delta.content;
        if (parsed.type === "content_block_start" && (parsed.content_block?.type === "thinking" || parsed.content_block?.type === "redacted_thinking")) {
          thinking[parsed.index ?? thinking.length] = { ...parsed.content_block };
        }
        if (parsed.type === "content_block_delta" && parsed.delta?.type === "thinking_delta") {
          const block = thinking[parsed.index] || { type: "thinking", thinking: "", signature: "" };
          block.thinking = `${block.thinking || ""}${parsed.delta.thinking || ""}`;
          thinking[parsed.index] = block;
        }
        if (parsed.type === "content_block_delta" && parsed.delta?.type === "signature_delta") {
          const block = thinking[parsed.index] || { type: "thinking", thinking: "", signature: "" };
          block.signature = `${block.signature || ""}${parsed.delta.signature || ""}`;
          thinking[parsed.index] = block;
        }
        if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
          tools[parsed.index ?? tools.length] = { id: parsed.content_block.id, type: "function", function: { name: parsed.content_block.name, arguments: "" } };
        }
        if (parsed.type === "content_block_delta" && parsed.delta?.partial_json) {
          const tool = tools[parsed.index] || tools[tools.length - 1];
          if (tool) tool.function.arguments += parsed.delta.partial_json;
        }
        if (chunk?.choices?.[0]?.finish_reason) finish = chunk.choices[0].finish_reason;
      } catch {
        // ignore
      }
    }
    const toolCalls = tools.filter(Boolean).map((tool) => ({ ...tool, function: { ...tool.function, arguments: tool.function.arguments || "{}" } }));
    const thinkingBlocks = thinking.filter(Boolean);
    const message = { role: "assistant", content: content || null };
    if (thinkingBlocks.length) message.thinking_blocks = thinkingBlocks;
    if (toolCalls.length) message.tool_calls = toolCalls;
    const assembled = {
      id: state.id || "chatcmpl-anthropic",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : finish }],
      usage: {
        prompt_tokens: state.usage.prompt_tokens,
        completion_tokens: state.usage.completion_tokens,
        total_tokens: state.usage.prompt_tokens + state.usage.completion_tokens,
        prompt_tokens_details: { cached_tokens: state.usage.cached },
        cache_read_input_tokens: state.usage.cached,
        cache_creation_input_tokens: state.usage.cacheWrite || 0,
        ...(state.usage.cache_creation ? { cache_creation: state.usage.cache_creation } : {}),
        ...state.usage.billed,
        anthropic_usage: true,
      },
    };
    captureThoughtSignaturesFromResponse(assembled, provider);
    return assembled;
  }

  let content = "";
  let toolCalls = [];
  let usage = {};
  let id = "chatcmpl-openai";
  let finish = "stop";
  for (const event of events) {
    if (!event.data || event.data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(event.data);
      id = parsed.id || id;
      if (parsed.choices?.[0]?.finish_reason) finish = parsed.choices[0].finish_reason;
      const delta = parsed.choices?.[0]?.delta || {};
      if (delta.content) content += delta.content;
      if (delta.tool_calls) {
        for (const call of delta.tool_calls) {
          const idx = call.index ?? toolCalls.length;
          if (!toolCalls[idx]) toolCalls[idx] = { id: call.id, type: "function", function: { name: "", arguments: "" } };
          if (call.id) toolCalls[idx].id = call.id;
          if (call.function?.name) toolCalls[idx].function.name = call.function.name;
          if (call.function?.arguments) toolCalls[idx].function.arguments += call.function.arguments;
          if (call.extra_content) toolCalls[idx].extra_content = call.extra_content;
          if (call.thoughtSignature) toolCalls[idx].thoughtSignature = call.thoughtSignature;
        }
      }
      if (parsed.usage) usage = parsed.usage;
    } catch {
      // ignore
    }
  }
  toolCalls = toolCalls.filter(Boolean);
  const message = { role: "assistant", content: content || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const assembled = {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : finish }],
    usage,
  };
  captureThoughtSignaturesFromResponse(assembled, provider);
  return assembled;
}

function messageChars(message) {
  if (!message) return 0;
  const content = typeof message.content === "string" ? message.content : message.content ? JSON.stringify(message.content) : "";
  let chars = content.length + String(message.reasoning_content || message.reasoning || "").length;
  for (const call of message.tool_calls || []) {
    chars += String(call?.function?.name || "").length + String(call?.function?.arguments || "").length;
  }
  return chars;
}

function streamOutputChars(provider, assembled, sseText) {
  let chars = messageChars(assembled.choices?.[0]?.message);
  if (provider.dialect === "openai") {
    for (const event of iterateSse(sseText)) {
      try {
        const delta = JSON.parse(event.data)?.choices?.[0]?.delta;
        chars += String(delta?.reasoning_content || delta?.reasoning || "").length;
      } catch {
        // [DONE] and partial frames carry no reasoning text.
      }
    }
  }
  return chars;
}

// Upstreams that omit usage would otherwise record as $0 and never touch the budget.
function withEstimatedUsage(usage, estimatedPrompt, outputChars) {
  if (usage.cost != null || usage.prompt || usage.completion) return usage;
  return { ...usage, prompt: estimatedPrompt || 0, completion: Math.ceil(outputChars / 3), promptIncludesCached: false };
}

async function peekStream(stream) {
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  return { iterator, first };
}

function replayStream(first, iterator) {
  return {
    async *[Symbol.asyncIterator]() {
      if (!first.done) yield first.value;
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        yield next.value;
      }
    },
  };
}

function sidecarImagePart(image, source) {
  if (image && typeof image === "object") return image;
  if (typeof source === "string" && source.startsWith("data:")) {
    return { type: "image_url", image_url: { url: source } };
  }
  if (typeof source === "string") return { type: "image_url", image_url: { url: source } };
  return { type: "text", text: "[image unavailable]" };
}

async function describeImageWithSidecar(config, payload, parentHeaders = {}, signal, parentRoutingMode = "") {
  const source = String(payload?.source || payload?.image?.image_url?.url || payload?.image || "");
  if (source && !/^data:image\//i.test(source)) {
    throw new Error("sidecar refuses non-inline image URLs");
  }
  const profileName = config.settings?.visionSidecarProfile || "cheap-vision";
  if (!config.profiles?.[profileName]) throw new Error("vision sidecar profile missing");
  const parentProfile = resolveProfile(config, { model: parentHeaders["x-stingy-profile"] }, parentHeaders).profile;
  const sidecarProfile = {
    ...config.profiles[profileName],
    excludeTrainingFree: Boolean(parentProfile?.excludeTrainingFree || config.profiles[profileName].excludeTrainingFree),
  };
  const image = sidecarImagePart(payload.image, payload.source);
  const result = await routeChat({
    config: { ...config, profiles: { ...config.profiles, [profileName]: sidecarProfile } },
    body: {
      model: profileName,
      max_tokens: payload.maxTokens || 300,
      stream: false,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: payload.prompt || DESCRIBE_PROMPT }, image],
        },
      ],
    },
    headers: {
      "x-stingy-profile": profileName,
      "x-stingy-agent": resolveAgent(parentHeaders),
      "x-stingy-raw-vision": "1",
      ...(headerHasFlag(parentHeaders, "x-stingy-free-only") ? { "x-stingy-free-only": "1" } : {}),
    },
    isSidecar: true,
    parentRoutingMode,
    log: null,
    signal,
  });
  if (result.status !== 200) throw new Error("sidecar request failed");
  const description = result.json?.choices?.[0]?.message?.content;
  const text = typeof description === "string" ? description : Array.isArray(description) ? description.map((part) => part?.text || "").join("\n") : "";
  if (!text.trim()) throw new Error("empty sidecar description");
  return { description: text.trim(), sidecarModel: result.provider?.model || profileName };
}

async function collectUpstreamText(stream, onPiece) {
  const chunks = [];
  try {
    for await (const piece of stream) {
      chunks.push(piece);
      onPiece?.(piece);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (err) {
    err.partialText = Buffer.concat(chunks).toString("utf8");
    throw err;
  }
}

function replayText(text) {
  const buf = Buffer.from(String(text || ""), "utf8");
  return {
    async *[Symbol.asyncIterator]() {
      if (buf.length) yield buf;
    },
  };
}

export function streamFailureReason(provider, sseText) {
  const text = String(sseText || "");
  if (!text.trim()) return "empty-stream";
  const events = iterateSse(text);
  let sawTerminal = false;
  let sawPayload = false;
  for (const event of events) {
    if (String(event.event || "").toLowerCase() === "error") return "sse-error";
    if (!event.data) continue;
    if (event.data === "[DONE]") {
      sawTerminal = true;
      continue;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return "malformed-stream";
    }
    if (parsed?.error || parsed?.type === "error") return "sse-error";
    if (parsed?.type === "message_stop" || parsed?.type === "response.completed" || parsed?.type === "response.incomplete") {
      sawTerminal = true;
    }
    if (parsed?.candidates?.[0]?.finishReason) sawTerminal = true;
    if (parsed?.choices?.[0]?.finish_reason) sawTerminal = true;
    if (parsed?.choices || parsed?.candidates || parsed?.type || parsed?.delta) sawPayload = true;
  }
  if (!sawPayload) return "empty-stream";
  const dialect = provider?.dialect || "openai";
  if (dialect === "anthropic") {
    const stopped = events.some((event) => {
      if (event.event === "message_stop") return true;
      try {
        return JSON.parse(event.data || "null")?.type === "message_stop";
      } catch {
        return false;
      }
    });
    if (!stopped) return "truncated-stream";
    return null;
  }
  if (dialect === "gemini") {
    if (!sawTerminal) return "truncated-stream";
    return null;
  }
  // finish_reason alone is not the end: usage and [DONE] follow it.
  const done = events.some((event) => event.data === "[DONE]") || (sawTerminal && events.some((event) => /"usage"\s*:\s*\{/.test(event.data)));
  const responsesTerminal = events.some((event) => {
    try {
      const type = JSON.parse(event.data || "null")?.type;
      return type === "response.completed" || type === "response.incomplete";
    } catch {
      return false;
    }
  });
  if (!done && !responsesTerminal) return "truncated-stream";
  return null;
}

function fleetTurn(model, usage, billed, optimized, offloaded) {
  const cacheReadTokens = usage.cached || 0;
  const cacheWriteTokens = usage.cacheWrite || 0;
  return {
    model,
    inputTokens: Math.max(0, (billed.promptTokens || 0) - cacheReadTokens - cacheWriteTokens),
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: usage.cacheWrite1h || 0,
    outputTokens: usage.completion || 0,
    anatomy: optimized.prefixAnatomy,
    offloaded,
  };
}

// Estimated cost of the warming pings in flight. Their real cost is only recorded once they are answered.
let pingUsdInFlight = 0;

// Hands a successful Anthropic turn to keep-warm. Its pings are paid traffic, so they respect the same limits.
function armKeepWarm(warm, { config, state, provider, profile, profileName, agent, sent, usage }) {
  if (!warm || provider.dialect !== "anthropic" || provider.viaOpenRouter || !sent) return;
  const isFree = requestUsesFreeModel(provider, config);
  const apiKey = resolveApiKey(provider);
  const costOf = (raw) => resolveCost(provider, parseUsage(anthropicToOpenAI({ usage: raw }, provider.model).usage), config);
  // A ping re-reads what this turn read and wrote, plus the uncached tail.
  const expected = costOf({
    input_tokens: usage?.input_tokens || 0,
    cache_read_input_tokens: (usage?.cache_read_input_tokens || 0) + (usage?.cache_creation_input_tokens || 0),
    output_tokens: 1,
  });
  try {
    warm.done(usage, {
      url: sent.url,
      headers: sent.headers,
      body: sent.payload,
      payload: sent.payload,
      allow: () => {
        const live = (config.providers || []).find((item) => item.id === provider.id);
        if (!live || live.enabled === false) return "provider_disabled";
        // The held request carries the old address and key.
        const keyed = isPooled(live) ? { ...live, apiKeyEnv: provider.apiKeyEnv } : live;
        if (live.baseUrl !== provider.baseUrl || resolveApiKey(keyed) !== apiKey) return "provider_changed";
        if (quotaBucket(state, quotaKey(provider), provider.resetUtcHour ?? 0, Date.now()).cooldownUntil > Date.now()) return "cooldown";
        if (isFree) return "";
        // Settings may have been edited since the turn, so read the live profile.
        const current = config.profiles?.[profileName] || profile;
        const routingMode = effectiveRoutingMode(config, current);
        if (routingMode === "free-only") return "free_only";
        const limits = budgetLimits({ state, config, profile: current, profileName, agent, routingMode });
        if (limits.some(({ spent, budget }) => spent >= budget || spent + pingUsdInFlight + expected.costUsd > budget)) return "budget";
        // A paid request in flight holds the rest of the budget until its cost is known.
        return limits.some((limit) => limit.holds) ? "busy" : "";
      },
      onSend: () => {
        pingUsdInFlight += expected.costUsd;
      },
      onSettled: (raw, billed) => {
        pingUsdInFlight = Math.max(0, pingUsdInFlight - expected.costUsd);
        if (!raw && !billed) return;
        const { costUsd, costSource } = raw ? costOf(raw) : expected;
        recordKeepWarmSpend(state, { isFree, costUsd, costSource, agent, profile: profileName });
      },
    });
  } catch (err) {
    console.log(`[keep-warm] not armed: ${redactLogText(err.message)}`);
  }
}

function sseStartUsage(sseText) {
  const start = iterateSse(sseText).find((block) => block.event === "message_start");
  try {
    return JSON.parse(start.data).message?.usage;
  } catch {
    return null;
  }
}

// `clientBody` and `inbound` describe the request as the client sent it, for the cache boosters.
// A request the cap has no room for only because others are in flight waits for them instead of failing.
export async function routeChat(args) {
  const deadline = Date.now() + 5 * (args.config.settings?.requestTimeoutMs || 60000);
  for (;;) {
    const result = await routeOnce(args);
    const left = deadline - Date.now();
    if (!result?.budgetHeld || left <= 0 || args.signal?.aborted) {
      if (result?.budgetCap) recordBudgetCap(loadState(), result.budgetCap);
      return result;
    }
    if (budgetHolds().size) await budgetReleased(left, args.signal);
  }
}

const budgetMessage = (spent) => spent
  ? limitMessage(spent)
  : "The rest of today's paid budget is held by requests still in flight. Try again shortly, or raise the daily budget to run more at once.";

async function routeOnce({ config, body, headers, log, signal, isSidecar = false, parentRoutingMode = "", clientBody = body, inbound = "", keepWarm = null, laneOffload = null, laneCaps = null, unsupported = null, live = null }) {
  // The server keeps these off this pipeline. This holds if a new caller forgets to.
  const guarded = guardedReason(clientBody) || guardedReason(body);
  if (guarded) return { status: 400, json: { error: { message: guardedMessage(guarded), type: "invalid_request_error" } } };
  const state = loadState();
  const sidecar = isSidecar === true;
  // Cancels the session's pending ping before anything else, even if this turn ends up with another provider.
  const warm = inbound === "anthropic" && !sidecar ? keepWarm?.begin({ mode: "api", headers, body: clientBody }) : null;
  // The vision sidecar is an internal call, not a turn of anyone's session.
  const fleet = sidecar ? null : fleetIdentity(headers, body);
  const headerFreeOnly = headerHasFlag(headers, "x-stingy-free-only");
  const anthropicError = String(headers?.["x-stingy-anthropic-error"] || "") === "1";
  const routeOptions = { isSidecar: sidecar, parentRoutingMode };
  const routeInfo = resolveRoute(config, body, headers);
  // Set by the server when it moves a subscription turn here, so the original model stays the baseline.
  const offloaded = Boolean(laneOffload || headers?.["x-stingy-baseline-model"]);
  const requestedModel = String(laneOffload?.requestedModel || headers?.["x-stingy-baseline-model"] || body?.model || "");
  if (routeInfo.error) {
    const shaped = anthropicError ? unknownModelError(routeInfo.rawModel, true) : routeInfo.error;
    return { ...shaped, agent: resolveAgent(headers), profileName: "auto" };
  }
  const profileName = routeInfo.profileName;
  const profile = routeInfo.profile;
  const agent = resolveAgent(headers);
  const routedConfig = headerFreeOnly ? { ...config, runtime: { ...config.runtime, freeOnly: true } } : config;
  if (routeInfo.forwardModel) body = { ...body, model: routeInfo.forwardModel };
  const asClaude = (provider) => claudeProvider(provider, {
    inbound: sidecar ? "" : inbound, named: routeInfo.routeType === "passthrough" && !offloaded, settings: config.settings, runtime: config.runtime, profile, clientBody,
  });
  let selected;
  let skipped;
  let estimatedTokens;
  let routingMode;
  if (routeInfo.routeType === "passthrough") {
    routingMode = effectiveRoutingMode(routedConfig, profile, headers, routeOptions);
    selected = [];
    skipped = [];
    if (routeInfo.blockedFreeSlug) {
      for (const provider of routeInfo.providers) skipped.push({ id: provider.id, reason: "free_slug_paid" });
    } else {
      for (const provider of routeInfo.providers) {
        const live = asClaude({ ...provider, configuredModel: provider.model, model: routeInfo.forwardModel || provider.model });
        if (!resolveApiKey(live)) {
          skipped.push({ id: live.id, reason: "missing-key" });
          continue;
        }
        const sized = optimizedSizeFor(routedConfig, body, live, profile);
        const reason = skipReason(live, {
          config: routedConfig,
          profile,
          profileName,
          agent,
          state,
          now: Date.now(),
          headers,
          estimatedTokens: sized.estimatedTokens,
          bodyBytes: sized.bodyBytes,
          freeOnly: routingMode === "free-only" || Boolean(routedConfig.runtime?.freeOnly),
          routingMode,
          outputBody: body,
          ...detectCapabilities(body),
        });
        if (reason) skipped.push({ id: live.id, reason });
        else selected.push(live);
      }
    }
    estimatedTokens = estimateInputTokens(body, 1);
  } else {
    ({ selected, skipped, estimatedTokens, routingMode } = selectCandidates(routedConfig, body, profile, profileName, agent, state, Date.now(), headers, routeOptions));
    if (routeInfo.unknownFallback) skipped = [{ id: routeInfo.unknownFallback, reason: "unknown_model_fallback" }, ...skipped];
  }
  const freeOnly = routingMode === "free-only";
  // Only the proxy's own picks are pinned or reordered. A model the client named is left as asked.
  let ticket = null;
  // An offloaded lane has its own pin (aux-offload.js), which turn affinity must not move.
  if (routeInfo.routeType === "profile" && !sidecar && !laneOffload && selected.length) {
    const raw = estimateInputTokens(body, 1);
    const plan = planRoute({
      lane: laneKey(clientBody, headers),
      scope: JSON.stringify([profileName, agent]),
      messages: Array.isArray(body.messages) ? body.messages : [],
      candidates: selected,
      settings: config.settings,
      offloaded,
      price: (provider) => routePrice(provider, config),
      promptTokens: (provider) => Math.ceil(raw * calibrationFactor(state, provider.id)),
      findProvider: (id) => providerById(config, id),
    });
    selected = plan.selected;
    skipped = [...skipped, ...plan.bypassed];
    ticket = plan.ticket;
  }
  if (!selected.length) {
    const budgetHit = skipped.some((s) => s.reason === "budget");
    // With money left, only requests in flight can have caused it.
    const spent = budgetHit ? spentLimit({ state, config: routedConfig, profile, profileName, agent, routingMode }) : null;
    const held = budgetHit && !spent;
    const costHit = skipped.some((s) => s.reason === "max-request-cost");
    const freeOnlyHit = freeOnly && skipped.some((s) => s.reason === "free_only" || s.reason === "paid");
    const freeSlugHit = skipped.some((s) => s.reason === "free_slug_paid");
    const error = {
      status: budgetHit || costHit || freeOnlyHit || freeSlugHit ? 429 : 503,
      json: {
        error: {
          message: costHit
            ? "max_request_cost_exceeded: uncached worst-case input cost exceeds maxRequestCostUsd and no cheaper provider is available."
            : budgetHit
              ? budgetMessage(spent)
              : freeOnlyHit || freeSlugHit
                ? "No free provider is available and paid providers are disabled for this request."
                : "No eligible provider is available for this request.",
          type: costHit ? "max_request_cost_exceeded" : budgetHit ? "budget_exceeded" : freeOnlyHit || freeSlugHit ? "free_only" : "no_provider",
          skipped,
        },
      },
    };
    if (budgetHit || costHit) {
      error.budgetCap = { agent, profile: profileName, skipReasons: skipped, routingMode };
      error.budgetHeld = held && !costHit;
    }
    // Retrying cannot lift a spent budget or a free-only rule.
    if (error.status === 429 && !held) error.noRetry = true;
    error.agent = agent;
    error.profileName = profileName;
    return error;
  }

  // Sidecar calls are one-shot, so there is no later turn to hit a cache.
  const boost = sidecar ? null : { key: conversationKey(clientBody, headers), settings: config.settings, session: sessionPinFor(clientBody, headers) };
  const boosted = new Set();
  // A one-shot screenshot request gets no cache marker, from here or from the system split, unless that is switched on.
  let unmarked = false;
  if (boost) {
    const stable = stabilizeToolOrder(body, boost.key, config.settings);
    if (stable !== body) boosted.add("stabilizeToolOrder");
    body = stable;
    if (inbound === "responses") {
      const clientKey = typeof clientBody.prompt_cache_key === "string" ? clientBody.prompt_cache_key : "";
      boost.responses = { clientKey, anchored: hasConversationAnchor(clientBody, headers) };
    }
    boost.autoCache = inbound === "anthropic" && wantsAutoCache(clientBody, headers, boost.key, config.settings, estimateInputTokens(clientBody));
    boost.oneShot = inbound === "anthropic" && isOneShotScreenshot(clientBody);
    unmarked = boost.oneShot && !boosterSettings(config.settings).oneShotScreenshotCache;
    if (unmarked) boost.autoCache = false;
  }
  // The vision sidecar is nobody's conversation: no session pin, dedup or breakpoint.
  const lane = sidecar ? "" : laneKey(clientBody, headers);
  const session = sidecar ? "" : sessionKeyFor(clientBody, headers, conversationKey(clientBody, headers));
  const dedup = !sidecar && lineDedupAllowed(clientBody, lane, config.settings);
  const splitOn = !sidecar && !unmarked && boosterSettings(config.settings).anthropicSystemSplit;
  const split = splitOn ? (payload) => {
    const next = splitSystemCache(payload, { key: lane });
    if (next !== payload) recordCacheBooster(state, "anthropicSystemSplit");
    return next;
  } : null;
  const optimize = async (provider, options) => {
    const out = await optimizeRequestAsync(body, provider, config.settings, profile, options);
    if (!dedup) return out;
    const next = dedupToolLines(out.body);
    if (next === out.body) return out;
    const saved = Math.max(0, estimateInputTokens(out.body, 1) - estimateInputTokens(next, 1));
    return { ...out, body: next, forwardedTokens: Math.max(0, out.forwardedTokens - saved) };
  };
  const counted = new Set();
  if (routeInfo.routeType !== "passthrough") selected = selected.map(asClaude);
  if (unsupported) {
    // Only a provider that gets the request untouched can take it.
    selected = selected.filter((provider) => provider.native);
    if (!selected.length) return { status: unsupported.status || 400, unsupported: true, json: { error: { message: unsupported.message, type: "invalid_request_error" } } };
  }
  // Asked for the agent's own request, because the copy may carry marks of its own.
  const nativeFor = (provider) => ({ body: clientBody, autoCache: Boolean(boost?.autoCache) && !boost.oneShot && provider.explicitCacheControl !== false, version: headers?.["anthropic-version"] });
  const invoke = (provider, outgoing, stream) => {
    const extra = boost ? boostForProvider(outgoing, provider, boost) : { body: outgoing, applied: [] };
    for (const name of provider.native ? (nativeFor(provider).autoCache ? ["anthropicAutoCache"] : []) : [...boosted, ...extra.applied]) {
      if (counted.has(name)) continue;
      counted.add(name);
      recordCacheBooster(state, name);
    }
    const cacheKey = boost?.responses && (provider.extraBody?.prompt_cache_key ?? extra.body.prompt_cache_key);
    if (cacheKey) recordCacheKeyRpm(state, cacheKey, trackCacheKeyRequest(cacheKey));
    return invokeProvider(provider, extra.body, profile, config, stream, signal, warm, headers?.["anthropic-beta"], laneCaps, split, nativeFor(provider));
  };

  const rawEstimate = estimateInputTokens(body, 1);
  let lastError = null;
  let budgetRecheckHit = false;
  const failovers = [];

  for (const candidate of selected) {
    if (signal?.aborted) return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
    const lease = sidecar ? null : leaseCredential(candidate, session, { warmMs: warmWindowMs(candidate, clientBody, config.settings) });
    if (lease?.exhausted) {
      lastError = { status: 429, text: `every ${candidate.id} credential is cooling down` };
      failovers.push({ id: candidate.id, reason: "cooldown" });
      continue;
    }
    // Reassigned when a session without a warm cache moves to another key.
    let provider = lease ? lease.provider : candidate;
    // Sends on the leased key and records how it answered.
    const send = async (outgoing, stream) => {
      for (;;) {
        const reply = await invoke(provider, outgoing, stream);
        if (!lease) return reply;
        lease.report(reply.status);
        if (!isCredentialFailure(reply.status) || !lease.rotate()) return reply;
        reply.stream?.resume();
        provider = lease.provider;
      }
    };
    let optimized = await optimize(provider, {
      ...config.runtime,
      headers,
      sidecar: sidecar,
      skipVisionOffload: sidecar,
      sidecarDescribe: sidecar ? null : (payload) => describeImageWithSidecar(config, payload, { ...headers, "x-stingy-profile": profileName }, signal, routingMode),
    });
    let pruneRetried = false;
    const retryFullTools = async (calledNames = []) => {
      const pruned = new Set(optimized.dynamicPrunedNames || []);
      if (pruneRetried || !pruned.size) return false;
      if (calledNames.length && !calledNames.some((name) => pruned.has(name))) return false;
      pruneRetried = true;
      optimized = await optimize(provider, {
        ...config.runtime,
        headers,
        sidecar: sidecar,
        skipVisionOffload: sidecar,
        skipDynamicPrune: true,
        sidecarDescribe: sidecar ? null : (payload) => describeImageWithSidecar(config, payload, { ...headers, "x-stingy-profile": profileName }, signal, routingMode),
      });
      return true;
    };
    const recordAttempt = (usage, openai) => {
      const billed = billedUsageParts(usage);
      if (billed.promptTokens) updateCalibration(state, provider.id, estimated, billed.promptTokens);
      const resolved = resolveCost(provider, usage, config);
      const shadow = requestShadow(config, requestedModel, rawEstimate, billed, optimized);
      recordCompletion(state, {
        isFree: requestUsesFreeModel(provider, config),
        cachedTokens: usage.cached,
        rawTokens: optimized.rawTokens,
        forwardedTokens: optimized.forwardedTokens,
        costUsd: resolved.costUsd,
        costSource: resolved.costSource,
        generationId: usage.id || openai?.id || "",
        shadowUsd: shadow.usd,
        shadowBasis: shadow.basis,
        // A retried offload attempt is money the baseline would not have spent.
        savings: offloaded ? { offloadedSavedUsd: -resolved.costUsd } : null,
        agent,
        profile: profileName,
        provider: provider.id,
        model: provider.model,
        promptTokens: billed.promptTokens,
        completionTokens: usage.completion,
        skipReasons: skipped,
        failovers,
        route: routePath(profile.waterfall, skipped, failovers, provider.id),
        outputStyle: profile.outputStyle || "off",
        routingMode,
        routeType: routeInfo.routeType,
      });
      maybeReconcileOpenRouterCost({ config, provider, usage, generationId: usage.id || openai?.id || "" });
      return resolved;
    };
    // A failed attempt may still be billed. Charge reported usage or real partial
    // output; charge the bare prompt only when the upstream was plausibly working on it.
    const chargeFailedReply = (text, promptBillable) => {
      const isStream = Boolean(body.stream);
      const sse = !isStream ? "" : provider.dialect === "openai" ? normalizeOpenAISse(text) : text;
      const assembled = sseToOpenAIResponse(provider, sse, provider.model);
      const usage = parseUsage(assembled.usage || {});
      if (assembled.id) usage.id = assembled.id;
      if (!isStream) {
        // A non-stream body reports usage as JSON, not as SSE frames.
        try {
          const parsed = JSON.parse(text);
          const reported = parseUsage(parsed?.usage || {});
          if (reported.prompt || reported.completion || reported.cost != null) {
            Object.assign(usage, reported);
            if (typeof parsed.id === "string") usage.id = parsed.id;
          }
        } catch {
          // Not JSON: fall through to the estimate.
        }
      }
      const chars = isStream ? streamOutputChars(provider, assembled, sse) : 0;
      if (!usage.prompt && !usage.completion && usage.cost == null && !chars && !promptBillable) return;
      const billable = withEstimatedUsage(usage, estimated, chars);
      if (billable.cost == null) billable.completion = Math.max(billable.completion, Math.ceil(chars / 3));
      const resolved = resolveCost(provider, billable, config);
      if (!(resolved.costUsd > 0)) return;
      const billed = billedUsageParts(billable);
      recordFailedAttempt(state, {
        offloaded,
        isFree: requestUsesFreeModel(provider, config),
        costUsd: resolved.costUsd,
        costSource: resolved.costSource,
        generationId: usage.id || "",
        agent,
        profile: profileName,
        provider: provider.id,
        model: provider.model,
        promptTokens: billed.promptTokens,
        completionTokens: billable.completion,
        routingMode,
        routeType: routeInfo.routeType,
      });
      maybeReconcileOpenRouterCost({ config, provider, usage: billable, generationId: usage.id || "" });
    };
    const chargeBrokenAttempt = (err) => {
      const status = err?.upstreamStatus;
      if (err?.notSent || err?.status === 400 || (status && (status < 200 || status >= 300))) return;
      const clientLeft = Boolean(signal?.aborted);
      // No status means the request was sent but no reply arrived, as with a timeout.
      chargeFailedReply(String(err?.partialText || ""), clientLeft || !body.stream || !status);
    };
    if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
      lastError = { status: 503, text: "vision sidecar fallback" };
      failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
      continue;
    }
    const preparedSize = Buffer.byteLength(JSON.stringify(optimized.body));
    if (provider.maxBodyBytes && preparedSize > provider.maxBodyBytes) {
      lastError = { status: 413, text: "maxBodyBytes exceeded" };
      failovers.push({ id: provider.id, reason: "max-body" });
      continue;
    }
    // The client can leave while a vision sidecar is still running above.
    if (signal?.aborted) return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
    const factor = calibrationFactor(state, provider.id);
    const estimated = estimateInputTokens(optimized.body, factor);
    // Earlier awaits (sidecar, optimization) let other requests change quotas and spend,
    // so limits are checked again here, with no await before the request is counted.
    const recheck = skipReason(provider, {
      config: routedConfig,
      profile,
      profileName,
      agent,
      state,
      now: Date.now(),
      headers,
      estimatedTokens: estimated,
      bodyBytes: preparedSize,
      freeOnly: routingMode === "free-only" || Boolean(routedConfig.runtime?.freeOnly),
      routingMode,
      outputBody: optimized.body,
      ...detectCapabilities(optimized.body),
    });
    if (recheck) {
      skipped.push({ id: provider.id, reason: recheck });
      if (recheck === "budget") budgetRecheckHit = true;
      if (recheck === "budget" || recheck === "max-request-cost") lastError = null;
      else lastError = { status: 503, text: `${provider.id} became unavailable: ${recheck}` };
      continue;
    }
    // Spend is recorded only after the reply, so hold the budget until then.
    // A buffered stream is accounted by the server, which releases the hold afterwards.
    let releaseBudget = requestUsesFreeModel(provider, config) ? () => {} : reserveBudget(agent, profileName, worstCaseCost(provider, estimated, optimized.body, config));
    recordRequestStart(state, quotaKey(provider), provider.resetUtcHour ?? 0, estimated);

    try {
      const stream = Boolean(body.stream);
      let result;
      try {
        result = await send(optimized.body, stream);
      } catch (err) {
        chargeBrokenAttempt(err);
        if (signal?.aborted || err?.code === "ABORT_ERR") {
          return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
        }
        if (err?.status === 400) return { status: 400, json: { error: { message: err.message, type: "invalid_request_error" } } };
        lastError = { status: 502, text: err.message };
        failovers.push({ id: provider.id, reason: "error" });
        continue;
      }

      if (stream) {
        if (result.status < 200 || result.status >= 300) {
          let text;
          try {
            text = await readStream(result.stream);
          } catch (err) {
            if (signal?.aborted || err?.code === "ABORT_ERR") {
              return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
            }
            lastError = { status: 502, text: err.message };
            failovers.push({ id: provider.id, reason: "error" });
            continue;
          }
          if (result.status === 429 && !lease) applyCooldown(state, provider, config.settings, result.status, result.headers, text);
          if (result.status === 400 && /unknown tool|missing tool|tool .* not found|not available/i.test(text) && (await retryFullTools())) {
            if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
              lastError = { status: 503, text: "vision sidecar fallback" };
              failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
              continue;
            }
            try {
              result = await send(optimized.body, stream);
              if (result.status < 200 || result.status >= 300) text = await readStream(result.stream);
            } catch (err) {
            chargeBrokenAttempt(err);
            if (signal?.aborted || err?.code === "ABORT_ERR") {
              return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
            }
            if (err?.status === 400) return { status: 400, json: { error: { message: err.message, type: "invalid_request_error" } } };
            lastError = { status: 502, text: err.message };
            failovers.push({ id: provider.id, reason: "error" });
            continue;
          }
        }
        if (result.status < 200 || result.status >= 300) {
          if (!lease?.holds(result.status) && shouldFailover(result.status, text)) {
              lastError = { status: result.status, text, headers: result.headers };
              failovers.push({ id: provider.id, reason: `http-${result.status}` });
              continue;
            }
            return upstreamLimit(config, result.status, text, result.headers) || { status: result.status, json: safeError(config, text) };
          }
        }
        const contentType = String(result.headers["content-type"] || "");
        let sseText;
        try {
          sseText = await collectUpstreamText(result.stream, live && provider.native ? (piece) => live.push(piece) : undefined);
        } catch (err) {
          // The upstream had already answered 2xx, so a departed client still costs the prompt.
          chargeFailedReply(String(err.partialText || ""), Boolean(signal?.aborted));
          if (signal?.aborted || err?.code === "ABORT_ERR") {
            return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
          }
          // The agent already has the first part, so no other provider can take over.
          if (live?.started) return { status: 502, json: { error: { message: err.message, type: "upstream_error" } } };
          lastError = { status: 502, text: err.message };
          failovers.push({ id: provider.id, reason: "error" });
          continue;
        }
        if (!/text\/event-stream|json/i.test(contentType) && !/data:/.test(sseText)) {
          chargeFailedReply(sseText, true);
          lastError = { status: 502, text: "invalid stream" };
          failovers.push({ id: provider.id, reason: "invalid-stream" });
          continue;
        }
        const streamFail = streamFailureReason(provider, sseText);
        if (streamFail) {
          chargeFailedReply(sseText, true);
          if (live?.started) return { status: 502, json: { error: { message: `The reply broke off (${streamFail}).`, type: "upstream_error" } } };
          lastError = { status: 502, text: streamFail };
          failovers.push({ id: provider.id, reason: streamFail });
          continue;
        }
      noteServed(ticket, provider.id);
      armKeepWarm(warm, { config, state, provider, profile, profileName, agent, sent: result.sent, usage: warm ? sseStartUsage(sseText) : null });
      const heldBudget = releaseBudget;
      releaseBudget = () => {};
      return {
        status: 200,
        stream: true,
        provider,
        ticket,
        profileName,
        agent,
        optimized,
        rawEstimate,
        requestedModel,
        offloaded,
        fleet,
        estimated,
        contentType: "text/event-stream",
          sseText,
          upstream: replayText(sseText),
          dialect: provider.dialect,
          native: provider.native === true,
          convertChunk: (event, sseState) => convertStreamEvent(provider, event, provider.model, sseState, sseText),
          skipReasons: skipped,
          failovers,
          route: routePath(profile.waterfall, skipped, failovers, provider.id),
          outputStyle: profile.outputStyle || "off",
          routingMode,
          routeType: routeInfo.routeType,
          releaseBudget: heldBudget,
        };
      }

      if (result.status < 200 || result.status >= 300) {
        if (result.status === 429 && !lease) applyCooldown(state, provider, config.settings, result.status, result.headers, result.text);
        if (result.status === 400 && /unknown tool|missing tool|tool .* not found|not available/i.test(result.text) && (await retryFullTools())) {
          if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
            lastError = { status: 503, text: "vision sidecar fallback" };
            failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
            continue;
          }
          try {
            result = await send(optimized.body, stream);
          } catch (err) {
            chargeBrokenAttempt(err);
            if (signal?.aborted || err?.code === "ABORT_ERR") {
              return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
            }
            if (err?.status === 400) return { status: 400, json: { error: { message: err.message, type: "invalid_request_error" } } };
            lastError = { status: 502, text: err.message };
            failovers.push({ id: provider.id, reason: "error" });
            continue;
          }
        }
        if (result.status < 200 || result.status >= 300) {
          if (!lease?.holds(result.status) && shouldFailover(result.status, result.text)) {
            lastError = { status: result.status, text: result.text, headers: result.headers };
            failovers.push({ id: provider.id, reason: `http-${result.status}` });
            continue;
          }
          return upstreamLimit(config, result.status, result.text, result.headers) || { status: result.status, json: safeError(config, result.text) };
        }
      }

      if ((provider.dialect === "gemini" || provider.dialect === "anthropic") && (!result.json || typeof result.json !== "object")) {
        chargeFailedReply(String(result.text || ""), true);
        lastError = { status: 502, text: "invalid json" };
        failovers.push({ id: provider.id, reason: "invalid-json" });
        continue;
      }
      let openai = normalizeSuccess(provider, result, provider.model);
      const called = (openai?.choices?.[0]?.message?.tool_calls || []).map((call) => call?.function?.name || call?.name).filter(Boolean);
      if (missingFilteredTool(optimized.originalTools, optimized.body.tools, called) && (await retryFullTools(called))) {
        const firstUsage = parseUsage(openai?.usage || {});
        if (openai?.id) firstUsage.id = openai.id;
        recordAttempt(firstUsage, openai);
        if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
          lastError = { status: 503, text: "vision sidecar fallback" };
          failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
          continue;
        }
        try {
          result = await invokeProvider(provider, optimized.body, profile, config, false, signal, warm, headers?.["anthropic-beta"], laneCaps, split, nativeFor(provider));
        } catch (err) {
          chargeBrokenAttempt(err);
          if (signal?.aborted || err?.code === "ABORT_ERR") {
            return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
          }
          if (err?.status === 400) return { status: 400, json: { error: { message: err.message, type: "invalid_request_error" } } };
          lastError = { status: 502, text: err.message };
          failovers.push({ id: provider.id, reason: "error" });
          continue;
        }
        if ((provider.dialect === "gemini" || provider.dialect === "anthropic") && (!result.json || typeof result.json !== "object")) {
          chargeFailedReply(String(result.text || ""), true);
          lastError = { status: 502, text: "invalid json" };
          failovers.push({ id: provider.id, reason: "invalid-json" });
          continue;
        }
        openai = normalizeSuccess(provider, result, provider.model);
      }
      if (openai?.error && !Array.isArray(openai.choices)) {
        chargeFailedReply(String(result.text || ""), true);
        lastError = { status: 502, text: openai.error.message || "upstream error" };
        failovers.push({ id: provider.id, reason: "upstream-error" });
        continue;
      }
      if (!openai) {
        chargeFailedReply(String(result.text || ""), true);
        lastError = { status: 502, text: "invalid json" };
        failovers.push({ id: provider.id, reason: "invalid-json" });
        continue;
      }
      captureThoughtSignaturesFromResponse(openai, provider);
      noteServed(ticket, provider.id);
      const reported = parseUsage(openai.usage || {});
      if (openai.id) reported.id = openai.id;
      if (reported.prompt) updateCalibration(state, provider.id, estimated, billedUsageParts(reported).promptTokens);
      const usage = withEstimatedUsage(reported, estimated, messageChars(openai.choices?.[0]?.message));
      noteCacheRead(ticket, provider.id, usage.cached);
      const billed = billedUsageParts(usage);
      const resolved = resolveCost(provider, usage, config);
      const costUsd = resolved.costUsd;
      const costSource = resolved.costSource;
      const shadow = requestShadow(config, requestedModel, rawEstimate, billed, optimized);
      const shadowUsd = shadow.usd;
      const priced = pricingProvider(provider, config);
      const roi = cacheRoi(priced, usage);
      const cliff = cliffMultipliers(priced, billed.promptTokens || optimized.forwardedTokens);
      recordFleetTurn(fleet, { ...fleetTurn(provider.model, usage, billed, optimized, offloaded), costUsd });
      // The vision sidecar is an internal call, not a reply anyone asked for.
      if (!sidecar) {
        const meter = createSplitMeter();
        meter.observe(openai);
        // Conversion to chat shape can drop the thinking count, so read the upstream's own usage too.
        meter.observeUsage(result.json?.usage);
        recordOutput(state, fleet, { ...fleetTurn(provider.model, usage, billed, optimized, offloaded), isFree: requestUsesFreeModel(provider, config), meter }, config);
      }
      recordCompletion(state, {
        isFree: requestUsesFreeModel(provider, config),
        cachedTokens: usage.cached,
        rawTokens: optimized.rawTokens,
        forwardedTokens: optimized.forwardedTokens,
        domCuts: optimized.cuts?.dom || 0,
        base64Cuts: optimized.cuts?.base64 || 0,
        secretsRedacted: optimized.cuts?.secrets || 0,
        logNoiseStrippedTokens: optimized.cuts?.logNoiseStrippedTokens || 0,
        tailDedupTextTokens: optimized.cuts?.tailDedupTextTokens || 0,
        tailDedupImagesCount: optimized.cuts?.tailDedupImagesCount || 0,
        imageCacheHits: optimized.cuts?.imageCacheHits || 0,
        imageCacheMisses: optimized.cuts?.imageCacheMisses || 0,
        imageTokensSavedEst: optimized.cuts?.imageTokensSavedEst || 0,
        memorySupersededCount: optimized.cuts?.memorySupersededCount || 0,
        memoryErrorsCollapsedCount: optimized.cuts?.memoryErrorsCollapsedCount || 0,
        memorySweepTokensSaved: optimized.cuts?.memorySweepTokensSaved || 0,
        schemaTokensSaved: optimized.cuts?.schemaTokensSaved || 0,
        toolsPrunedCount: optimized.cuts?.toolsPrunedCount || 0,
        toolsPrunedTokens: optimized.cuts?.toolsPrunedTokens || 0,
        domDeepCleanedTokens: optimized.cuts?.domDeepCleanedTokens || 0,
        botChallengesCollapsed: optimized.cuts?.botChallengesCollapsed || 0,
        jsonTablePackedTokens: optimized.cuts?.jsonTablePackedTokens || 0,
        systemDedupTokens: optimized.cuts?.systemDedupTokens || 0,
        narrationTrimmedTokens: optimized.cuts?.narrationTrimmedTokens || 0,
        prefixAnatomy: optimized.prefixAnatomy || null,
        cacheSkipReason: optimized.cacheSkipReason || "",
        cacheWriteTokens: usage.cacheWrite || 0,
        // The vision sidecar is an extra internal call, so it saves nothing.
        savings: isSidecar ? null : requestSavings(config, {
          provider,
          requestedModel,
          offloaded,
          rawTokens: optimized.rawTokens,
          forwardedTokens: optimized.forwardedTokens,
          completionTokens: usage.completion,
          costUsd,
          billed,
        }),
        cacheReadSavingsUsd: roi.cacheReadSavingsUsd,
        cacheWritePremiumUsd: roi.cacheWritePremiumUsd,
        netCacheRoiUsd: roi.netCacheRoiUsd,
        nearCliff: cliff.nearCliff,
        costUsd,
        costSource,
        generationId: usage.id || openai.id || "",
        shadowUsd,
        shadowBasis: shadow.basis,
        agent,
        profile: profileName,
        provider: provider.id,
        model: provider.model,
        promptTokens: billed.promptTokens,
        completionTokens: usage.completion,
        skipReasons: skipped,
        failovers,
        route: routePath(profile.waterfall, skipped, failovers, provider.id),
        outputStyle: profile.outputStyle || "off",
        routingMode,
        routeType: routeInfo.routeType,
      });
      maybeReconcileOpenRouterCost({ config, provider, usage, generationId: usage.id || openai.id || "" });
      if (log) {
        log({
          agent,
          profileName,
          provider,
          usage,
          optimized,
          costUsd,
          shadowUsd,
          route: routePath(profile.waterfall, skipped, failovers, provider.id),
        });
      }
      armKeepWarm(warm, { config, state, provider, profile, profileName, agent, sent: result.sent, usage: result.json?.usage });
      return {
        status: 200,
        json: openai,
        nativeJson: provider.native ? result.json : null,
        provider,
        profileName,
        agent,
        usage,
        costUsd,
        costSource,
        shadowUsd,
        optimized,
      };
    } finally {
      releaseBudget();
    }
  }

  if (budgetRecheckHit && !lastError) {
    const spent = spentLimit({ state, config: routedConfig, profile, profileName, agent, routingMode });
    const held = !spent;
    return {
      status: 429,
      budgetHeld: held,
      budgetCap: { agent, profile: profileName, skipReasons: skipped, routingMode },
      json: { error: { message: budgetMessage(spent), type: "budget_exceeded", skipped: [...skipped, ...failovers] } },
      noRetry: !held,
      agent,
      profileName,
      failovers,
      skipReasons: skipped,
    };
  }
  const limited = lastError?.headers && upstreamLimit(config, lastError.status, lastError.text, lastError.headers);
  if (limited) return { ...limited, failovers, skipReasons: skipped };
  return {
    status: lastError?.status || 502,
    json: {
      error: {
        message: scrubKeys(config, lastError?.text || "All providers failed"),
        type: "upstream_error",
        skipped: [...skipped, ...failovers],
      },
    },
    failovers,
    skipReasons: skipped,
  };
}

// An upstream rate limit or overload reaches the client as the provider sent it, so it backs off the way it should.
function upstreamLimit(config, status, text, headers = {}) {
  if (status !== 429 && status !== 529) return null;
  const raw = scrubKeys(config, String(text || ""));
  const kept = {};
  for (const name of ["content-type", "retry-after", "x-should-retry"]) if (headers[name] != null) kept[name] = headers[name];
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    json = { error: { message: raw } };
  }
  return { status, raw, headers: kept, json };
}

function convertStreamEvent(provider, event, model, sseState, sseText) {
  if (provider.dialect === "gemini" && sseText != null) {
    const converted = convertGeminiSseOnce(provider, sseText, model);
    const index = sseState.geminiIndex || 0;
    sseState.geminiIndex = index + 1;
    return converted.chunks[index] ?? null;
  }
  if (!event.data || event.data === "[DONE]") return event.data === "[DONE]" ? { done: true } : null;
  try {
    const parsed = JSON.parse(event.data);
    if (provider.dialect === "gemini") {
      const chunk = geminiChunkToOpenAI(parsed, model, sseState);
      captureThoughtSignaturesFromResponse(chunk, provider);
      return { chunk };
    }
    if (provider.dialect === "anthropic") {
      const chunk = anthropicSseToOpenAIChunks(parsed, model, sseState);
      return chunk ? { chunk } : null;
    }
    captureThoughtSignaturesFromResponse(parsed, provider);
    return { chunk: parsed };
  } catch {
    return null;
  }
}

export function routePath(waterfall, skipped, failovers, winner) {
  const skipIds = new Set((skipped || []).map((item) => item.id));
  const failIds = new Set((failovers || []).map((item) => item.id));
  const path = [];
  for (const id of waterfall || []) {
    if (id === winner) {
      path.push(id);
      break;
    }
    if (skipIds.has(id) || failIds.has(id)) path.push(id);
  }
  if (winner && !path.includes(winner)) path.push(winner);
  return path;
}

// Some providers quote the rejected key in their error, and that error goes to the client.
function scrubKeys(config, text) {
  let out = String(text);
  for (const key of (config.providers || []).flatMap(apiKeysFor)) {
    if (key.length >= 8) out = out.split(key).join("[REDACTED_SECRET]");
  }
  return redactLogText(out);
}

function safeError(config, text) {
  try {
    return JSON.parse(text, (key, value) => (typeof value === "string" ? scrubKeys(config, value) : value));
  } catch {
    return { error: { message: scrubKeys(config, text || "upstream error") } };
  }
}

export function finalizeStreamAccounting({ config, result, usage, log }) {
  const state = loadState();
  const reported = parseUsage(usage || {});
  if (usage?.id) reported.id = usage.id;
  if (reported.prompt) updateCalibration(state, result.provider.id, result.estimated, billedUsageParts(reported).promptTokens);
  const sseText = String(result.sseText || "");
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const parsed = withEstimatedUsage(reported, result.estimated, streamOutputChars(result.provider, assembled, sseText));
  noteCacheRead(result.ticket, result.provider.id, parsed.cached);
  const billed = billedUsageParts(parsed);
  const resolved = resolveCost(result.provider, parsed, config);
  const costUsd = resolved.costUsd;
  const costSource = resolved.costSource;
  const shadow = requestShadow(config, result.requestedModel, result.rawEstimate, billed, result.optimized);
  const shadowUsd = shadow.usd;
  const priced = pricingProvider(result.provider, config);
  const roi = cacheRoi(priced, parsed);
  const cliff = cliffMultipliers(priced, billed.promptTokens || result.optimized.forwardedTokens);
  recordFleetTurn(result.fleet, { ...fleetTurn(result.provider.model, parsed, billed, result.optimized, result.offloaded), costUsd });
  const meter = createSplitMeter();
  if (result.provider.dialect === "gemini") {
    meter.observe(assembled);
  } else {
    meter.observeSse(sseText);
  }
  recordOutput(state, result.fleet, { ...fleetTurn(result.provider.model, parsed, billed, result.optimized, result.offloaded), isFree: requestUsesFreeModel(result.provider, config), meter }, config);
  recordCompletion(state, {
    isFree: requestUsesFreeModel(result.provider, config),
    cachedTokens: parsed.cached,
    rawTokens: result.optimized.rawTokens,
    forwardedTokens: result.optimized.forwardedTokens,
    domCuts: result.optimized.cuts?.dom || 0,
    base64Cuts: result.optimized.cuts?.base64 || 0,
    secretsRedacted: result.optimized.cuts?.secrets || 0,
    logNoiseStrippedTokens: result.optimized.cuts?.logNoiseStrippedTokens || 0,
    tailDedupTextTokens: result.optimized.cuts?.tailDedupTextTokens || 0,
    tailDedupImagesCount: result.optimized.cuts?.tailDedupImagesCount || 0,
    imageCacheHits: result.optimized.cuts?.imageCacheHits || 0,
    imageCacheMisses: result.optimized.cuts?.imageCacheMisses || 0,
    imageTokensSavedEst: result.optimized.cuts?.imageTokensSavedEst || 0,
    memorySupersededCount: result.optimized.cuts?.memorySupersededCount || 0,
    memoryErrorsCollapsedCount: result.optimized.cuts?.memoryErrorsCollapsedCount || 0,
    memorySweepTokensSaved: result.optimized.cuts?.memorySweepTokensSaved || 0,
    schemaTokensSaved: result.optimized.cuts?.schemaTokensSaved || 0,
    toolsPrunedCount: result.optimized.cuts?.toolsPrunedCount || 0,
    toolsPrunedTokens: result.optimized.cuts?.toolsPrunedTokens || 0,
    domDeepCleanedTokens: result.optimized.cuts?.domDeepCleanedTokens || 0,
    botChallengesCollapsed: result.optimized.cuts?.botChallengesCollapsed || 0,
    jsonTablePackedTokens: result.optimized.cuts?.jsonTablePackedTokens || 0,
    systemDedupTokens: result.optimized.cuts?.systemDedupTokens || 0,
    narrationTrimmedTokens: result.optimized.cuts?.narrationTrimmedTokens || 0,
    prefixAnatomy: result.optimized.prefixAnatomy || null,
    cacheSkipReason: result.optimized.cacheSkipReason || "",
    cacheWriteTokens: parsed.cacheWrite || 0,
    savings: requestSavings(config, {
      provider: result.provider,
      requestedModel: result.requestedModel,
      offloaded: result.offloaded,
      rawTokens: result.optimized.rawTokens,
      forwardedTokens: result.optimized.forwardedTokens,
      completionTokens: parsed.completion,
      costUsd,
      billed,
    }),
    cacheReadSavingsUsd: roi.cacheReadSavingsUsd,
    cacheWritePremiumUsd: roi.cacheWritePremiumUsd,
    netCacheRoiUsd: roi.netCacheRoiUsd,
    nearCliff: cliff.nearCliff,
    costUsd,
    costSource,
    generationId: parsed.id || "",
    shadowUsd,
    shadowBasis: shadow.basis,
    agent: result.agent,
    profile: result.profileName,
    provider: result.provider.id,
    model: result.provider.model,
    promptTokens: billed.promptTokens,
    completionTokens: parsed.completion,
    skipReasons: result.skipReasons,
    failovers: result.failovers,
    route: result.route,
    outputStyle: result.outputStyle || "off",
    routingMode: result.routingMode || "",
    routeType: result.routeType || "",
  });
  maybeReconcileOpenRouterCost({ config, provider: result.provider, usage: parsed, generationId: parsed.id || "" });
  if (log) {
    log({
      agent: result.agent,
      profileName: result.profileName,
      provider: result.provider,
      usage: parsed,
      optimized: result.optimized,
      costUsd,
      shadowUsd,
      route: result.route,
    });
  }
  return { usage: parsed, costUsd, costSource, shadowUsd };
}

export { sseToOpenAIResponse, parseUsage };
