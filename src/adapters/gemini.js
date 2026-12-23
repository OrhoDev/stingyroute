import crypto from "node:crypto";
import { cloneJson } from "../optimizer.js";
import { joinUrl, requestUpstream, readStream } from "./http.js";
import { applyThoughtSignatures, extractThoughtSignature } from "./openai.js";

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

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.text || "").filter(Boolean).join("\n");
}

function partsFromContent(content) {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: "" }];
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") parts.push({ text: part });
    else if (part?.type === "text" || part?.text) parts.push({ text: part.text || "" });
    else if (part?.type === "image_url" || part?.image_url) {
      const url = part.image_url?.url || part.image_url || "";
      const match = /^data:([^;]+);base64,(.+)$/.exec(url);
      if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
    }
  }
  return parts.length ? parts : [{ text: "" }];
}

export function openaiToGemini(body, provider) {
  const prepared = applyThoughtSignatures(cloneJson(body || {}), { ...provider, dialect: provider?.dialect || "gemini" });
  if (Array.isArray(prepared.messages)) {
    prepared.messages = prepared.messages.map((msg) => {
      if (!msg || msg.is_error == null) return msg;
      const copy = { ...msg };
      delete copy.is_error;
      return copy;
    });
  }
  const contents = [];
  const systemParts = [];
  const messages = Array.isArray(prepared.messages) ? prepared.messages : [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = textOf(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: msg.name || msg.tool_call_id || "tool",
              response: tryParse(msg.content),
            },
          },
        ],
      });
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const parts = msg.tool_calls.map((call) => {
        const part = {
          functionCall: {
            name: call.function?.name,
            args: tryParse(call.function?.arguments),
            id: call.id,
          },
        };
        const signature = extractThoughtSignature(call);
        if (signature) part.thoughtSignature = signature;
        return part;
      });
      contents.push({ role: "model", parts });
      continue;
    }
    contents.push({
      role: msg.role === "assistant" ? "model" : "user",
      parts: partsFromContent(msg.content),
    });
  }

  const payload = { contents };
  if (systemParts.length) payload.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  if (Array.isArray(prepared.tools) && prepared.tools.length) {
    payload.tools = [
      {
        functionDeclarations: prepared.tools.map((tool) => {
          const fn = tool.function || tool;
          let parameters = cloneJson(fn.parameters || { type: "object", properties: {} });
          if (provider.stripStrictSchema) parameters = stripSchemaKeys(parameters);
          return { name: fn.name, description: fn.description || "", parameters };
        }),
      },
    ];
  }
  const generationConfig = {};
  if (prepared.max_tokens || prepared.max_completion_tokens || provider.maxOutputTokens) {
    generationConfig.maxOutputTokens = Math.min(
      Number(prepared.max_tokens || prepared.max_completion_tokens || provider.maxOutputTokens),
      provider.maxOutputTokens || Number.POSITIVE_INFINITY,
    );
  }
  if (prepared.temperature != null) generationConfig.temperature = prepared.temperature;
  if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig;
  return { ...payload, ...(provider.extraBody || {}) };
}

function tryParse(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(String(value || "{}"));
  } catch {
    return { result: String(value || "") };
  }
}

export function geminiToOpenAI(gemini, model) {
  const candidate = gemini?.candidates?.[0] || {};
  const parts = candidate.content?.parts || [];
  const toolCalls = [];
  const texts = [];
  for (const part of parts) {
    if (part.text) texts.push(part.text);
    if (part.functionCall) {
      const call = {
        id: part.functionCall.id || `call_${crypto.randomUUID()}`,
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      };
      if (part.thoughtSignature) {
        call.thoughtSignature = part.thoughtSignature;
        call.extra_content = { google: { thought_signature: part.thoughtSignature } };
      }
      toolCalls.push(call);
    }
  }
  const usageMeta = gemini?.usageMetadata || {};
  const prompt = Number(usageMeta.promptTokenCount || 0);
  const completion = Number(usageMeta.candidatesTokenCount || 0);
  const cached = Number(usageMeta.cachedContentTokenCount || 0);
  const message = { role: "assistant", content: texts.join("") || null };
  if (toolCalls.length) {
    message.tool_calls = toolCalls;
    message.content = texts.join("") || null;
  }
  return {
    id: gemini?.responseId || "chatcmpl-gemini",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length ? "tool_calls" : candidate.finishReason === "MAX_TOKENS" ? "length" : "stop",
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: cached },
    },
  };
}

export function geminiChunkToOpenAI(chunk, model, state) {
  const openai = geminiToOpenAI(chunk, model);
  const choice = openai.choices[0];
  const delta = { role: "assistant" };
  if (choice.message.tool_calls) {
    if (!state.toolCount) state.toolCount = 0;
    delta.tool_calls = choice.message.tool_calls.map((call) => {
      const indexed = { ...call, index: state.toolCount };
      state.toolCount += 1;
      return indexed;
    });
    state.sawToolCalls = true;
  }
  if (choice.message.content) delta.content = choice.message.content;
  const done = Boolean(chunk?.candidates?.[0]?.finishReason);
  state.usage = openai.usage;
  return {
    id: openai.id,
    object: "chat.completion.chunk",
    created: openai.created,
    model,
    choices: [{ index: 0, delta, finish_reason: done ? (state.sawToolCalls ? "tool_calls" : choice.finish_reason) : null }],
    usage: done ? openai.usage : undefined,
  };
}

export async function callGemini(provider, body, { apiKey, timeoutMs, stream, signal }) {
  const payload = openaiToGemini(body, provider);
  const method = stream ? "streamGenerateContent" : "generateContent";
  const suffix = `models/${encodeURIComponent(provider.model)}:${method}${stream ? "?alt=sse" : ""}`;
  const url = joinUrl(provider.baseUrl, suffix);
  const headers = {
    "content-type": "application/json",
    "x-goog-api-key": apiKey,
    ...(provider.extraHeaders || {}),
  };
  const { res } = await requestUpstream({ url, headers, body: payload, timeoutMs, signal });
  if (!stream) {
    const text = await readStream(res);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.statusCode, headers: res.headers, text, json };
  }
  return { status: res.statusCode, headers: res.headers, stream: res };
}
