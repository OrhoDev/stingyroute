import { joinUrl, requestUpstream, readStream } from "./http.js";

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.text || "").filter(Boolean).join("\n");
}

function toAnthropicContent(content) {
  if (typeof content === "string" || content == null) return content || "";
  if (!Array.isArray(content)) return String(content);
  return content.map((part) => {
    if (part?.type === "text") {
      const block = { type: "text", text: part.text || "" };
      if (part.cache_control) block.cache_control = part.cache_control;
      return block;
    }
    if (part?.type === "image_url" || part?.image_url) {
      const url = part.image_url?.url || part.image_url || "";
      const match = /^data:([^;]+);base64,(.+)$/.exec(url);
      if (match) return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
      if (/^https?:\/\//i.test(url)) return { type: "image", source: { type: "url", url } };
    }
    return { type: "text", text: part?.text || "" };
  }).filter((block) => block.type !== "text" || block.text);
}

function cacheControlOf(msg) {
  if (msg?.cache_control) return msg.cache_control;
  if (Array.isArray(msg?.content)) {
    const marked = msg.content.find((part) => part?.cache_control);
    if (marked) return marked.cache_control;
  }
  return null;
}

function applyCacheControl(content, cacheControl) {
  if (!cacheControl) return content;
  if (typeof content === "string") return content ? [{ type: "text", text: content, cache_control: cacheControl }] : content;
  if (Array.isArray(content) && content.length) {
    const last = content[content.length - 1];
    if (!last.cache_control) content[content.length - 1] = { ...last, cache_control: cacheControl };
  }
  return content;
}

function isAnthropicBlock(part) {
  if (!part || typeof part !== "object") return false;
  if (part.type === "image_url" || part.image_url) return false;
  return part.type === "text" || part.type === "image" || part.type === "tool_result" || part.type === "tool_use";
}

function asContentBlocks(content) {
  if (Array.isArray(content) && content.length && content.every(isAnthropicBlock)) return content;
  const converted = toAnthropicContent(content);
  if (Array.isArray(converted)) return converted;
  if (converted == null || converted === "") return [];
  return [{ type: "text", text: String(converted) }];
}

function toolResultContent(content) {
  if (typeof content === "string" || content == null) return content || "";
  if (!Array.isArray(content)) return String(content);
  const hasImage = content.some((part) => part?.type === "image_url" || part?.image_url || part?.type === "image");
  if (!hasImage) return textOf(content);
  const blocks = toAnthropicContent(content);
  return Array.isArray(blocks) ? blocks : [];
}

function toToolResult(msg) {
  const block = {
    type: "tool_result",
    tool_use_id: msg.tool_call_id,
    content: toolResultContent(msg.content),
  };
  if (msg.is_error) block.is_error = true;
  const cacheControl = cacheControlOf(msg);
  if (cacheControl) block.cache_control = cacheControl;
  return block;
}

function pushMessage(messages, message) {
  const last = messages[messages.length - 1];
  if (message.role === "user" && last?.role === "user") {
    last.content = [...asContentBlocks(last.content), ...asContentBlocks(message.content)];
    return;
  }
  messages.push(message);
}

function skipEmpty(sourceMessages, index) {
  while (index < sourceMessages.length && (!sourceMessages[index] || typeof sourceMessages[index] !== "object")) index += 1;
  return index;
}

export function openaiToAnthropic(body, provider) {
  body = asObject(body);
  provider = asObject(provider);
  const systemParts = [];
  const messages = [];
  const sourceMessages = Array.isArray(body.messages) ? body.messages : [];
  for (let i = 0; i < sourceMessages.length; i += 1) {
    const msg = sourceMessages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(applyCacheControl(toAnthropicContent(msg.content), msg.cache_control));
      continue;
    }
    if (msg.role === "tool") {
      const blocks = [];
      while (i < sourceMessages.length) {
        i = skipEmpty(sourceMessages, i);
        if (i >= sourceMessages.length || sourceMessages[i].role !== "tool") break;
        blocks.push(toToolResult(sourceMessages[i]));
        i += 1;
      }
      i = skipEmpty(sourceMessages, i);
      if (i < sourceMessages.length && sourceMessages[i].role === "user") {
        blocks.push(...asContentBlocks(applyCacheControl(toAnthropicContent(sourceMessages[i].content), sourceMessages[i].cache_control)));
        i += 1;
      }
      i -= 1;
      pushMessage(messages, { role: "user", content: blocks });
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const content = asContentBlocks(msg.content);
      for (const call of msg.tool_calls) {
        let input = {};
        try {
          input = JSON.parse(call.function?.arguments || "{}");
        } catch {
          input = { raw: call.function?.arguments };
        }
        content.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
      }
      messages.push({ role: "assistant", content });
      continue;
    }
    const role = msg.role === "assistant" ? "assistant" : "user";
    pushMessage(messages, {
      role,
      content: applyCacheControl(toAnthropicContent(msg.content), msg.cache_control),
    });
  }

  const rawMax = body.max_tokens ?? body.max_completion_tokens ?? provider.maxOutputTokens ?? 1024;
  const maxTokens = Number(rawMax);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) throw badRequest("max_tokens must be greater than 0");

  const payload = {
    model: provider.model,
    max_tokens: maxTokens,
    messages,
    stream: Boolean(body.stream),
  };
  if (systemParts.length === 1 && typeof systemParts[0] === "string") payload.system = systemParts[0];
  else if (systemParts.length) payload.system = systemParts.flatMap((part) => (Array.isArray(part) ? part : [{ type: "text", text: String(part) }]));
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools.map((tool) => {
      const fn = tool.function || tool;
      return { name: fn.name, description: fn.description || "", input_schema: fn.parameters || { type: "object", properties: {} } };
    });
  }
  if (body.temperature != null) payload.temperature = body.temperature;
  if (body.top_p != null) payload.top_p = body.top_p;
  if (body.stop != null) payload.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.tool_choice === "auto" || body.tool_choice?.type === "auto") payload.tool_choice = { type: "auto" };
  else if (body.tool_choice === "required" || body.tool_choice?.type === "any") payload.tool_choice = { type: "any" };
  else if (body.tool_choice === "none" || body.tool_choice?.type === "none") payload.tool_choice = { type: "none" };
  else if (body.tool_choice?.function?.name) payload.tool_choice = { type: "tool", name: body.tool_choice.function.name };
  else if (body.tool_choice?.type === "tool" && body.tool_choice.name) payload.tool_choice = { type: "tool", name: body.tool_choice.name };
  if (body.parallel_tool_calls === false) {
    payload.tool_choice = { ...(payload.tool_choice || { type: "auto" }), disable_parallel_tool_use: true };
  }
  return { ...payload, ...(provider.extraBody || {}) };
}

export function anthropicToOpenAI(anthropic, model) {
  const toolCalls = [];
  const texts = [];
  for (const block of anthropic?.content || []) {
    if (block.type === "text") texts.push(block.text || "");
    if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: JSON.stringify(block.input || {}) },
      });
    }
  }
  const usage = anthropic?.usage || {};
  const prompt = Number(usage.input_tokens || 0);
  const completion = Number(usage.output_tokens || 0);
  const cached = Number(usage.cache_read_input_tokens || 0);
  const cacheWrite = Number(usage.cache_creation_input_tokens || 0);
  const message = { role: "assistant", content: texts.join("") || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: anthropic?.id || "chatcmpl-anthropic",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          anthropic?.stop_reason === "tool_use" || toolCalls.length
            ? "tool_calls"
            : anthropic?.stop_reason === "max_tokens"
              ? "length"
              : "stop",
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: cached },
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: cacheWrite,
      anthropic_usage: true,
    },
  };
}

export async function callAnthropic(provider, body, { apiKey, timeoutMs, stream, signal }) {
  const payload = openaiToAnthropic(body, provider);
  const url = joinUrl(provider.baseUrl, /\/v1$/i.test(String(provider.baseUrl || "")) ? "messages" : "v1/messages");
  const headers = {
    "content-type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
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

export function anthropicSseToOpenAIChunks(event, model, state) {
  if (!event || typeof event !== "object") return null;
  state = state && typeof state === "object" ? state : {};
  if (event.type === "message_start") {
    state.id = event.message?.id;
    state.usage = {
      prompt_tokens: event.message?.usage?.input_tokens || 0,
      completion_tokens: 0,
      cached: event.message?.usage?.cache_read_input_tokens || 0,
      cacheWrite: event.message?.usage?.cache_creation_input_tokens || 0,
      anthropic_usage: true,
    };
    return {
      id: state.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    };
  }
  if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
    if (!state.tools) state.tools = [];
    const index = state.tools.length;
    state.tools.push({ id: event.content_block.id, name: event.content_block.name, arguments: "", blockIndex: event.index });
    state.tool = state.tools[index];
    state.toolIndex = index;
    return {
      id: state.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index, id: state.tool.id, type: "function", function: { name: state.tool.name, arguments: "" } }],
          },
          finish_reason: null,
        },
      ],
    };
  }
  if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
    return {
      id: state.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: { content: event.delta.text || "" }, finish_reason: null }],
    };
  }
  if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
    const tool = (state.tools || []).find((item) => item.blockIndex === event.index) || state.tool;
    const index = tool && state.tools ? state.tools.indexOf(tool) : 0;
    if (tool) tool.arguments += event.delta.partial_json || "";
    return {
      id: state.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: index < 0 ? 0 : index, function: { arguments: event.delta.partial_json || "" } }] },
          finish_reason: null,
        },
      ],
    };
  }
  if (event.type === "message_delta") {
    if (event.usage?.input_tokens != null) state.usage.prompt_tokens = event.usage.input_tokens;
    if (event.usage?.cache_read_input_tokens != null) state.usage.cached = event.usage.cache_read_input_tokens;
    if (event.usage?.cache_creation_input_tokens != null) state.usage.cacheWrite = event.usage.cache_creation_input_tokens;
    state.usage.completion_tokens = event.usage?.output_tokens || state.usage.completion_tokens;
    const reason = event.delta?.stop_reason === "tool_use" ? "tool_calls" : event.delta?.stop_reason === "max_tokens" ? "length" : "stop";
    return {
      id: state.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: reason }],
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
  }
  return null;
}
