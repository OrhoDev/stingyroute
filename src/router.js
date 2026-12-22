import { apiKeyFor, providerById } from "./config.js";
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
} from "./state.js";
import { optimizeRequest, detectCapabilities } from "./optimizer.js";
import { callOpenAI, prepareOpenAIBody, parseUsage } from "./adapters/openai.js";
import { callGemini, geminiToOpenAI, geminiChunkToOpenAI } from "./adapters/gemini.js";
import { callAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "./adapters/anthropic-up.js";
import {
  readStream,
  parseRetryAfter,
  looksLikeDailyQuota,
  isCapabilityRejection,
  isFailoverStatus,
} from "./adapters/http.js";

export function resolveProfile(config, body, headers = {}) {
  const headerProfile = headers["x-stingy-profile"];
  if (headerProfile && config.profiles[headerProfile]) return { name: headerProfile, profile: config.profiles[headerProfile] };
  if (body?.model && config.profiles[body.model]) return { name: body.model, profile: config.profiles[body.model] };
  return { name: "auto", profile: config.profiles.auto };
}

export function resolveAgent(headers = {}) {
  const named = headers["x-stingy-agent"];
  if (named && String(named).trim()) return String(named).trim();
  return "default";
}

export function computeCost(provider, usage) {
  const cached = usage.cached || 0;
  const uncached = Math.max(0, (usage.prompt || 0) - cached);
  const cachedRate = provider.cachedInputCostPer1M ?? provider.inputCostPer1M ?? 0;
  return (uncached * (provider.inputCostPer1M || 0) + cached * cachedRate + (usage.completion || 0) * (provider.outputCostPer1M || 0)) / 1_000_000;
}

export function computeShadow(runtime, rawTokens, outputTokens) {
  return ((rawTokens || 0) * (runtime.shadowBillInputPer1M || 0) + (outputTokens || 0) * (runtime.shadowBillOutputPer1M || 0)) / 1_000_000;
}

function quotaKey(provider) {
  return provider.quotaGroup || provider.id;
}

export function skipReason(provider, ctx) {
  if (!provider || provider.enabled === false) return "disabled";
  if (!apiKeyFor(provider) && provider.id !== "ollama-local") return "missing-key";
  if (ctx.profile.requireVision && !provider.supportsVision) return "vision";
  if (ctx.hasImages && !provider.supportsVision) return "vision";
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
  }
  return null;
}

export function selectCandidates(config, body, profile, profileName, agent, state, now = Date.now()) {
  const caps = detectCapabilities(body);
  const estimatedTokens = estimateInputTokens(body, 1);
  const bodyBytes = Buffer.byteLength(JSON.stringify(body));
  const ctx = { config, profile, profileName, agent, state, now, estimatedTokens, bodyBytes, ...caps };
  const selected = [];
  const skipped = [];
  for (const id of profile.waterfall) {
    const provider = providerById(config, id);
    const reason = skipReason(provider, ctx);
    if (reason) skipped.push({ id, reason });
    else selected.push(provider);
  }
  return { selected, skipped, caps, estimatedTokens };
}

function applyCooldown(state, provider, settings, status, headers, text) {
  const retry = parseRetryAfter(headers?.["retry-after"]);
  let seconds = retry ?? settings.defaultCooldownSeconds ?? 60;
  if (status === 429 && looksLikeDailyQuota(text)) seconds = settings.dailyQuotaCooldownSeconds ?? 3600;
  setCooldown(state, quotaKey(provider), Date.now() + seconds * 1000, provider.resetUtcHour ?? 0);
}

async function invokeProvider(provider, body, profile, config, stream) {
  const apiKey = apiKeyFor(provider) || "ollama";
  const timeoutMs = config.settings.requestTimeoutMs || 60000;
  if (provider.dialect === "gemini") return callGemini(provider, body, { apiKey, timeoutMs, stream });
  if (provider.dialect === "anthropic") return callAnthropic(provider, body, { apiKey, timeoutMs, stream });
  const prepared = prepareOpenAIBody(body, provider, profile);
  let result = await callOpenAI(provider, prepared, { apiKey, timeoutMs, stream });
  if (stream && result.status === 400 && prepared.stream_options) {
    const retryBody = { ...prepared };
    delete retryBody.stream_options;
    result = await callOpenAI(provider, retryBody, { apiKey, timeoutMs, stream });
  } else if (!stream && result.status === 400 && prepared.stream_options) {
    // non-stream path never sends stream_options
  }
  return result;
}

function normalizeSuccess(provider, result, model) {
  if (provider.dialect === "gemini") return geminiToOpenAI(result.json, model);
  if (provider.dialect === "anthropic") return anthropicToOpenAI(result.json, model);
  return result.json;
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

export async function collectSse(stream) {
  const chunks = [];
  for await (const piece of stream) chunks.push(piece);
  return Buffer.concat(chunks).toString("utf8");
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
    if (toolCalls.length) openai.choices[0].message.tool_calls = toolCalls;
    return openai;
  }
  if (provider.dialect === "anthropic") {
    const state = { usage: { prompt_tokens: 0, completion_tokens: 0, cached: 0 } };
    let content = "";
    const tool = { id: "", name: "", arguments: "" };
    for (const event of events) {
      if (!event.data) continue;
      try {
        const parsed = JSON.parse(event.data);
        const chunk = anthropicSseToOpenAIChunks(parsed, model, state);
        if (chunk?.choices?.[0]?.delta?.content) content += chunk.choices[0].delta.content;
        if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
          tool.id = parsed.content_block.id;
          tool.name = parsed.content_block.name;
        }
        if (parsed.delta?.partial_json) tool.arguments += parsed.delta.partial_json;
      } catch {
        // ignore
      }
    }
    const message = { role: "assistant", content: content || null };
    if (tool.name) {
      message.tool_calls = [{ id: tool.id, type: "function", function: { name: tool.name, arguments: tool.arguments || "{}" } }];
    }
    return {
      id: state.id || "chatcmpl-anthropic",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: tool.name ? "tool_calls" : "stop" }],
      usage: {
        prompt_tokens: state.usage.prompt_tokens,
        completion_tokens: state.usage.completion_tokens,
        total_tokens: state.usage.prompt_tokens + state.usage.completion_tokens,
        prompt_tokens_details: { cached_tokens: state.usage.cached },
      },
    };
  }

  let content = "";
  let toolCalls = [];
  let usage = {};
  let id = "chatcmpl-openai";
  for (const event of events) {
    if (!event.data || event.data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(event.data);
      id = parsed.id || id;
      const delta = parsed.choices?.[0]?.delta || {};
      if (delta.content) content += delta.content;
      if (delta.tool_calls) {
        for (const call of delta.tool_calls) {
          const idx = call.index ?? toolCalls.length;
          if (!toolCalls[idx]) toolCalls[idx] = { id: call.id, type: "function", function: { name: "", arguments: "" } };
          if (call.id) toolCalls[idx].id = call.id;
          if (call.function?.name) toolCalls[idx].function.name = call.function.name;
          if (call.function?.arguments) toolCalls[idx].function.arguments += call.function.arguments;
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
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
    usage,
  };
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

export async function routeChat({ config, body, headers, log }) {
  const state = loadState();
  const { name: profileName, profile } = resolveProfile(config, body, headers);
  const agent = resolveAgent(headers);
  const { selected, skipped, estimatedTokens } = selectCandidates(config, body, profile, profileName, agent, state);
  if (!selected.length) {
    const budgetHit = skipped.some((s) => s.reason === "budget");
    const error = {
      status: budgetHit ? 429 : 503,
      json: {
        error: {
          message: budgetHit
            ? "Daily paid budget exceeded and no free provider is available."
            : "No eligible provider is available for this request.",
          type: budgetHit ? "budget_exceeded" : "no_provider",
          skipped,
        },
      },
    };
    return error;
  }

  const rawEstimate = estimateInputTokens(body, 1);
  let lastError = null;

  for (const provider of selected) {
    const optimized = optimizeRequest(body, provider, config.settings, profile, config.runtime);
    const preparedSize = Buffer.byteLength(JSON.stringify(optimized.body));
    if (provider.maxBodyBytes && preparedSize > provider.maxBodyBytes) {
      lastError = { status: 413, text: "maxBodyBytes exceeded" };
      continue;
    }
    const factor = calibrationFactor(state, provider.id);
    const estimated = estimateInputTokens(optimized.body, factor);
    recordRequestStart(state, quotaKey(provider), provider.resetUtcHour ?? 0, estimated);

    const stream = Boolean(body.stream);
    let result;
    try {
      result = await invokeProvider(provider, optimized.body, profile, config, stream);
    } catch (err) {
      lastError = { status: 502, text: err.message };
      continue;
    }

    if (stream) {
      if (result.status < 200 || result.status >= 300) {
        const text = await readStream(result.stream);
        if (result.status === 429) applyCooldown(state, provider, config.settings, result.status, result.headers, text);
        if (isFailoverStatus(result.status) || isCapabilityRejection(result.status, text) || result.status === 400) {
          lastError = { status: result.status, text };
          if (result.status === 400 && !isCapabilityRejection(result.status, text) && !/stream_options/i.test(text)) {
            return { status: result.status, json: safeError(text) };
          }
          continue;
        }
        return { status: result.status, json: safeError(text) };
      }
      const contentType = String(result.headers["content-type"] || "");
      const peeked = await peekStream(result.stream);
      const firstText = peeked.first.done ? "" : Buffer.from(peeked.first.value).toString("utf8");
      if (!/text\/event-stream|json/i.test(contentType) && !/data:/.test(firstText)) {
        lastError = { status: 502, text: "invalid stream" };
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
      };
    }

    if (result.status < 200 || result.status >= 300) {
      if (result.status === 429) applyCooldown(state, provider, config.settings, result.status, result.headers, result.text);
      if (isFailoverStatus(result.status) || isCapabilityRejection(result.status, result.text)) {
        lastError = { status: result.status, text: result.text };
        continue;
      }
      if (result.status === 400) return { status: 400, json: safeError(result.text) };
      lastError = { status: result.status, text: result.text };
      continue;
    }

    const openai = normalizeSuccess(provider, result, provider.model);
    if (!openai) {
      lastError = { status: 502, text: "invalid json" };
      continue;
    }
    const usage = parseUsage(openai.usage || {});
    if (usage.prompt) updateCalibration(state, provider.id, estimated, usage.prompt);
    const costUsd = computeCost(provider, usage);
    const shadowUsd = computeShadow(config.runtime, rawEstimate, usage.completion);
    recordCompletion(state, {
      isFree: provider.isFree,
      cachedTokens: usage.cached,
      rawTokens: optimized.rawTokens,
      forwardedTokens: optimized.forwardedTokens,
      costUsd,
      shadowUsd,
      agent,
      profile: profileName,
      provider: provider.id,
      model: provider.model,
      promptTokens: usage.prompt,
      completionTokens: usage.completion,
    });
    if (log) {
      log({
        agent,
        profileName,
        provider,
        usage,
        optimized,
        costUsd,
        shadowUsd,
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
      },
    },
  };
}

function convertStreamEvent(provider, event, model, sseState) {
  if (!event.data || event.data === "[DONE]") return event.data === "[DONE]" ? { done: true } : null;
  try {
    const parsed = JSON.parse(event.data);
    if (provider.dialect === "gemini") return { chunk: geminiChunkToOpenAI(parsed, model, sseState) };
    if (provider.dialect === "anthropic") {
      const chunk = anthropicSseToOpenAIChunks(parsed, model, sseState);
      return chunk ? { chunk } : null;
    }
    return { chunk: parsed };
  } catch {
    return null;
  }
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
  if (parsed.prompt) updateCalibration(state, result.provider.id, result.estimated, parsed.prompt);
  const costUsd = computeCost(result.provider, parsed);
  const shadowUsd = computeShadow(config.runtime, result.rawEstimate, parsed.completion);
  recordCompletion(state, {
    isFree: result.provider.isFree,
    cachedTokens: parsed.cached,
    rawTokens: result.optimized.rawTokens,
    forwardedTokens: result.optimized.forwardedTokens,
    costUsd,
    shadowUsd,
    agent: result.agent,
    profile: result.profileName,
    provider: result.provider.id,
    model: result.provider.model,
    promptTokens: parsed.prompt,
    completionTokens: parsed.completion,
  });
  if (log) {
    log({
      agent: result.agent,
      profileName: result.profileName,
      provider: result.provider,
      usage: parsed,
      optimized: result.optimized,
      costUsd,
      shadowUsd,
    });
  }
  return { usage: parsed, costUsd, shadowUsd };
}

export { sseToOpenAIResponse, parseUsage };
