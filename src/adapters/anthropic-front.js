function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text || "";
      if (part?.type === "tool_result") return typeof part.content === "string" ? part.content : textOf(part.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function anthropicRequestToOpenAI(body) {
  const messages = [];
  if (body.system) {
    messages.push({
      role: "system",
      content: typeof body.system === "string" ? body.system : textOf(body.system),
    });
  }
  for (const msg of body.messages || []) {
    const content = msg.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result" || part?.type === "tool_use")) {
      const toolResults = content.filter((part) => part?.type === "tool_result");
      const toolUses = content.filter((part) => part?.type === "tool_use");
      const texts = content.filter((part) => part?.type === "text");
      if (toolUses.length) {
        messages.push({
          role: "assistant",
          content: texts.map((part) => part.text).join("\n") || null,
          tool_calls: toolUses.map((part) => ({
            id: part.id,
            type: "function",
            function: { name: part.name, arguments: JSON.stringify(part.input || {}) },
          })),
        });
      } else if (texts.length) {
        messages.push({ role: msg.role === "assistant" ? "assistant" : "user", content: texts.map((part) => part.text).join("\n") });
      }
      for (const result of toolResults) {
        messages.push({
          role: "tool",
          tool_call_id: result.tool_use_id,
          content: typeof result.content === "string" ? result.content : textOf(result.content),
        });
      }
      continue;
    }
    messages.push({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: typeof content === "string" ? content : textOf(content),
    });
  }

  const openai = {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
  };
  if (Array.isArray(body.tools) && body.tools.length) {
    openai.tools = body.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        parameters: tool.input_schema || { type: "object", properties: {} },
      },
    }));
  }
  return openai;
}

export function openaiResponseToAnthropic(openai, model) {
  const choice = openai?.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  if (message.content) content.push({ type: "text", text: message.content });
  for (const call of message.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(call.function?.arguments || "{}");
    } catch {
      input = {};
    }
    content.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const usage = openai?.usage || {};
  return {
    id: openai?.id || "msg_stingy",
    type: "message",
    role: "assistant",
    model: model || openai?.model || "stingyroute",
    content,
    stop_reason: message.tool_calls?.length || choice.finish_reason === "tool_calls" ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
      cache_read_input_tokens: usage.prompt_tokens_details?.cached_tokens || 0,
    },
  };
}

export function openaiJsonToAnthropicSse(anthropic) {
  const events = [
    {
      type: "message_start",
      message: { ...anthropic, content: [], stop_reason: null, usage: { input_tokens: anthropic.usage.input_tokens, output_tokens: 0 } },
    },
  ];
  anthropic.content.forEach((block, index) => {
    if (block.type === "text") {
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
    usage: { output_tokens: anthropic.usage.output_tokens },
  });
  events.push({ type: "message_stop" });
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

export function openaiChunkToAnthropicEvents(chunk, state) {
  const events = [];
  if (!state.started) {
    state.started = true;
    state.id = chunk.id || "msg_stingy";
    events.push({
      type: "message_start",
      message: {
        id: state.id,
        type: "message",
        role: "assistant",
        model: chunk.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }
  const delta = chunk?.choices?.[0]?.delta || {};
  if (delta.content) {
    if (!state.textStarted) {
      state.textStarted = true;
      events.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    }
    events.push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta.content } });
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) {
      const index = state.textStarted ? 1 : 0;
      if (!state.toolStarted) {
        state.toolStarted = true;
        events.push({
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: call.id || "toolu_1", name: call.function?.name || "", input: {} },
        });
      }
      if (call.function?.arguments) {
        events.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: call.function.arguments },
        });
      }
    }
  }
  const finish = chunk?.choices?.[0]?.finish_reason;
  if (finish) {
    if (state.textStarted) events.push({ type: "content_block_stop", index: 0 });
    if (state.toolStarted) events.push({ type: "content_block_stop", index: state.textStarted ? 1 : 0 });
    events.push({
      type: "message_delta",
      delta: { stop_reason: finish === "tool_calls" || state.toolStarted ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: chunk.usage?.completion_tokens || 0 },
    });
    events.push({ type: "message_stop" });
  }
  return events;
}

export function formatAnthropicSse(events) {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}
