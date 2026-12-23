import { resolveApiKey, providerById } from "./config.js";
import { missingFilteredTool } from "./prefix-diet.js";
import {
  loadState,
  quotaBucket,
  calibrationFactor,
  updateCalibration,
  estimateInputTokens,
  recordRequestStart,
  setCooldown,
  paidSpendToday,
  recordCompletion,
  recordBudgetCap,
} from "./state.js";
import { optimizeRequest, optimizeRequestAsync, detectCapabilities } from "./optimizer.js";
import { DESCRIBE_PROMPT, rawVisionRequested } from "./image-cache.js";
import { maybeReconcileOpenRouterCost } from "./reconcile.js";
import { callOpenAI, prepareOpenAIBody, parseUsage, captureThoughtSignaturesFromResponse, isThoughtSignatureError, normalizeOpenAIJson } from "./adapters/openai.js";
import { callGemini, geminiToOpenAI, geminiChunkToOpenAI } from "./adapters/gemini.js";
import { callAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "./adapters/anthropic-up.js";
import {
  readStream,
  parseRetryAfter,
  looksLikeDailyQuota,
  isCapabilityRejection,
} from "./adapters/http.js";

export function resolveProfile(config, body, headers = {}) {
  const headerProfile = headers["x-stingy-profile"];
  if (headerProfile && Object.hasOwn(config.profiles, headerProfile)) return { name: headerProfile, profile: config.profiles[headerProfile] };
  if (body?.model && Object.hasOwn(config.profiles, body.model)) return { name: body.model, profile: config.profiles[body.model] };
  return { name: "auto", profile: config.profiles.auto };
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

export function billedUsageParts(usage = {}) {
  const cached = usage.cached || 0;
  const cacheWrite = usage.cacheWrite || 0;
  const prompt = usage.prompt || 0;
  const uncached = usage.promptIncludesCached === false ? prompt : Math.max(0, prompt - cached);
  const promptTokens = usage.promptIncludesCached === false ? uncached + cached + cacheWrite : prompt;
  return { uncached, cached, cacheWrite, completion: usage.completion || 0, promptTokens };
}

export function cacheRoi(provider, usage) {
  const inputRate = provider.inputCostPer1M || 0;
  const cachedReadRate = provider.cachedInputCostPer1M ?? inputRate * (provider.cacheReadMultiplier ?? 0.1);
  const writeRate = inputRate * (provider.cacheWriteMultiplier ?? 1.25);
  const cachedTokens = usage.cached || 0;
  const cacheWriteTokens = usage.cacheWrite || 0;
  const cacheReadSavingsUsd = (cachedTokens * (inputRate - cachedReadRate)) / 1_000_000;
  const cacheWritePremiumUsd = (cacheWriteTokens * (writeRate - inputRate)) / 1_000_000;
  return {
    cacheReadSavingsUsd,
    cacheWritePremiumUsd,
    netCacheRoiUsd: cacheReadSavingsUsd - cacheWritePremiumUsd,
  };
}

export function worstCaseInputCost(provider, inputTokens) {
  const cliff = cliffMultipliers(provider, inputTokens);
  return ((inputTokens || 0) * (provider.inputCostPer1M || 0) * cliff.input) / 1_000_000;
}

export function estimateTokenCost(provider, usage) {
  const parts = billedUsageParts(usage);
  const cliff = cliffMultipliers(provider, (usage.promptIncludesCached === false ? parts.uncached + parts.cached + parts.cacheWrite : usage.prompt) || 0);
  const inputRate = (provider.inputCostPer1M || 0) * cliff.input;
  const cachedRate = (provider.cachedInputCostPer1M ?? provider.inputCostPer1M ?? 0) * cliff.input;
  const writeRate = inputRate * (provider.cacheWriteMultiplier ?? 1.25);
  const outputRate = (provider.outputCostPer1M || 0) * cliff.output;
  return (parts.uncached * inputRate + parts.cached * cachedRate + parts.cacheWrite * writeRate + parts.completion * outputRate) / 1_000_000;
}

export function resolveCost(provider, usage = {}) {
  const reported = usage?.cost;
  const byok = usage?.is_byok === true || usage?.isByok === true;
  if (!byok && typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    return { costUsd: reported, costSource: "reported" };
  }
  return { costUsd: estimateTokenCost(provider, usage), costSource: "estimated" };
}

export function computeCost(provider, usage) {
  return resolveCost(provider, usage).costUsd;
}

export function computeShadow(runtime, rawTokens, outputTokens) {
  return ((rawTokens || 0) * (runtime.shadowBillInputPer1M || 0) + (outputTokens || 0) * (runtime.shadowBillOutputPer1M || 0)) / 1_000_000;
}

function quotaKey(provider) {
  return provider.quotaGroup || provider.id;
}

function sidecarVisionPending(profile, headers = {}) {
  return (profile?.visionOffload || "off") === "sidecar" && !rawVisionRequested(headers);
}

export function effectiveRoutingMode(config, profile, headers = {}) {
  const headerFreeOnly = String(headers?.["x-stingy-free-only"] || "") === "1" || Boolean(config?.runtime?.freeOnly);
  const globalMode = config?.settings?.globalFreeTierMode || "profile";
  const profileMode = profile?.routingMode || "free-first";
  const sidecar = String(headers?.["x-stingy-sidecar"] || "") === "1";
  if (headerFreeOnly || globalMode === "free-only" || profileMode === "free-only") return "free-only";
  if (sidecar && config?.settings?.allowFreeVisionSidecar !== false) return "free-first";
  if (sidecar && config?.settings?.allowFreeVisionSidecar === false) return "paid-only";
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

export function skipReason(provider, ctx) {
  if (!provider || provider.enabled === false) return "disabled";
  if (!resolveApiKey(provider)) return "missing-key";
  if ((ctx.routingMode === "free-only" || ctx.freeOnly) && provider.isFree !== true) return "free_only";
  if (ctx.routingMode === "paid-only" && provider.isFree === true) return "paid_only_mode";
  if (ctx.profile.requireVision && !provider.supportsVision) return "vision";
  if (ctx.hasImages && !provider.supportsVision && !sidecarVisionPending(ctx.profile, ctx.headers)) return "vision";
  if (ctx.hasTools && !provider.supportsTools) return "tools";
  if (ctx.profile.excludeTrainingFree && provider.isFree && provider.mayLogOrTrain) return "training";
  if (provider.maxBodyBytes && ctx.bodyBytes > provider.maxBodyBytes) return "max-body";
  const state = ctx.state;
  const key = quotaKey(provider);
  const bucket = quotaBucket(state, key, provider.resetUtcHour ?? 0, ctx.now);
  if (bucket.cooldownUntil && bucket.cooldownUntil > ctx.now) return "cooldown";
  if (provider.rpmLimit && bucket.rpm.length >= provider.rpmLimit) return "rpm";
  const tpmUsed = bucket.tpm.reduce((sum, e) => sum + e.n, 0);
  if (provider.tpmLimit && tpmUsed + ctx.estimatedTokens > provider.tpmLimit) return "tpm";
  if (provider.rpdLimit && bucket.rpd >= provider.rpdLimit) return "rpd";
  if (provider.tpdLimit && bucket.tpd + ctx.estimatedTokens > provider.tpdLimit) return "tpd";
  if (!provider.isFree) {
    const budget = ctx.profile.dailyBudgetUsd ?? ctx.config.runtime.dailyBudgetDefault;
    if (paidSpendToday(state, ctx.agent, ctx.profileName) >= budget) return "budget";
    const cap = ctx.profile.maxRequestCostUsd ?? ctx.config.settings?.maxRequestCostUsd;
    if (cap != null && cap !== "" && worstCaseInputCost(provider, ctx.estimatedTokens) > Number(cap)) return "max-request-cost";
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

export function selectCandidates(config, body, profile, profileName, agent, state, now = Date.now(), headers = {}) {
  const caps = detectCapabilities(body);
  const selected = [];
  const skipped = [];
  const routingMode = effectiveRoutingMode(config, profile, headers);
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
      ...caps,
    };
    const reason = skipReason(provider, ctx);
    if (reason) skipped.push({ id, reason });
    else selected.push(provider);
  }
  return { selected, skipped, caps, estimatedTokens: estimateInputTokens(body, 1), routingMode };
}

function shouldFailover(status, text) {
  if (status >= 200 && status < 300) return false;
  if (status === 400) {
    return isThoughtSignatureError(status, text) || isCapabilityRejection(status, text) || /stream_options/i.test(String(text || ""));
  }
  return true;
}

function applyCooldown(state, provider, settings, status, headers, text) {
  const retry = parseRetryAfter(headers?.["retry-after"]);
  let seconds = retry ?? settings.defaultCooldownSeconds ?? 60;
  if (status === 429 && looksLikeDailyQuota(text)) seconds = settings.dailyQuotaCooldownSeconds ?? 3600;
  setCooldown(state, quotaKey(provider), Date.now() + seconds * 1000, provider.resetUtcHour ?? 0);
}

async function invokeProvider(provider, body, profile, config, stream, signal) {
  const apiKey = resolveApiKey(provider) || "ollama";
  const timeoutMs = config.settings.requestTimeoutMs || 60000;
  if (provider.dialect === "gemini") return callGemini(provider, body, { apiKey, timeoutMs, stream, signal });
  if (provider.dialect === "anthropic") return callAnthropic(provider, body, { apiKey, timeoutMs, stream, signal });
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
  return String(text)
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map(parseSseBlock);
}

function sseToOpenAIResponse(provider, sseText, model) {
  const events = iterateSse(sseText);
  if (provider.dialect === "gemini") {
    let last = null;
    const state = {};
    const toolCalls = [];
    let content = "";
    for (const event of events) {
      if (!event.data || event.data === "[DONE]") continue;
      try {
        last = JSON.parse(event.data);
        const chunk = geminiChunkToOpenAI(last, model, state);
        if (chunk.choices[0].delta.content) content += chunk.choices[0].delta.content;
        if (chunk.choices[0].delta.tool_calls) toolCalls.push(...chunk.choices[0].delta.tool_calls);
      } catch {
        // ignore malformed keepalive
      }
    }
    const openai = geminiToOpenAI(last || {}, model);
    if (content) openai.choices[0].message.content = content;
    if (toolCalls.length) {
      openai.choices[0].message.tool_calls = toolCalls;
      openai.choices[0].finish_reason = "tool_calls";
    }
    captureThoughtSignaturesFromResponse(openai, provider);
    return openai;
  }
  if (provider.dialect === "anthropic") {
    const state = { usage: { prompt_tokens: 0, completion_tokens: 0, cached: 0 } };
    let content = "";
    const tools = [];
    let finish = "stop";
    for (const event of events) {
      if (!event.data) continue;
      try {
        const parsed = JSON.parse(event.data);
        const chunk = anthropicSseToOpenAIChunks(parsed, model, state);
        if (chunk?.choices?.[0]?.delta?.content) content += chunk.choices[0].delta.content;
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
    const message = { role: "assistant", content: content || null };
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

async function describeImageWithSidecar(config, payload, parentHeaders = {}, signal) {
  if (String(parentHeaders["x-stingy-sidecar"] || "") === "1") {
    throw new Error("sidecar recursion blocked");
  }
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
      "x-stingy-agent": "sidecar",
      "x-stingy-sidecar": "1",
      "x-stingy-raw-vision": "1",
      ...(String(parentHeaders["x-stingy-free-only"] || "") === "1" ? { "x-stingy-free-only": "1" } : {}),
    },
    log: null,
    signal,
  });
  if (result.status !== 200) throw new Error("sidecar request failed");
  const description = result.json?.choices?.[0]?.message?.content;
  const text = typeof description === "string" ? description : Array.isArray(description) ? description.map((part) => part?.text || "").join("\n") : "";
  if (!text.trim()) throw new Error("empty sidecar description");
  return { description: text.trim(), sidecarModel: result.provider?.model || profileName };
}

export async function routeChat({ config, body, headers, log, signal }) {
  const state = loadState();
  const sidecar = String(headers?.["x-stingy-sidecar"] || "") === "1";
  const headerFreeOnly = String(headers?.["x-stingy-free-only"] || "") === "1";
  const { name: profileName, profile } = resolveProfile(config, body, headers);
  const agent = resolveAgent(headers);
  const routedConfig = headerFreeOnly ? { ...config, runtime: { ...config.runtime, freeOnly: true } } : config;
  const { selected, skipped, estimatedTokens, routingMode } = selectCandidates(routedConfig, body, profile, profileName, agent, state, Date.now(), headers);
  const freeOnly = routingMode === "free-only";
  if (!selected.length) {
    const budgetHit = skipped.some((s) => s.reason === "budget");
    const costHit = skipped.some((s) => s.reason === "max-request-cost");
    const freeOnlyHit = freeOnly && skipped.some((s) => s.reason === "free_only" || s.reason === "paid");
    const error = {
      status: budgetHit || costHit || freeOnlyHit ? 429 : 503,
      json: {
        error: {
          message: costHit
            ? "max_request_cost_exceeded: uncached worst-case input cost exceeds maxRequestCostUsd and no cheaper provider is available."
            : budgetHit
              ? "Daily paid budget exceeded and no free provider is available."
              : freeOnlyHit
                ? "No free provider is available and paid providers are disabled for this request."
                : "No eligible provider is available for this request.",
          type: costHit ? "max_request_cost_exceeded" : budgetHit ? "budget_exceeded" : freeOnlyHit ? "free_only" : "no_provider",
          skipped,
        },
      },
    };
    if (budgetHit || costHit) {
      recordBudgetCap(state, { agent, profile: profileName, skipReasons: skipped, routingMode });
    }
    error.agent = agent;
    error.profileName = profileName;
    return error;
  }

  const rawEstimate = estimateInputTokens(body, 1);
  let lastError = null;
  const failovers = [];

  for (const provider of selected) {
    let optimized = await optimizeRequestAsync(body, provider, config.settings, profile, {
      ...config.runtime,
      headers,
      sidecar: sidecar,
      skipVisionOffload: sidecar,
      sidecarDescribe: sidecar ? null : (payload) => describeImageWithSidecar(config, payload, { ...headers, "x-stingy-profile": profileName }, signal),
    });
    let pruneRetried = false;
    const retryFullTools = async (calledNames = []) => {
      const pruned = new Set(optimized.dynamicPrunedNames || []);
      if (pruneRetried || !pruned.size) return false;
      if (calledNames.length && !calledNames.some((name) => pruned.has(name))) return false;
      pruneRetried = true;
      optimized = await optimizeRequestAsync(body, provider, config.settings, profile, {
        ...config.runtime,
        headers,
        sidecar: sidecar,
        skipVisionOffload: sidecar,
        skipDynamicPrune: true,
        sidecarDescribe: sidecar ? null : (payload) => describeImageWithSidecar(config, payload, { ...headers, "x-stingy-profile": profileName }, signal),
      });
      return true;
    };
    const recordAttempt = (usage, openai) => {
      const billed = billedUsageParts(usage);
      if (billed.promptTokens) updateCalibration(state, provider.id, estimated, billed.promptTokens);
      const resolved = resolveCost(provider, usage);
      recordCompletion(state, {
        isFree: provider.isFree,
        cachedTokens: usage.cached,
        rawTokens: optimized.rawTokens,
        forwardedTokens: optimized.forwardedTokens,
        costUsd: resolved.costUsd,
        costSource: resolved.costSource,
        generationId: usage.id || openai?.id || "",
        shadowUsd: computeShadow(config.runtime, rawEstimate, usage.completion),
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
      });
      maybeReconcileOpenRouterCost({ config, provider, usage, generationId: usage.id || openai?.id || "" });
      return resolved;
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
    const factor = calibrationFactor(state, provider.id);
    const estimated = estimateInputTokens(optimized.body, factor);
    recordRequestStart(state, quotaKey(provider), provider.resetUtcHour ?? 0, estimated);

    const stream = Boolean(body.stream);
    let result;
    try {
      result = await invokeProvider(provider, optimized.body, profile, config, stream, signal);
    } catch (err) {
      if (signal?.aborted || err?.code === "ABORT_ERR") {
        return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
      }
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
        if (result.status === 429) applyCooldown(state, provider, config.settings, result.status, result.headers, text);
        if (result.status === 400 && /unknown tool|missing tool|tool .* not found|not available/i.test(text) && (await retryFullTools())) {
          if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
            lastError = { status: 503, text: "vision sidecar fallback" };
            failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
            continue;
          }
          try {
            result = await invokeProvider(provider, optimized.body, profile, config, stream, signal);
            if (result.status < 200 || result.status >= 300) text = await readStream(result.stream);
          } catch (err) {
            if (signal?.aborted || err?.code === "ABORT_ERR") {
              return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
            }
            lastError = { status: 502, text: err.message };
            failovers.push({ id: provider.id, reason: "error" });
            continue;
          }
        }
        if (result.status < 200 || result.status >= 300) {
          if (shouldFailover(result.status, text)) {
            lastError = { status: result.status, text };
            failovers.push({ id: provider.id, reason: `http-${result.status}` });
            continue;
          }
          return { status: result.status, json: safeError(text) };
        }
      }
      const contentType = String(result.headers["content-type"] || "");
      let peeked;
      try {
        peeked = await peekStream(result.stream);
      } catch (err) {
        if (signal?.aborted || err?.code === "ABORT_ERR") {
          return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
        }
        lastError = { status: 502, text: err.message };
        failovers.push({ id: provider.id, reason: "error" });
        continue;
      }
      const firstText = peeked.first.done ? "" : Buffer.from(peeked.first.value).toString("utf8");
      if (!/text\/event-stream|json/i.test(contentType) && !/data:/.test(firstText)) {
        lastError = { status: 502, text: "invalid stream" };
        failovers.push({ id: provider.id, reason: "invalid-stream" });
        continue;
      }
      return {
        status: 200,
        stream: true,
        provider,
        profileName,
        agent,
        optimized,
        rawEstimate,
        estimated,
        contentType: "text/event-stream",
        upstream: replayStream(peeked.first, peeked.iterator),
        dialect: provider.dialect,
        convertChunk: (event, sseState) => convertStreamEvent(provider, event, provider.model, sseState),
        skipReasons: skipped,
        failovers,
        route: routePath(profile.waterfall, skipped, failovers, provider.id),
        outputStyle: profile.outputStyle || "off",
        routingMode,
      };
    }

    if (result.status < 200 || result.status >= 300) {
      if (result.status === 429) applyCooldown(state, provider, config.settings, result.status, result.headers, result.text);
      if (result.status === 400 && /unknown tool|missing tool|tool .* not found|not available/i.test(result.text) && (await retryFullTools())) {
        if (bodyStillHasImages(optimized.body) && !provider.supportsVision) {
          lastError = { status: 503, text: "vision sidecar fallback" };
          failovers.push({ id: provider.id, reason: "vision_sidecar_fallback" });
          continue;
        }
        try {
          result = await invokeProvider(provider, optimized.body, profile, config, stream, signal);
        } catch (err) {
          if (signal?.aborted || err?.code === "ABORT_ERR") {
            return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
          }
          lastError = { status: 502, text: err.message };
          failovers.push({ id: provider.id, reason: "error" });
          continue;
        }
      }
      if (result.status < 200 || result.status >= 300) {
        if (shouldFailover(result.status, result.text)) {
          lastError = { status: result.status, text: result.text };
          failovers.push({ id: provider.id, reason: `http-${result.status}` });
          continue;
        }
        return { status: result.status, json: safeError(result.text) };
      }
    }

    if ((provider.dialect === "gemini" || provider.dialect === "anthropic") && (!result.json || typeof result.json !== "object")) {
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
        result = await invokeProvider(provider, optimized.body, profile, config, false, signal);
      } catch (err) {
        if (signal?.aborted || err?.code === "ABORT_ERR") {
          return { status: 499, json: { error: { message: "client closed request", type: "aborted" } } };
        }
        lastError = { status: 502, text: err.message };
        failovers.push({ id: provider.id, reason: "error" });
        continue;
      }
      if ((provider.dialect === "gemini" || provider.dialect === "anthropic") && (!result.json || typeof result.json !== "object")) {
        lastError = { status: 502, text: "invalid json" };
        failovers.push({ id: provider.id, reason: "invalid-json" });
        continue;
      }
      openai = normalizeSuccess(provider, result, provider.model);
    }
    if (openai?.error && !Array.isArray(openai.choices)) {
      lastError = { status: 502, text: openai.error.message || "upstream error" };
      failovers.push({ id: provider.id, reason: "upstream-error" });
      continue;
    }
    if (!openai) {
      lastError = { status: 502, text: "invalid json" };
      failovers.push({ id: provider.id, reason: "invalid-json" });
      continue;
    }
    captureThoughtSignaturesFromResponse(openai, provider);
    const usage = parseUsage(openai.usage || {});
    if (openai.id) usage.id = openai.id;
    const billed = billedUsageParts(usage);
    if (billed.promptTokens) updateCalibration(state, provider.id, estimated, billed.promptTokens);
    const resolved = resolveCost(provider, usage);
    const costUsd = resolved.costUsd;
    const costSource = resolved.costSource;
    const shadowUsd = computeShadow(config.runtime, rawEstimate, usage.completion);
    const roi = cacheRoi(provider, usage);
    const cliff = cliffMultipliers(provider, optimized.forwardedTokens);
    recordCompletion(state, {
      isFree: provider.isFree,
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
      cacheReadSavingsUsd: roi.cacheReadSavingsUsd,
      cacheWritePremiumUsd: roi.cacheWritePremiumUsd,
      netCacheRoiUsd: roi.netCacheRoiUsd,
      nearCliff: cliff.nearCliff,
      costUsd,
      costSource,
      generationId: usage.id || openai.id || "",
      shadowUsd,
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
    return {
      status: 200,
      json: openai,
      provider,
      profileName,
      agent,
      usage,
      costUsd,
      costSource,
      shadowUsd,
      optimized,
    };
  }

  return {
    status: lastError?.status || 502,
    json: {
      error: {
        message: lastError?.text || "All providers failed",
        type: "upstream_error",
        skipped: [...skipped, ...failovers],
      },
    },
    failovers,
    skipReasons: skipped,
  };
}

function convertStreamEvent(provider, event, model, sseState) {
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

function safeError(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: String(text || "upstream error") } };
  }
}

export function finalizeStreamAccounting({ config, result, usage, log }) {
  const state = loadState();
  const parsed = parseUsage(usage || {});
  if (usage?.id) parsed.id = usage.id;
  const billed = billedUsageParts(parsed);
  if (billed.promptTokens) updateCalibration(state, result.provider.id, result.estimated, billed.promptTokens);
  const resolved = resolveCost(result.provider, parsed);
  const costUsd = resolved.costUsd;
  const costSource = resolved.costSource;
  const shadowUsd = computeShadow(config.runtime, result.rawEstimate, parsed.completion);
  const roi = cacheRoi(result.provider, parsed);
  const cliff = cliffMultipliers(result.provider, result.optimized.forwardedTokens);
  recordCompletion(state, {
    isFree: result.provider.isFree,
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
    cacheReadSavingsUsd: roi.cacheReadSavingsUsd,
    cacheWritePremiumUsd: roi.cacheWritePremiumUsd,
    netCacheRoiUsd: roi.netCacheRoiUsd,
    nearCliff: cliff.nearCliff,
    costUsd,
    costSource,
    generationId: parsed.id || "",
    shadowUsd,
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
