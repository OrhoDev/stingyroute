function unsupportedDocument() {
  return Object.assign(new Error("Only plain-text documents are supported. Convert PDFs and other document types to text first."), { status: 400 });
}

function unsupportedImage(part) {
  const kind = part?.source?.type || "unknown";
  return Object.assign(new Error(`Unsupported image source type "${kind}". Use a base64 or URL image source.`), { status: 400 });
}

function asBody(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

// Plain-text documents become text. Anything else is rejected rather than silently dropped.
function documentText(part) {
  const source = part?.source || {};
  const title = part?.title ? `${part.title}\n` : "";
  if (source.type === "text" && typeof source.data === "string") return title + source.data;
  if (source.type === "content") {
    const inner = typeof source.content === "string" ? source.content : (Array.isArray(source.content) ? source.content : []).map((item) => (typeof item === "string" ? item : item?.text || "")).join("\n");
    return title + inner;
  }
  throw unsupportedDocument();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text || "";
      if (part?.type === "document") return documentText(part);
      if (part?.type === "tool_result") return typeof part.content === "string" ? part.content : textOf(part.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function imageUrlPart(part) {
  if (part?.type !== "image") return null;
  if (!part.source) throw unsupportedImage(part);
  let image = null;
  if (part.source.type === "base64" && part.source.data) {
    image = { type: "image_url", image_url: { url: `data:${part.source.media_type || "image/png"};base64,${part.source.data}` } };
  } else if (part.source.type === "url" && part.source.url) {
    image = { type: "image_url", image_url: { url: part.source.url } };
  } else {
    throw unsupportedImage(part);
  }
  if (part.cache_control) image.cache_control = part.cache_control;
  return image;
}

function emptyCacheControl() {
  return Object.assign(new Error("cache_control requires a surviving content block"), { status: 400 });
}

function attachCacheControl(block, cacheControl) {
  if (!cacheControl || !block || block.cache_control) return block;
  return { ...block, cache_control: cacheControl };
}

function dropEmptyTextBlocks(parts) {
  if (!Array.isArray(parts)) return parts;
  const surviving = [];
  let pending = null;
  let sawCache = false;
  for (const part of parts) {
    if (!part) continue;
    if (part.cache_control) sawCache = true;
    if (part.type === "text" && !part.text) {
      if (part.cache_control) {
        if (surviving.length) surviving[surviving.length - 1] = attachCacheControl(surviving[surviving.length - 1], part.cache_control);
        else pending = pending || part.cache_control;
      }
      continue;
    }
    surviving.push(attachCacheControl(part, pending));
    pending = null;
  }
  if (pending) {
    if (surviving.length) surviving[surviving.length - 1] = attachCacheControl(surviving[surviving.length - 1], pending);
    else if (sawCache) throw emptyCacheControl();
  } else if (!surviving.length && sawCache) {
    throw emptyCacheControl();
  }
  return surviving;
}

function toolUseInput(args) {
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

function textPart(part) {
  const block = { type: "text", text: part?.text || "" };
  if (part?.cache_control) block.cache_control = part.cache_control;
  return block;
}

function hasCacheControl(parts) {
  return Array.isArray(parts) && parts.some((part) => part?.cache_control);
}

function userContent(parts) {
  const images = [];
  const texts = [];
  const structured = [];
  let keepArray = hasCacheControl(parts);
  for (const part of parts || []) {
    if (!part) continue;
    if (part?.type === "text") {
      if (part.text) texts.push(part.text);
      structured.push(textPart(part));
      continue;
    }
    if (part?.type === "document") {
      const text = documentText(part);
      if (text) texts.push(text);
      structured.push({ type: "text", text });
      continue;
    }
    const image = imageUrlPart(part);
    if (image) {
      images.push(image);
      structured.push(image);
      keepArray = true;
    }
  }
  if (!keepArray && !images.length) return texts.join("\n");
  const content = dropEmptyTextBlocks(structured);
  return content.length ? content : "";
}

function assistantVisibleContent(parts) {
  const texts = [];
  const structured = [];
  let keepArray = hasCacheControl(parts);
  for (const part of parts || []) {
    if (!part || part.type === "tool_use" || part.type === "tool_result") continue;
    if (part.type === "text") {
      if (part.text) texts.push(part.text);
      structured.push(textPart(part));
      continue;
    }
    if (part.type === "document") {
      const text = documentText(part);
      if (text) texts.push(text);
      structured.push({ type: "text", text });
      continue;
    }
    const image = imageUrlPart(part);
    if (image) {
      structured.push(image);
      keepArray = true;
    }
  }
  if (keepArray) {
    const content = dropEmptyTextBlocks(structured);
    return content.length ? content : null;
  }
  return texts.join("\n") || null;
}

function toolResultContent(result) {
  if (typeof result?.content === "string" || result?.content == null) return result?.content || "";
  if (!Array.isArray(result.content)) return textOf(result.content);
  const mapped = [];
  let multipart = hasCacheControl(result.content);
  for (const part of result.content) {
    if (!part) continue;
    if (typeof part === "string") {
      mapped.push({ type: "text", text: part });
      continue;
    }
    if (part.type === "text") {
      mapped.push(textPart(part));
      continue;
    }
    if (part.type === "document") {
      mapped.push({ type: "text", text: documentText(part) });
      continue;
    }
    if (part.type === "tool_reference") {
      mapped.push({ type: "tool_reference", tool_name: part.tool_name, ...(part.cache_control ? { cache_control: part.cache_control } : {}) });
      multipart = true;
      continue;
    }
    const image = imageUrlPart(part);
    if (image) {
      mapped.push(image);
      multipart = true;
    }
  }
  if (multipart) return dropEmptyTextBlocks(mapped);
  return textOf(result.content);
}

function thinkingBlocksOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part) => part?.type === "thinking" || part?.type === "redacted_thinking")
    .map((part) => ({ ...part }));
}

function withThinking(message, content) {
  const blocks = thinkingBlocksOf(content);
  return blocks.length ? { ...message, thinking_blocks: blocks } : message;
}

function systemContent(system) {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return textOf(system);
  if (!hasCacheControl(system)) return textOf(system);
  return dropEmptyTextBlocks(system.map((part) => {
    if (typeof part === "string") return { type: "text", text: part };
    if (part?.type === "document") {
      const block = { type: "text", text: documentText(part) };
      if (part.cache_control) block.cache_control = part.cache_control;
      return block;
    }
    return textPart(part);
  }));
}

function assistantResponseText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
}

function mapToolChoice(choice) {
  if (!choice || typeof choice !== "object") return choice;
  if (choice.type === "auto") return "auto";
  if (choice.type === "any") return "required";
  if (choice.type === "none") return "none";
  if (choice.type === "tool" && choice.name) return { type: "function", function: { name: choice.name } };
  return choice;
}

export function anthropicRequestToOpenAI(body) {
  body = asBody(body);
  const messages = [];
  if (body.system) {
    messages.push({
      role: "system",
      content: systemContent(body.system),
    });
  }
  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const content = msg.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result" || part?.type === "tool_use")) {
      const toolResults = content.filter((part) => part?.type === "tool_result");
      const toolUses = content.filter((part) => part?.type === "tool_use");
      if (toolUses.length) {
        messages.push(withThinking({
          role: "assistant",
          content: assistantVisibleContent(content),
          tool_calls: toolUses.map((part) => ({
            id: part.id,
            type: "function",
            function: { name: part.name, arguments: JSON.stringify(part.input || {}) },
          })),
        }, content));
      }
      for (const result of toolResults) {
        const toolMessage = {
          role: "tool",
          tool_call_id: result.tool_use_id,
          content: toolResultContent(result),
        };
        if (result.is_error) toolMessage.is_error = true;
        if (result.cache_control) toolMessage.cache_control = result.cache_control;
        messages.push(toolMessage);
      }
      if (!toolUses.length) {
        const follow = userContent(content.filter((part) => part?.type !== "tool_result"));
        if (follow) messages.push({ role: msg.role === "assistant" ? "assistant" : "user", content: follow });
      }
      continue;
    }
    const next = {
      role: msg.role === "assistant" ? "assistant" : "user",
      content: typeof content === "string" ? content : userContent(Array.isArray(content) ? content : []),
    };
    messages.push(next.role === "assistant" ? withThinking(next, content) : next);
  }

  const openai = {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
  };
  if (body.top_p != null) openai.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences)) openai.stop = body.stop_sequences;
  else if (typeof body.stop_sequences === "string") openai.stop = [body.stop_sequences];
  if (body.tool_choice != null) openai.tool_choice = mapToolChoice(body.tool_choice);
  if (body.tool_choice?.disable_parallel_tool_use) openai.parallel_tool_calls = false;
  if (Array.isArray(body.tools) && body.tools.length) {
    openai.tools = body.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        parameters: tool.input_schema || { type: "object", properties: {} },
      },
      ...(tool.cache_control ? { cache_control: tool.cache_control } : {}),
      ...(tool.defer_loading === true ? { defer_loading: true } : {}),
    }));
  }
  if (body.thinking && typeof body.thinking === "object") openai.thinking = body.thinking;
  if (body.output_config && typeof body.output_config === "object") openai.output_config = body.output_config;
  if (body.cache_control) openai.cache_control = body.cache_control;
  return openai;
}

export function toolReferenceText(part) {
  return { type: "text", text: `Tool loaded: ${part.tool_name}`, ...(part.cache_control ? { cache_control: part.cache_control } : {}) };
}

// Tool search is an Anthropic feature. Elsewhere every tool is loaded from the start, and a reference becomes a note.
export function flattenToolSearch(body) {
  const isReference = (part) => part?.type === "tool_reference";
  let next = body;
  if (Array.isArray(body.tools) && body.tools.some((tool) => tool?.defer_loading !== undefined)) {
    next = { ...next, tools: body.tools.map((tool) => {
      if (tool?.defer_loading === undefined) return tool;
      const { defer_loading: _deferred, ...rest } = tool;
      return rest;
    }) };
  }
  if (Array.isArray(body.messages) && body.messages.some((msg) => Array.isArray(msg?.content) && msg.content.some(isReference))) {
    next = { ...next, messages: body.messages.map((msg) => {
      if (!Array.isArray(msg?.content) || !msg.content.some(isReference)) return msg;
      const content = msg.content.map((part) => (isReference(part) ? toolReferenceText(part) : part));
      // Plain text goes out as a string, which every provider accepts in a tool result.
      const plain = content.every((part) => part?.type === "text" && !part.cache_control);
      return { ...msg, content: plain ? content.map((part) => part.text).join("\n") : content };
    }) };
  }
  return next;
}

export function openaiResponseToAnthropic(openai, model) {
  openai = asBody(openai);
  const choice = openai.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  if (Array.isArray(message.thinking_blocks)) {
    for (const block of message.thinking_blocks) {
      if (block?.type === "thinking" || block?.type === "redacted_thinking") content.push({ ...block });
    }
  }
  const text = assistantResponseText(message.content);
  if (text) content.push({ type: "text", text });
  let toolCalls = 0;
  for (const call of message.tool_calls || []) {
    if (!call || typeof call !== "object") continue;
    const input = toolUseInput(call.function?.arguments);
    // Arguments cut off mid-stream must not become a runnable call with empty input.
    if (!input) continue;
    content.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
    toolCalls += 1;
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const usage = openai.usage || {};
  return {
    id: openai.id || "msg_stingy",
    type: "message",
    role: "assistant",
    model: model || openai.model || "stingyroute",
    content,
    stop_reason:
      choice.finish_reason === "content_filter"
        ? "refusal"
        : choice.finish_reason === "length"
          ? "max_tokens"
          : toolCalls
            ? "tool_use"
            : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (usage.prompt_tokens || 0) - (usage.anthropic_usage ? 0 : usage.prompt_tokens_details?.cached_tokens || 0)),
      output_tokens: usage.completion_tokens || 0,
      cache_read_input_tokens: usage.cache_read_input_tokens || usage.prompt_tokens_details?.cached_tokens || 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
    },
  };
}

export function openaiJsonToAnthropicSse(anthropic) {
  anthropic = anthropic && typeof anthropic === "object" ? anthropic : openaiResponseToAnthropic(null);
  const usage = anthropic.usage || {};
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const events = [
    {
      type: "message_start",
      message: {
        ...anthropic,
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: usage.input_tokens || 0,
          output_tokens: 0,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
        },
      },
    },
  ];
  (Array.isArray(anthropic.content) ? anthropic.content : []).forEach((block, index) => {
    if (block.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking || "" } });
      if (block.signature) events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
      events.push({ type: "content_block_stop", index });
    } else if (block.type === "redacted_thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "redacted_thinking", data: block.data || "" } });
      events.push({ type: "content_block_stop", index });
    } else if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text || "" } });
      events.push({ type: "content_block_stop", index });
    } else if (block.type === "tool_use") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input || {}) },
      });
      events.push({ type: "content_block_stop", index });
    }
  });
  events.push({
    type: "message_delta",
    delta: { stop_reason: anthropic.stop_reason, stop_sequence: null },
    usage: {
      output_tokens: usage.output_tokens || 0,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    },
  });
  events.push({ type: "message_stop" });
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
