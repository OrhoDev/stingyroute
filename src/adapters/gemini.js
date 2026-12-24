import crypto from "node:crypto";
import { cloneJson } from "../optimizer.js";
import { joinUrl, requestUpstream, readStream, splitSseBlocks } from "./http.js";
import { applyThoughtSignatures, extractThoughtSignature, captureThoughtSignaturesFromResponse } from "./openai.js";

const SCHEMA_NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const CONTENT_FILTER_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST"]);
const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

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

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.text || "").filter(Boolean).join("\n");
}

function mimeTypeFromUrl(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const dot = pathname.lastIndexOf(".");
    if (dot >= 0) {
      const mime = IMAGE_MIME_BY_EXT[pathname.slice(dot)];
      if (mime) return mime;
    }
  } catch {
    // Fall through to a default image type when the URL cannot be parsed.
  }
  return "image/jpeg";
}

function imagePartFromUrl(url) {
  const value = String(url || "");
  const match = /^data:([^;]+);base64,(.+)$/.exec(value);
  if (match) return { inlineData: { mimeType: match[1], data: match[2] } };
  if (/^https?:\/\//i.test(value)) {
    return { fileData: { fileUri: value, mimeType: mimeTypeFromUrl(value) } };
  }
  throw Object.assign(new Error(`unsupported image_url: ${value || "(empty)"}`), { status: 400 });
}

function partsFromContent(content) {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: "" }];
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") parts.push({ text: part });
    else if (part?.type === "image_url" || part?.image_url) {
      const url = part.image_url?.url || part.image_url || "";
      parts.push(imagePartFromUrl(url));
    } else if (part?.type === "text" || part?.text) parts.push({ text: part.text || "" });
  }
  return parts.length ? parts : [{ text: "" }];
}

function isMediaPart(part) {
  return Boolean(part?.text || part?.inlineData || part?.fileData);
}

function mapToolChoice(toolChoice) {
  if (toolChoice == null || toolChoice === "") return null;
  if (toolChoice === "auto") return { functionCallingConfig: { mode: "AUTO" } };
  if (toolChoice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (toolChoice === "required") return { functionCallingConfig: { mode: "ANY" } };
  const name = toolChoice?.function?.name || toolChoice?.name;
  if (typeof name === "string" && name) {
    return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
  }
  return null;
}

function mapFinishReason(reason, hasToolCalls) {
  if (hasToolCalls) return "tool_calls";
  if (reason === "MAX_TOKENS") return "length";
  if (CONTENT_FILTER_REASONS.has(reason)) return "content_filter";
  return "stop";
}

function parseSseEvents(text) {
  return splitSseBlocks(text)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\r?\n/);
      let event = "message";
      const data = [];
      for (const line of lines) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      return { event, data: data.join("\n") };
    });
}

export function openaiToGemini(body, provider) {
  const safeProvider = provider && typeof provider === "object" ? provider : {};
  const source = body && typeof body === "object" ? body : {};
  const prepared = applyThoughtSignatures(cloneJson(source), { ...safeProvider, dialect: safeProvider.dialect || "gemini" }) || {};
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
  const callNames = new Map();
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system" || msg.role === "developer") {
      const text = textOf(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === "tool") {
      // Gemini wants the function name and an object response, and parallel results in one turn.
      // Multipart tool results keep image parts beside functionResponse instead of collapsing through textOf.
      const converted = toolContentParts(msg.content);
      const part = {
        functionResponse: {
          name: callNames.get(msg.tool_call_id) || msg.name || msg.tool_call_id || "tool",
          response: converted.response,
        },
      };
      pushTurn(contents, "user", [part, ...converted.media]);
      continue;
    }
    const toolCalls = survivingToolCalls(msg.tool_calls);
    if (msg.role === "assistant" && toolCalls.length) {
      for (const call of toolCalls) {
        if (call.id && call.function?.name) callNames.set(call.id, call.function.name);
      }
      const textParts = msg.content == null || msg.content === "" ? [] : partsFromContent(msg.content).filter(isMediaPart);
      const parts = toolCalls.map((call) => {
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
      pushTurn(contents, "model", [...textParts, ...parts]);
      continue;
    }
    const role = msg.role === "assistant" ? "model" : "user";
    pushTurn(contents, role, partsFromContent(msg.content));
  }

  const payload = { contents };
  if (systemParts.length) payload.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  if (Array.isArray(prepared.tools) && prepared.tools.length) {
    payload.tools = [
      {
        functionDeclarations: prepared.tools.map((tool) => {
          const fn = tool.function || tool;
          let parameters = cloneJson(fn.parameters || { type: "object", properties: {} });
          if (safeProvider.stripStrictSchema) parameters = stripSchemaKeys(parameters);
          return { name: fn.name, description: fn.description || "", parameters };
        }),
      },
    ];
  }
  const toolConfig = mapToolChoice(prepared.tool_choice);
  if (toolConfig) payload.toolConfig = toolConfig;
  const generationConfig = {};
  if (prepared.max_tokens || prepared.max_completion_tokens || safeProvider.maxOutputTokens) {
    generationConfig.maxOutputTokens = Math.min(
      Number(prepared.max_tokens || prepared.max_completion_tokens || safeProvider.maxOutputTokens),
      safeProvider.maxOutputTokens || Number.POSITIVE_INFINITY,
    );
  }
  if (prepared.temperature != null) generationConfig.temperature = prepared.temperature;
  if (prepared.top_p != null) generationConfig.topP = prepared.top_p;
  if (prepared.stop != null) generationConfig.stopSequences = Array.isArray(prepared.stop) ? prepared.stop : [prepared.stop];
  if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig;
  return { ...payload, ...(safeProvider.extraBody || {}) };
}

function tryParse(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(String(value || "{}"));
  } catch {
    return { result: String(value || "") };
  }
}

function responseObject(content) {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : part?.text || "")).filter(Boolean).join("\n") : textOf(content);
  let parsed;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    return { result: text || "" };
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: parsed };
}

function toolContentParts(content) {
  if (!Array.isArray(content)) return { response: responseObject(content), media: [] };
  const media = [];
  const texts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      if (part) texts.push(part);
      continue;
    }
    if (part.type === "image_url" || part.image_url) {
      const url = part.image_url?.url || part.image_url || "";
      media.push(imagePartFromUrl(url));
      continue;
    }
    if (part.text) texts.push(part.text);
  }
  return { response: responseObject(texts.join("\n")), media };
}

function survivingToolCalls(toolCalls) {
  return Array.isArray(toolCalls) ? toolCalls.filter((call) => call && typeof call === "object") : [];
}

function pushTurn(contents, role, parts) {
  const nextParts = Array.isArray(parts) && parts.length ? parts : [{ text: "" }];
  const last = contents[contents.length - 1];
  if (last?.role === role) last.parts.push(...nextParts);
  else contents.push({ role, parts: [...nextParts] });
}

export function geminiToOpenAI(gemini, model) {
  const candidate = gemini?.candidates?.[0] || {};
  const parts = candidate.content?.parts || [];
  const toolCalls = [];
  const texts = [];
  for (const part of parts) {
    if (!part || part.thought === true) continue;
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
  const prompt = Number(usageMeta.promptTokenCount || 0) + Number(usageMeta.toolUsePromptTokenCount || 0);
  const completion = Number(usageMeta.candidatesTokenCount || 0) + Number(usageMeta.thoughtsTokenCount || 0);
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
        finish_reason: mapFinishReason(candidate.finishReason, toolCalls.length > 0),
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
  const streamState = state && typeof state === "object" ? state : {};
  const openai = geminiToOpenAI(chunk, model);
  const choice = openai.choices[0];
  const delta = { role: "assistant" };
  if (choice.message.tool_calls) {
    if (!streamState.toolCount) streamState.toolCount = 0;
    delta.tool_calls = choice.message.tool_calls.map((call) => {
      const indexed = { ...call, index: streamState.toolCount };
      streamState.toolCount += 1;
      return indexed;
    });
    streamState.sawToolCalls = true;
  }
  if (choice.message.content) delta.content = choice.message.content;
  const done = Boolean(chunk?.candidates?.[0]?.finishReason);
  streamState.usage = openai.usage;
  return {
    id: openai.id,
    object: "chat.completion.chunk",
    created: openai.created,
    model,
    choices: [{ index: 0, delta, finish_reason: done ? (streamState.sawToolCalls ? "tool_calls" : choice.finish_reason) : null }],
    usage: done ? openai.usage : undefined,
  };
}

// Convert a native Gemini SSE stream once. Callers must reuse `chunks` for the
// client and `assembled` for accounting so generated tool_call ids and thought
// signatures stay identical, including unsigned parallel siblings recorded as null.
export function convertGeminiSseOnce(sseText, model, provider) {
  const events = parseSseEvents(sseText);
  const state = {};
  const chunks = [];
  const toolCalls = [];
  let last = null;
  let content = "";
  for (const event of events) {
    if (!event.data || event.data === "[DONE]") {
      chunks.push(event.data === "[DONE]" ? { done: true } : null);
      continue;
    }
    try {
      last = JSON.parse(event.data);
      const chunk = geminiChunkToOpenAI(last, model, state);
      if (chunk.choices[0].delta.content) content += chunk.choices[0].delta.content;
      if (chunk.choices[0].delta.tool_calls) toolCalls.push(...chunk.choices[0].delta.tool_calls);
      chunks.push({ chunk });
    } catch {
      chunks.push(null);
    }
  }
  const assembled = geminiToOpenAI(last || {}, model);
  if (content) assembled.choices[0].message.content = content;
  if (toolCalls.length) {
    assembled.choices[0].message.tool_calls = toolCalls.map((call) => {
      const copy = { ...call };
      delete copy.index;
      return copy;
    });
    assembled.choices[0].finish_reason = "tool_calls";
  }
  const captureProvider = provider && typeof provider === "object" ? provider : { dialect: "gemini" };
  captureThoughtSignaturesFromResponse(assembled, captureProvider.dialect ? captureProvider : { ...captureProvider, dialect: "gemini" });
  return { chunks, assembled };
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
