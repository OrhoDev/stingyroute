import { cloneJson, sortKeysDeep } from "../optimizer.js";
import { joinUrl, requestUpstream, readStream, splitSseBlocks, isOpenRouterUrl } from "./http.js";

const THOUGHT_SIGNATURE_LIMIT = 2000;
const THOUGHT_SIGNATURE_TTL_MS = 60 * 60 * 1000;
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const thoughtSignatures = new Map();

export function resetThoughtSignatures() {
  thoughtSignatures.clear();
}

function pruneThoughtSignatures(now = Date.now()) {
  for (const [id, entry] of thoughtSignatures) {
    if (!entry || now - (entry.at || 0) > THOUGHT_SIGNATURE_TTL_MS) thoughtSignatures.delete(id);
  }
  while (thoughtSignatures.size > THOUGHT_SIGNATURE_LIMIT) {
    const oldest = thoughtSignatures.keys().next().value;
    thoughtSignatures.delete(oldest);
  }
}

export function lookupThoughtSignature(id) {
  if (!id) return undefined;
  pruneThoughtSignatures();
  if (!thoughtSignatures.has(id)) return undefined;
  return thoughtSignatures.get(id)?.value;
}

function rememberThoughtSignature(id, value) {
  if (!id) return;
  pruneThoughtSignatures();
  if (!thoughtSignatures.has(id) && thoughtSignatures.size >= THOUGHT_SIGNATURE_LIMIT) {
    const oldest = thoughtSignatures.keys().next().value;
    thoughtSignatures.delete(oldest);
  }
  thoughtSignatures.delete(id);
  thoughtSignatures.set(id, { value, at: Date.now() });
}

export function isGeminiProvider(provider) {
  if (!provider) return false;
  if (provider.dialect === "gemini") return true;
  const model = String(provider.model || "");
  const base = String(provider.baseUrl || "");
  return /gemini/i.test(model) && /googleapis\.com|generativelanguage\.googleapis\.com/i.test(base);
}

export function extractThoughtSignature(call) {
  const google = call?.extra_content?.google || {};
  const value = google.thought_signature || call?.thoughtSignature || call?.thought_signature || "";
  return typeof value === "string" ? value : "";
}

export function captureThoughtSignatures(toolCalls) {
  const calls = survivingToolCalls(toolCalls);
  if (!calls.length) return;
  const firstSig = extractThoughtSignature(calls[0]);
  if (firstSig && calls[0]?.id) rememberThoughtSignature(calls[0].id, firstSig);
  for (let i = 1; i < calls.length; i += 1) {
    const call = calls[i];
    if (!call?.id) continue;
    const sig = extractThoughtSignature(call);
    rememberThoughtSignature(call.id, sig || null);
  }
}

export function captureThoughtSignaturesFromResponse(response, provider) {
  if (!response || typeof response !== "object") return;
  if (provider && !isGeminiProvider(provider)) return;
  const message = response?.choices?.[0]?.message || response?.choices?.[0]?.delta || response;
  const calls = message?.tool_calls;
  if (Array.isArray(calls) && calls.length) captureThoughtSignatures(calls);
}

function injectThoughtSignature(call, signature) {
  const source = call && typeof call === "object" ? call : {};
  return {
    ...source,
    extra_content: {
      ...(source.extra_content || {}),
      google: {
        ...((source.extra_content || {}).google || {}),
        thought_signature: signature,
      },
    },
  };
}

function survivingToolCalls(toolCalls) {
  return Array.isArray(toolCalls) ? toolCalls.filter((call) => call && typeof call === "object") : [];
}

function stripThoughtSignatureFields(call) {
  if (!call || typeof call !== "object") return call;
  if (call.extra_content == null && call.thoughtSignature == null && call.thought_signature == null) return call;
  const copy = { ...call };
  delete copy.extra_content;
  delete copy.thoughtSignature;
  delete copy.thought_signature;
  return copy;
}

export function applyThoughtSignatures(body, provider) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;
  const gemini = isGeminiProvider(provider);
  body.messages = body.messages.map((msg) => {
    if (!Array.isArray(msg?.tool_calls) || !msg.tool_calls.length) return msg;
    const toolCalls = survivingToolCalls(msg.tool_calls);
    return {
      ...msg,
      tool_calls: toolCalls.map((call, index) => {
        if (!gemini) return stripThoughtSignatureFields(call);
        const provided = extractThoughtSignature(call);
        if (provided) {
          if (call?.extra_content?.google?.thought_signature) return call;
          return injectThoughtSignature(call, provided);
        }
        const cached = lookupThoughtSignature(call?.id);
        if (typeof cached === "string" && cached) return injectThoughtSignature(call, cached);
        if (cached === null) return call;
        // Cold-cache miss: Gemini only requires a signature on the first parallel call.
        if (index === 0) return injectThoughtSignature(call, SKIP_THOUGHT_SIGNATURE);
        return call;
      }),
    };
  });
  return body;
}

export function isThoughtSignatureError(status, text) {
  return Number(status) === 400 && /thought[_ ]signature/i.test(String(text || ""));
}

const SCHEMA_NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

function stripSchemaKeys(value) {
  if (Array.isArray(value)) return value.map(stripSchemaKeys);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    // Schema keywords are stripped only on schema objects. Name maps such as
    // `properties` keep user parameter names even when they are literally
    // "strict" or "additionalProperties".
    if (key === "$schema" || key === "strict" || key === "additionalProperties") continue;
    if (SCHEMA_NAME_MAPS.has(key) && child && typeof child === "object" && !Array.isArray(child)) {
      const mapped = {};
      for (const [name, schema] of Object.entries(child)) mapped[name] = stripSchemaKeys(schema);
      out[key] = mapped;
    } else {
      out[key] = stripSchemaKeys(child);
    }
  }
  return out;
}

function stripNamedFields(body, fields) {
  const next = cloneJson(body && typeof body === "object" ? body : {});
  if (!next || typeof next !== "object") return {};
  for (const field of fields || []) {
    if (field === "messages[].name" && Array.isArray(next.messages)) {
      next.messages = next.messages.map((msg) => {
        const copy = { ...msg };
        delete copy.name;
        return copy;
      });
    } else if (!field.includes(".")) {
      delete next[field];
    }
  }
  if ((fields || []).some((f) => f === "n" || f === "logprobs" || f === "logit_bias" || f === "top_logprobs" || f === "messages[].name")) {
    if (next.n !== undefined) next.n = 1;
  }
  if ((fields || []).length && next.n != null && next.n !== 1) next.n = 1;
  return next;
}

function mergeSystemIntoUser(messages) {
  if (!Array.isArray(messages)) return messages;
  const systems = [];
  const rest = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") systems.push(msg);
    else rest.push(msg);
  }
  if (!systems.length) return messages;
  const systemText = systems
    .map((msg) => (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)))
    .join("\n\n");
  const firstUser = rest.findIndex((msg) => msg.role === "user");
  if (firstUser === -1) return [{ role: "user", content: systemText }, ...rest];
  const user = { ...rest[firstUser] };
  if (typeof user.content === "string" || user.content == null) {
    user.content = `${systemText}\n\n${user.content || ""}`.trim();
  } else if (Array.isArray(user.content)) {
    user.content = [{ type: "text", text: systemText }, ...user.content];
  }
  rest[firstUser] = user;
  return rest;
}

const FREE_ROUTING_FIELDS = ["models", "route", "plugins", "provider", "transforms", "web_search_options"];
// OpenRouter provider preferences that only narrow where a request may go.
const NARROWING_PROVIDER_KEYS = ["data_collection", "zdr", "only", "ignore", "order", "allow_fallbacks", "require_parameters", "quantizations", "max_price", "enforce_distillable_text"];

function stripPaidRouting(next, provider) {
  const preferences = next.provider;
  for (const field of FREE_ROUTING_FIELDS) delete next[field];
  if (isOpenRouterUrl(provider.baseUrl) && preferences && typeof preferences === "object") {
    const kept = Object.fromEntries(Object.entries(preferences).filter(([key]) => NARROWING_PROVIDER_KEYS.includes(key)));
    if (Object.keys(kept).length) next.provider = kept;
  }
  // Server tools (openrouter:web_search and friends) are billed per use.
  if (Array.isArray(next.tools)) {
    const tools = next.tools.filter((tool) => !String(tool?.type || "").startsWith("openrouter:"));
    if (tools.length !== next.tools.length) {
      if (tools.length) next.tools = tools;
      else delete next.tools;
      if (!tools.length || String(next.tool_choice?.type || "").startsWith("openrouter:")) delete next.tool_choice;
    }
  }
}

export function prepareOpenAIBody(body, provider, profile) {
  const safeProvider = provider && typeof provider === "object" ? provider : {};
  const safeBody = body && typeof body === "object" ? body : {};
  let next = stripNamedFields(safeBody, safeProvider.stripFields || []);
  if (safeProvider.isFree === true) stripPaidRouting(next, safeProvider);
  if (!isOpenRouterUrl(safeProvider.baseUrl)) {
    delete next.reasoning;
    delete next.usage;
  }
  if ((safeProvider.stripFields || []).includes("messages[].name") || (safeProvider.stripFields || []).length) {
    if (safeBody.n !== undefined || next.n !== undefined) next.n = 1;
  }
  if (safeProvider.maxOutputTokens) {
    if (next.max_tokens != null) next.max_tokens = Math.min(Number(next.max_tokens), safeProvider.maxOutputTokens);
    if (next.max_completion_tokens != null) {
      next.max_completion_tokens = Math.min(Number(next.max_completion_tokens), safeProvider.maxOutputTokens);
    }
    if (next.max_tokens == null && next.max_completion_tokens == null) next.max_tokens = safeProvider.maxOutputTokens;
  }
  if (safeProvider.supportsSystemRole === false) next.messages = mergeSystemIntoUser(next.messages);
  if (safeProvider.stripStrictSchema) {
    if (Array.isArray(next.tools)) {
      next.tools = next.tools.map((tool) => {
        const copy = cloneJson(tool);
        if (copy.function?.parameters) copy.function.parameters = stripSchemaKeys(copy.function.parameters);
        if (copy.function) delete copy.function.strict;
        delete copy.strict;
        return copy;
      });
    }
    if (next.response_format) next.response_format = stripSchemaKeys(next.response_format);
  }
  if (profile?.defaultReasoningEffort && next.reasoning_effort == null) {
    next.reasoning_effort = profile.defaultReasoningEffort;
  }
  next.model = safeProvider.model;
  delete next.thinking;
  delete next.output_config;
  if (Array.isArray(next.messages)) {
    next.messages = next.messages.map((msg) => {
      if (!msg || (msg.is_error == null && msg.thinking_blocks == null)) return msg;
      const copy = { ...msg };
      delete copy.is_error;
      delete copy.thinking_blocks;
      return copy;
    });
  }
  next = { ...next, ...(safeProvider.extraBody || {}) };
  if ((safeProvider.stripFields || []).length) next = stripNamedFields(next, safeProvider.stripFields);
  next = applyThoughtSignatures(next, safeProvider);
  if (next.stream && safeProvider.supportsStreamOptions && !next.stream_options) {
    next.stream_options = { include_usage: true };
  }
  return next;
}

export function openaiHeaders(provider, apiKey) {
  const safeProvider = provider && typeof provider === "object" ? provider : {};
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey || ""}`,
    ...(safeProvider.extraHeaders || {}),
  };
}

export async function callOpenAI(provider, body, { apiKey, timeoutMs, stream, signal } = {}) {
  if (!provider || typeof provider !== "object") {
    return { status: 502, headers: {}, text: "missing provider", json: null };
  }
  const url = joinUrl(provider.baseUrl, "chat/completions");
  const headers = openaiHeaders(provider, apiKey);
  const { res } = await requestUpstream({ url, headers, body, timeoutMs, signal });
  if (!stream) {
    const text = await readStream(res);
    return { status: res.statusCode, headers: res.headers, text, json: safeJson(text) };
  }
  return { status: res.statusCode, headers: res.headers, stream: res };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function choiceSawToolCalls(choice, streaming) {
  if (streaming) return Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length > 0;
  return Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length > 0;
}

export function normalizeOpenAIJson(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.choices)) return json;
  for (const choice of json.choices) {
    if (choiceSawToolCalls(choice, false) && choice.finish_reason === "stop") {
      choice.finish_reason = "tool_calls";
    }
  }
  return json;
}

export function normalizeOpenAISse(text) {
  const seenTools = new Map();
  const source = String(text || "");
  const blocks = splitSseBlocks(source);
  const out = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split(/\r?\n/);
    const dataLines = [];
    const other = [];
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      else if (line) other.push(line);
    }
    const data = dataLines.join("\n");
    if (!data || data === "[DONE]") {
      out.push(block);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      out.push(block);
      continue;
    }
    let changed = false;
    for (const choice of parsed.choices || []) {
      const index = choice.index ?? 0;
      if (choiceSawToolCalls(choice, true)) seenTools.set(index, true);
      if (seenTools.get(index) && choice.finish_reason === "stop") {
        choice.finish_reason = "tool_calls";
        changed = true;
      }
    }
    if (!changed) {
      out.push(block);
      continue;
    }
    out.push([...other, `data: ${JSON.stringify(parsed)}`].join("\n"));
  }
  const joined = out.join("\n\n");
  return source.endsWith("\n") ? `${joined}\n` : joined;
}

function finiteNonNeg(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function truthyByok(value) {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

export function parseUsage(usage = {}) {
  if (!usage || typeof usage !== "object") usage = {};
  const prompt = finiteNonNeg(usage.prompt_tokens || usage.input_tokens || usage.prompt || 0);
  const completion = finiteNonNeg(usage.completion_tokens || usage.output_tokens || usage.completion || 0);
  const cached = finiteNonNeg(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens ??
      usage.cached ??
      0,
  );
  const cacheWrite = finiteNonNeg(usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? usage.cacheWrite ?? 0);
  let promptIncludesCached = true;
  if (usage.promptIncludesCached === false || usage.anthropic_usage) promptIncludesCached = false;
  else if (usage.promptIncludesCached === true) promptIncludesCached = true;
  else if (usage.cache_read_input_tokens != null && usage.prompt_tokens == null && usage.input_tokens != null) promptIncludesCached = false;
  const parsed = { prompt, completion, cached, cacheWrite, promptIncludesCached };
  // The part of cacheWrite with the 1h TTL, which costs more.
  const hour = finiteNonNeg(usage.cache_creation?.ephemeral_1h_input_tokens);
  if (hour) parsed.cacheWrite1h = Math.min(hour, cacheWrite);
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) parsed.cost = usage.cost;
  if (truthyByok(usage.is_byok) || truthyByok(usage.isByok)) parsed.is_byok = true;
  if (typeof usage.id === "string" && usage.id) parsed.id = usage.id;
  return parsed;
}

export { sortKeysDeep };
