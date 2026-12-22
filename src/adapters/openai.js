import { cloneJson, sortKeysDeep } from "../optimizer.js";
import { joinUrl, requestUpstream, readStream } from "./http.js";

function stripSchemaKeys(value) {
  if (Array.isArray(value)) return value.map(stripSchemaKeys);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema" || key === "strict" || key === "additionalProperties") continue;
    out[key] = stripSchemaKeys(child);
  }
  return out;
}

function stripNamedFields(body, fields) {
  const next = cloneJson(body);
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

export function prepareOpenAIBody(body, provider, profile) {
  let next = stripNamedFields(body, provider.stripFields || []);
  if ((provider.stripFields || []).includes("messages[].name") || (provider.stripFields || []).length) {
    if (body.n !== undefined || next.n !== undefined) next.n = 1;
  }
  if (provider.maxOutputTokens) {
    if (next.max_tokens != null) next.max_tokens = Math.min(Number(next.max_tokens), provider.maxOutputTokens);
    if (next.max_completion_tokens != null) {
      next.max_completion_tokens = Math.min(Number(next.max_completion_tokens), provider.maxOutputTokens);
    }
    if (next.max_tokens == null && next.max_completion_tokens == null) next.max_tokens = provider.maxOutputTokens;
  }
  if (provider.supportsSystemRole === false) next.messages = mergeSystemIntoUser(next.messages);
  if (provider.stripStrictSchema) {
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
  next.model = provider.model;
  next = { ...next, ...(provider.extraBody || {}) };
  if (next.stream && provider.supportsStreamOptions && !next.stream_options) {
    next.stream_options = { include_usage: true };
  }
  return next;
}

export function openaiHeaders(provider, apiKey) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
    ...(provider.extraHeaders || {}),
  };
}

export async function callOpenAI(provider, body, { apiKey, timeoutMs, stream }) {
  const url = joinUrl(provider.baseUrl, "chat/completions");
  const headers = openaiHeaders(provider, apiKey);
  const { res } = await requestUpstream({ url, headers, body, timeoutMs });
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

export function parseUsage(usage = {}) {
  const prompt = Number(usage.prompt_tokens || usage.input_tokens || usage.prompt || 0);
  const completion = Number(usage.completion_tokens || usage.output_tokens || usage.completion || 0);
  const cached = Number(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens ??
      usage.cached ??
      0,
  );
  return { prompt, completion, cached };
}

export { sortKeysDeep };
