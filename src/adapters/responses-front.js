import crypto from "node:crypto";
import { parseUsage } from "./openai.js";

const HOSTED_TOOL_TYPES = new Set([
  "web_search",
  "web_search_preview",
  "file_search",
  "code_interpreter",
  "image_generation",
]);

// Computer use cannot be expressed in Chat Completions. It only works forwarded to OpenAI's own /v1/responses.
export const COMPUTER_TOOL_TYPES = new Set(["computer", "computer_use_preview", "computer_use"]);
export const COMPUTER_ITEM_TYPES = new Set(["computer_call", "computer_call_output"]);
const NEEDS_NATIVE = "needs a provider that serves OpenAI's /v1/responses natively (api.openai.com, or nativeResponses: true on the provider).";

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function hexId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function asText(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function stringifyArgs(args) {
  if (typeof args === "string") return args;
  if (args == null) return "{}";
  try {
    return JSON.stringify(args);
  } catch {
    return "{}";
  }
}

function stringifyOutput(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((part) => convertContentPart(part)).filter(Boolean);
  if (output == null) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return "";
  }
}

function imageUrlFromPart(part) {
  if (typeof part?.image_url === "string" && part.image_url) return part.image_url;
  if (part?.image_url && typeof part.image_url === "object" && part.image_url.url) return part.image_url.url;
  if (typeof part?.url === "string" && part.url) return part.url;
  return "";
}

function convertContentPart(part) {
  if (typeof part === "string") return part ? { type: "text", text: part } : null;
  if (!part || typeof part !== "object") return null;
  const type = part.type;
  if (type === "input_text" || type === "output_text" || type === "text") {
    return { type: "text", text: asText(part.text) };
  }
  if (type === "input_image" || type === "image_url") {
    const url = imageUrlFromPart(part);
    if (!url) return null;
    const image = { url };
    const detail = part.detail || part.image_url?.detail;
    if (detail) image.detail = detail;
    return { type: "image_url", image_url: image };
  }
  if (type === "refusal") {
    const text = asText(part.refusal || part.text);
    return text ? { type: "text", text } : null;
  }
  if (type === "input_file" || type === "file") {
    if (part.file_url || part.file?.file_url) throw badRequest("input_file file_url is not supported. Send file_id or file_data instead.");
    const fileId = part.file_id || part.file?.file_id;
    const fileData = part.file_data || part.file?.file_data;
    if (!fileId && !fileData) throw badRequest("input_file needs file_id or file_data");
    const file = {};
    if (fileId) file.file_id = fileId;
    if (fileData) file.file_data = fileData;
    const filename = part.filename || part.file?.filename;
    if (filename) file.filename = filename;
    return { type: "file", file };
  }
  return null;
}

function convertMessageContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : asText(content);
  const parts = [];
  for (const part of content) {
    const converted = convertContentPart(part);
    if (!converted) continue;
    parts.push(converted);
  }
  if (!parts.length) return "";
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text).join("");
  return parts;
}

function mapRole(role) {
  if (role === "developer" || role === "system") return "system";
  if (role === "assistant") return "assistant";
  return "user";
}

function isMessageItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "message") return true;
  if (item.type) return false;
  return item.role === "developer" || item.role === "system" || item.role === "user" || item.role === "assistant";
}

function flushAssistantText(messages, pending) {
  if (!pending) return null;
  messages.push({ role: "assistant", content: pending.content });
  return null;
}

function mapTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const mapped = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const type = tool.type || (tool.function || tool.name ? "function" : "");
    if (COMPUTER_TOOL_TYPES.has(type)) throw badRequest(`Tool type "${type}" ${NEEDS_NATIVE}`);
    if (HOSTED_TOOL_TYPES.has(type) || (type && type !== "function")) {
      throw badRequest(`Unsupported tool type "${type || "unknown"}" in stateless /v1/responses mode. Only type "function" tools are allowed.`);
    }
    if (tool.function && typeof tool.function === "object") {
      const next = {
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        },
      };
      if (tool.function.strict !== undefined) next.function.strict = tool.function.strict;
      mapped.push(next);
      continue;
    }
    const next = {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    };
    if (tool.strict !== undefined) next.function.strict = tool.strict;
    mapped.push(next);
  }
  return mapped;
}

function mapToolChoice(choice) {
  if (choice == null) return undefined;
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  if (typeof choice === "object" && (choice.type === "auto" || choice.type === "none" || choice.type === "required") && !choice.name && !choice.function) {
    return choice.type;
  }
  if (typeof choice === "object" && choice.type === "function") {
    const name = choice.name || choice.function?.name;
    if (name) return { type: "function", function: { name } };
  }
  return cloneJson(choice);
}

function isJsonObjectArguments(args) {
  let parsed = args;
  if (typeof args === "string" || args == null) {
    try {
      parsed = JSON.parse(args || "{}");
    } catch {
      return false;
    }
  }
  return Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
}

export function responsesRequestToChat(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Request body must be a JSON object");
  }
  if (body.previous_response_id != null) {
    throw badRequest("StingyRoute /v1/responses is stateless; send full input[] instead of previous_response_id.");
  }
  if (Array.isArray(body.input) && body.input.some((item) => item?.type === "item_reference")) {
    throw badRequest("StingyRoute /v1/responses is stateless; send full input[] instead of item_reference.");
  }

  const messages = [];
  if (typeof body.instructions === "string" && body.instructions) {
    messages.push({ role: "system", content: body.instructions });
  }

  const input = body.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    let pendingAssistant = null;
    let pendingCalls = null;

    const flushCalls = () => {
      if (!pendingCalls) return;
      messages.push({
        role: "assistant",
        content: pendingCalls.content,
        tool_calls: pendingCalls.tool_calls,
      });
      pendingCalls = null;
    };

    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "reasoning") continue;
      // Skipping these would silently lose the actions and screenshots.
      if (COMPUTER_ITEM_TYPES.has(item.type)) throw badRequest(`Input item "${item.type}" ${NEEDS_NATIVE}`);

      if (item.type === "function_call") {
        pendingAssistant = flushAssistantText(messages, pendingAssistant);
        if (!pendingCalls) {
          const prior = messages[messages.length - 1];
          if (prior?.role === "assistant" && !prior.tool_calls) {
            pendingCalls = { content: prior.content ?? null, tool_calls: [] };
            messages.pop();
          } else {
            pendingCalls = { content: null, tool_calls: [] };
          }
        }
        pendingCalls.tool_calls.push({
          id: item.call_id || item.id || hexId("call"),
          type: "function",
          function: { name: item.name || "", arguments: stringifyArgs(item.arguments) },
        });
        continue;
      }

      flushCalls();
      pendingAssistant = flushAssistantText(messages, pendingAssistant);

      if (item.type === "item_reference") {
        throw badRequest("StingyRoute /v1/responses is stateless; send full input[] instead of item_reference.");
      }

      if (item.type === "function_call_output") {
        const toolMessage = {
          role: "tool",
          tool_call_id: item.call_id || item.id || "",
          content: stringifyOutput(item.output),
        };
        if (item.is_error) toolMessage.is_error = true;
        messages.push(toolMessage);
        continue;
      }

      if (isMessageItem(item)) {
        const role = mapRole(item.role);
        const content = convertMessageContent(item.content);
        if (role === "assistant") {
          pendingAssistant = { content };
          continue;
        }
        messages.push({ role, content });
        continue;
      }
    }
    flushCalls();
    flushAssistantText(messages, pendingAssistant);
  } else if (input != null) {
    throw badRequest("input must be a string or an array of items");
  }

  const chat = {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
  };
  if (body.max_output_tokens != null) chat.max_tokens = body.max_output_tokens;
  else if (body.max_tokens != null) chat.max_tokens = body.max_tokens;
  if (body.temperature != null) chat.temperature = body.temperature;
  if (body.top_p != null) chat.top_p = body.top_p;
  if (body.parallel_tool_calls != null) chat.parallel_tool_calls = body.parallel_tool_calls;
  if (body.reasoning?.effort != null) chat.reasoning_effort = body.reasoning.effort;
  else if (body.reasoning_effort != null) chat.reasoning_effort = body.reasoning_effort;
  const tools = mapTools(body.tools);
  if (tools) chat.tools = tools;
  const toolChoice = mapToolChoice(body.tool_choice);
  if (toolChoice !== undefined) chat.tool_choice = toolChoice;
  const format = body.text?.format;
  if (format && typeof format === "object") {
    if (format.type === "json_schema") {
      chat.response_format = {
        type: "json_schema",
        json_schema: { name: format.name, schema: format.schema, strict: format.strict },
      };
    } else if (format.type === "json_object" || format.type === "text") {
      chat.response_format = { type: format.type };
    }
  }
  return chat;
}

function usageFromChat(chat) {
  const parsed = parseUsage(chat?.usage || {});
  const cached = parsed.cached || 0;
  const cacheWrite = parsed.cacheWrite || 0;
  const prompt = parsed.prompt || 0;
  const inputTokens = parsed.promptIncludesCached === false ? prompt + cached + cacheWrite : prompt;
  const outputTokens = parsed.completion || 0;
  const reasoning = Number(
    chat?.usage?.completion_tokens_details?.reasoning_tokens
      ?? chat?.usage?.output_tokens_details?.reasoning_tokens
      ?? 0,
  ) || 0;
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: inputTokens + outputTokens,
  };
}

function assistantText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => (typeof part === "string" ? part : part?.text || part?.refusal || ""))
    .filter(Boolean)
    .join("");
}

export function chatResponseToResponses(chat, model) {
  const choice = chat?.choices?.[0] || {};
  const message = choice.message || {};
  const finish = choice.finish_reason;
  const lengthStop = finish === "length";
  const filtered = finish === "content_filter";
  const incomplete = lengthStop || filtered;
  const output = [];
  const text = assistantText(message);
  if (text) {
    output.push({
      id: hexId("msg"),
      type: "message",
      status: incomplete ? "incomplete" : "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const call of message.tool_calls || []) {
    if (!call || typeof call !== "object") continue;
    const args = call.function?.arguments ?? call.arguments;
    if (!isJsonObjectArguments(args)) continue;
    output.push({
      id: hexId("fc"),
      type: "function_call",
      status: incomplete ? "incomplete" : "completed",
      call_id: call.id || call.call_id || hexId("call"),
      name: call.function?.name || call.name || "",
      arguments: stringifyArgs(args),
    });
  }
  if (!output.length) {
    output.push({
      id: hexId("msg"),
      type: "message",
      status: incomplete ? "incomplete" : "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "", annotations: [] }],
    });
  }
  return {
    id: chat?.id && String(chat.id).startsWith("resp_") ? chat.id : hexId("resp"),
    object: "response",
    created_at: Number(chat?.created) || Math.floor(Date.now() / 1000),
    status: incomplete ? "incomplete" : "completed",
    incomplete_details: lengthStop ? { reason: "max_output_tokens" } : filtered ? { reason: "content_filter" } : null,
    model: model || chat?.model || "stingyroute",
    output,
    usage: usageFromChat(chat),
  };
}

function sseFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function snapshotResponse(base, status, output, usage, incompleteDetails) {
  return {
    ...base,
    status,
    output,
    usage: usage ?? null,
    incomplete_details: status === "incomplete" ? (incompleteDetails || { reason: "max_output_tokens" }) : null,
  };
}

export function streamChatToResponsesSse(chat, model) {
  const finalized = chatResponseToResponses(chat, model);
  const createdAt = finalized.created_at;
  const base = {
    id: finalized.id,
    object: "response",
    created_at: createdAt,
    model: finalized.model,
    output: [],
    usage: null,
  };
  let sequence = 0;
  const events = [];
  const push = (event) => {
    events.push({ ...event, sequence_number: sequence });
    sequence += 1;
  };

  push({ type: "response.created", response: snapshotResponse(base, "in_progress", [], null) });
  push({ type: "response.in_progress", response: snapshotResponse(base, "in_progress", [], null) });

  const liveOutput = [];
  for (const item of finalized.output) {
    const outputIndex = liveOutput.length;
    if (item.type === "message") {
      const text = item.content?.[0]?.text || "";
      const started = {
        id: item.id,
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [],
      };
      push({ type: "response.output_item.added", output_index: outputIndex, item: started });
      push({
        type: "response.content_part.added",
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      if (text) {
        push({
          type: "response.output_text.delta",
          item_id: item.id,
          output_index: outputIndex,
          content_index: 0,
          delta: text,
        });
      }
      push({
        type: "response.output_text.done",
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        text,
      });
      const donePart = { type: "output_text", text, annotations: [] };
      push({
        type: "response.content_part.done",
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: donePart,
      });
      const doneItem = { ...item, content: [donePart] };
      push({ type: "response.output_item.done", output_index: outputIndex, item: doneItem });
      liveOutput.push(doneItem);
      continue;
    }

    const started = {
      id: item.id,
      type: "function_call",
      status: "in_progress",
      call_id: item.call_id,
      name: item.name,
      arguments: "",
    };
    push({ type: "response.output_item.added", output_index: outputIndex, item: started });
    if (item.arguments) {
      push({
        type: "response.function_call_arguments.delta",
        item_id: item.id,
        output_index: outputIndex,
        delta: item.arguments,
      });
    }
    push({
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: outputIndex,
      name: item.name,
      arguments: item.arguments,
    });
    push({ type: "response.output_item.done", output_index: outputIndex, item });
    liveOutput.push(item);
  }

  const terminalType = finalized.status === "failed" ? "response.failed" : finalized.status === "incomplete" ? "response.incomplete" : "response.completed";
  push({
    type: terminalType,
    response: {
      ...finalized,
      output: liveOutput,
      incomplete_details: finalized.incomplete_details,
    },
  });
  return events.map(sseFrame).join("");
}

export function responsesFailedSse(model, message) {
  const response = {
    id: hexId("resp"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "failed",
    incomplete_details: null,
    model: model || "stingyroute",
    output: [],
    error: { code: "server_error", message: message || "upstream failure" },
    usage: null,
  };
  return [
    sseFrame({ type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", error: null } }),
    sseFrame({ type: "response.failed", sequence_number: 1, response }),
  ].join("");
}
