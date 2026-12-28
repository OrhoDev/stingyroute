import { isOpenRouterUrl, joinUrl, requestUpstream, readStream } from "./http.js";
import { toolReferenceText } from "./anthropic-front.js";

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

function attachCacheControl(block, cacheControl) {
  if (!cacheControl || !block || block.cache_control) return block;
  return { ...block, cache_control: cacheControl };
}

function imageBlockFromUrl(url, cacheControl) {
  const value = String(url || "");
  const match = /^data:([^;]+);base64,(.+)$/.exec(value);
  let block;
  if (match) block = { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
  else if (/^https?:\/\//i.test(value)) block = { type: "image", source: { type: "url", url: value } };
  else throw badRequest(`unsupported image_url: ${value || "(empty)"}`);
  if (cacheControl) block.cache_control = cacheControl;
  return block;
}

function anthropicToolInput(args) {
  if (args && typeof args === "object" && !Array.isArray(args)) return args;
  if (args != null && typeof args !== "string") return null;
  try {
    const parsed = JSON.parse(args || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function toAnthropicContent(content) {
  if (typeof content === "string" || content == null) return content || "";
  if (!Array.isArray(content)) return String(content);
  const blocks = [];
  let pendingCache = null;
  let sawCache = false;
  const pushBlock = (block, cacheControl) => {
    blocks.push(attachCacheControl(block, cacheControl || pendingCache));
    pendingCache = null;
  };
  const keepEmptyMark = (cacheControl) => {
    if (!cacheControl) return;
    sawCache = true;
    if (blocks.length) blocks[blocks.length - 1] = attachCacheControl(blocks[blocks.length - 1], cacheControl);
    else pendingCache = pendingCache || cacheControl;
  };
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      if (!part) continue;
      pushBlock({ type: "text", text: part });
      continue;
    }
    if (part.cache_control) sawCache = true;
    if (part.type === "image_url" || part.image_url) {
      const url = part.image_url?.url || part.image_url || "";
      pushBlock(imageBlockFromUrl(url, part.cache_control), part.cache_control);
      continue;
    }
    if (part.type === "thinking" || part.type === "redacted_thinking") {
      pushBlock({ ...part }, part.cache_control);
      continue;
    }
    if (part.type === "image" && part.source) {
      const block = { ...part };
      if (part.cache_control) block.cache_control = part.cache_control;
      pushBlock(block, part.cache_control);
      continue;
    }
    const text = part.text || "";
    if (!text) {
      keepEmptyMark(part.cache_control);
      continue;
    }
    const block = { type: "text", text };
    if (part.cache_control) block.cache_control = part.cache_control;
    pushBlock(block, part.cache_control);
  }
  if (pendingCache) {
    if (blocks.length) blocks[blocks.length - 1] = attachCacheControl(blocks[blocks.length - 1], pendingCache);
    else throw badRequest("cache_control requires a surviving content block");
  } else if (!blocks.length && sawCache) {
    throw badRequest("cache_control requires a surviving content block");
  }
  return blocks;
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
    return content;
  }
  if (Array.isArray(content) && !content.length) throw badRequest("cache_control requires a surviving content block");
  return content;
}

function requireContent(content) {
  if (Array.isArray(content) && content.length === 0) return "";
  return content;
}

function isAnthropicBlock(part) {
  if (!part || typeof part !== "object") return false;
  if (part.type === "image_url" || part.image_url) return false;
  return part.type === "text" || part.type === "image" || part.type === "tool_result" || part.type === "tool_use" || part.type === "thinking" || part.type === "redacted_thinking";
}

function withThinkingBlocks(msg, content) {
  const blocks = Array.isArray(msg?.thinking_blocks) ? msg.thinking_blocks.filter((part) => part?.type === "thinking" || part?.type === "redacted_thinking") : [];
  const rest = asContentBlocks(content);
  return blocks.length ? [...blocks, ...rest] : rest;
}

function asContentBlocks(content) {
  if (Array.isArray(content) && content.length && content.every(isAnthropicBlock)) return content;
  const converted = toAnthropicContent(content);
  if (Array.isArray(converted)) return converted;
  if (converted == null || converted === "") return [];
  return [{ type: "text", text: String(converted) }];
}

// `toolNames` are the tools being sent. Anthropic rejects a reference to any other tool, such as one a profile excludes.
function toolResultContent(content, toolNames) {
  if (typeof content === "string" || content == null) return content || "";
  if (!Array.isArray(content)) return String(content);
  if (content.some((part) => part?.type === "tool_reference")) {
    // A cache marker moves to the tool_result, see toToolResult.
    return content.flatMap((part) => {
      if (part?.type !== "tool_reference") return toAnthropicContent([part]);
      return toolNames.has(part.tool_name) ? [{ type: "tool_reference", tool_name: part.tool_name }] : [toolReferenceText({ tool_name: part.tool_name })];
    });
  }
  const hasImage = content.some((part) => part?.type === "image_url" || part?.image_url || part?.type === "image");
  if (!hasImage) return textOf(content);
  const blocks = toAnthropicContent(content);
  if (Array.isArray(blocks) && !blocks.length) return "";
  return Array.isArray(blocks) ? blocks : [];
}

function survivingToolCalls(toolCalls) {
  return Array.isArray(toolCalls) ? toolCalls.filter((call) => call && typeof call === "object") : [];
}

function toToolResult(msg, toolNames) {
  const block = {
    type: "tool_result",
    tool_use_id: msg.tool_call_id,
    content: toolResultContent(msg.content, toolNames),
  };
  if (msg.is_error) block.is_error = true;
  const cacheControl = cacheControlOf(msg);
  if (cacheControl) block.cache_control = cacheControl;
  return block;
}

function pushMessage(messages, message) {
  const last = messages[messages.length - 1];
  if (message.role === "user" && last?.role === "user") {
    last.content = requireContent([...asContentBlocks(last.content), ...asContentBlocks(message.content)]);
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
  const toolNames = new Set((Array.isArray(body.tools) ? body.tools : []).map((tool) => (tool?.function || tool)?.name));
  for (let i = 0; i < sourceMessages.length; i += 1) {
    const msg = sourceMessages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(requireContent(applyCacheControl(toAnthropicContent(msg.content), msg.cache_control)));
      continue;
    }
    if (msg.role === "tool") {
      const blocks = [];
      while (i < sourceMessages.length) {
        i = skipEmpty(sourceMessages, i);
        if (i >= sourceMessages.length || sourceMessages[i].role !== "tool") break;
        blocks.push(toToolResult(sourceMessages[i], toolNames));
        i += 1;
      }
      i = skipEmpty(sourceMessages, i);
      if (i < sourceMessages.length && sourceMessages[i].role === "user") {
        blocks.push(...asContentBlocks(applyCacheControl(toAnthropicContent(sourceMessages[i].content), sourceMessages[i].cache_control)));
        i += 1;
      }
      i -= 1;
      pushMessage(messages, { role: "user", content: requireContent(blocks) });
      continue;
    }
    const toolCalls = survivingToolCalls(msg.tool_calls);
    if (msg.role === "assistant" && toolCalls.length) {
      const content = withThinkingBlocks(msg, msg.content);
      for (const call of toolCalls) {
        const input = anthropicToolInput(call.function?.arguments);
        if (!input) continue;
        content.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
      }
      messages.push({ role: "assistant", content: requireContent(content) });
      continue;
    }
    const role = msg.role === "assistant" ? "assistant" : "user";
    const content = applyCacheControl(toAnthropicContent(msg.content), msg.cache_control);
    pushMessage(messages, {
      role,
      content: requireContent(role === "assistant" ? withThinkingBlocks(msg, content) : content),
    });
  }

  const rawMax = body.max_tokens ?? body.max_completion_tokens ?? provider.maxOutputTokens ?? 1024;
  let maxTokens = Number(rawMax);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) throw badRequest("max_tokens must be greater than 0");
  if (provider.maxOutputTokens != null && provider.maxOutputTokens !== "") {
    const cap = Number(provider.maxOutputTokens);
    if (Number.isFinite(cap) && cap > 0) maxTokens = Math.min(maxTokens, cap);
  }

  const payload = {
    model: provider.model,
    max_tokens: maxTokens,
    messages,
    stream: Boolean(body.stream),
  };
  if (systemParts.length === 1 && typeof systemParts[0] === "string") payload.system = systemParts[0];
  else if (systemParts.length) payload.system = systemParts.flatMap((part) => (Array.isArray(part) ? part : [{ type: "text", text: String(part) }]));
  if (Array.isArray(body.tools) && body.tools.length) {
    // Anthropic rejects a request whose tools are all deferred.
    const canDefer = body.tools.some((tool) => tool.defer_loading !== true);
    payload.tools = body.tools.map((tool) => {
      const fn = tool.function || tool;
      const block = { name: fn.name, description: fn.description || "", input_schema: fn.parameters || { type: "object", properties: {} } };
      // A deferred tool cannot carry a cache marker.
      if (canDefer && tool.defer_loading === true) return { ...block, defer_loading: true };
      return tool.cache_control ? { ...block, cache_control: tool.cache_control } : block;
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
  if (body.thinking && typeof body.thinking === "object") payload.thinking = body.thinking;
  if (body.output_config && typeof body.output_config === "object") payload.output_config = body.output_config;
  if (body.cache_control) payload.cache_control = body.cache_control;
  for (const message of payload.messages) {
    if (message) message.content = requireContent(message.content);
  }
  return { ...payload, ...(provider.extraBody || {}) };
}

export function anthropicToOpenAI(anthropic, model) {
  const toolCalls = [];
  const texts = [];
  const thinking = [];
  for (const block of anthropic?.content || []) {
    if (block.type === "thinking" || block.type === "redacted_thinking") thinking.push({ ...block });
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
  if (thinking.length) message.thinking_blocks = thinking;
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
          toolCalls.length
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
      ...(usage.cache_creation ? { cache_creation: usage.cache_creation } : {}),
      ...billedCost(usage),
      anthropic_usage: true,
    },
  };
}

// OpenRouter adds what it charged.
function billedCost(usage) {
  return typeof usage?.cost === "number" ? { cost: usage.cost, ...(usage.is_byok != null ? { is_byok: usage.is_byok } : {}) } : {};
}

// A rebuilt body gets only the beta values whose fields survive that. The agent's own body gets all of them.
const TOOL_SEARCH_BETA = /^(?:advanced-tool-use|tool-search)/;

function betaHeader(clientBeta, payload, extraHeaders, native = false) {
  const usesToolSearch = payload.tools?.some((tool) => tool?.defer_loading === true)
    || payload.messages?.some((msg) => Array.isArray(msg?.content) && msg.content.some((block) => block?.type === "tool_result" && Array.isArray(block.content) && block.content.some((part) => part?.type === "tool_reference")));
  if (!usesToolSearch && !native) return {};
  const wanted = String(clientBeta || "").split(",").map((value) => value.trim()).filter((value) => (native ? value && !value.startsWith("oauth-") : TOOL_SEARCH_BETA.test(value)));
  if (!wanted.length) return {};
  const name = Object.keys(extraHeaders).find((key) => key.toLowerCase() === "anthropic-beta") || "anthropic-beta";
  const own = String(extraHeaders[name] || "").split(",").map((value) => value.trim()).filter(Boolean);
  return { [name]: [...new Set([...own, ...wanted])].join(",") };
}

export async function callAnthropic(provider, body, { apiKey, timeoutMs, stream, signal, prepare, beta, native, version }) {
  const built = native || openaiToAnthropic(body, provider);
  const payload = prepare ? prepare(built) : built;
  const url = joinUrl(provider.baseUrl, /\/v1$/i.test(String(provider.baseUrl || "")) ? "messages" : "v1/messages");
  const headers = {
    "content-type": "application/json",
    ...(isOpenRouterUrl(provider.baseUrl) ? { authorization: `Bearer ${apiKey}` } : { "x-api-key": apiKey }),
    "anthropic-version": (native && version) || "2023-06-01",
    ...(provider.extraHeaders || {}),
    ...betaHeader(beta, payload, provider.extraHeaders || {}, Boolean(native)),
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
    return { status: res.statusCode, headers: res.headers, text, json, sent: { url, headers, payload } };
  }
  return { status: res.statusCode, headers: res.headers, stream: res, sent: { url, headers, payload } };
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
      cache_creation: event.message?.usage?.cache_creation,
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
    if (!state.usage || typeof state.usage !== "object") {
      state.usage = {
        prompt_tokens: 0,
        completion_tokens: 0,
        cached: 0,
        cacheWrite: 0,
        anthropic_usage: true,
      };
    }
    if (event.usage?.input_tokens != null) state.usage.prompt_tokens = event.usage.input_tokens;
    if (event.usage?.cache_read_input_tokens != null) state.usage.cached = event.usage.cache_read_input_tokens;
    if (event.usage?.cache_creation_input_tokens != null) state.usage.cacheWrite = event.usage.cache_creation_input_tokens;
    if (event.usage?.cache_creation != null) state.usage.cache_creation = event.usage.cache_creation;
    state.usage.completion_tokens = event.usage?.output_tokens || state.usage.completion_tokens;
    state.usage.billed = billedCost(event.usage);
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
        ...(state.usage.cache_creation ? { cache_creation: state.usage.cache_creation } : {}),
        ...state.usage.billed,
        anthropic_usage: true,
      },
    };
  }
  return null;
}
