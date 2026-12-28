import crypto from "node:crypto";
import { parseUsage } from "./openai.js";

const HOSTED_TOOL_TYPES = new Set([
  "web_search",
  "web_search_preview",
  "file_search",
  "code_interpreter",
  "image_generation",
]);

// Extras that Codex always lists. They run at OpenAI or load more tools, and Codex works without them.
const OPTIONAL_TOOL_TYPES = new Set(["web_search", "web_search_preview", "image_generation", "tool_search"]);

// Codex calls these again and again, with the same arguments, while a command or another agent is still working.
export const CODEX_WAIT_TOOLS = ["wait", "write_stdin", "clock__sleep", "collaboration__wait_agent", "multi_agent_v1__wait_agent"];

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

// Chat Completions has one flat list of names, up to 64 letters, digits, "_" and "-".
function chatToolName(namespace, name) {
  const full = !namespace || namespace === "functions" ? String(name || "") : `${namespace}${namespace.endsWith("__") ? "" : "__"}${name}`;
  if (!namespace) return full;
  const safe = full.replace(/[^\w-]/g, "_");
  return safe.length <= 64 ? safe : `${safe.slice(0, 55)}_${crypto.createHash("sha256").update(full).digest("hex").slice(0, 8)}`;
}

// Every tool of a request with its namespace. Codex groups tools, and its newest models list them in an input item.
function listTools(body) {
  const found = [];
  const add = (tools, namespace) => {
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!tool || typeof tool !== "object") continue;
      if (tool.type === "namespace") add(tool.tools, String(tool.name || ""));
      else found.push({ tool, namespace });
    }
  };
  add(body?.tools, "");
  for (const item of Array.isArray(body?.input) ? body.input : []) if (item?.type === "additional_tools") add(item.tools, "");
  return found;
}

// Which Codex tool each converted name stands for. Pass it on with the reply, so that Codex gets its own call back.
export function responsesToolMap(body) {
  const map = new Map();
  for (const { tool, namespace } of listTools(body)) {
    if (tool.type !== "custom" && !namespace) continue;
    map.set(chatToolName(namespace, tool.name), { custom: tool.type === "custom", name: tool.name, ...(namespace && namespace !== "functions" ? { namespace } : {}) });
  }
  return map;
}

// A free-text tool becomes a function with one text argument.
function customAsFunction(tool, name) {
  const grammar = tool.format?.type === "grammar" && tool.format.definition ? `\nIt must match this ${tool.format.syntax || ""} grammar:\n${tool.format.definition}` : "";
  return {
    type: "function",
    function: {
      name,
      description: `${tool.description || ""}\n\nPut the complete tool input in "input", as plain text.${grammar}`.trim(),
      parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false },
    },
  };
}

function mapTools(body) {
  const listed = listTools(body);
  if (!listed.length) return Array.isArray(body.tools) ? [] : undefined;
  const usable = listed.some(({ tool }) => tool.type === "custom" || tool.type === "function");
  const mapped = [];
  for (const { tool, namespace } of listed) {
    if (tool.type === "custom") {
      mapped.push(customAsFunction(tool, chatToolName(namespace, tool.name)));
      continue;
    }
    if (usable && OPTIONAL_TOOL_TYPES.has(tool.type) && body.tool_choice?.type !== tool.type) continue;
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
        name: chatToolName(namespace, tool.name),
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
  if (typeof choice === "object" && (choice.type === "function" || choice.type === "custom")) {
    const name = chatToolName(choice.namespace, choice.name || choice.function?.name);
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

      if (item.type === "additional_tools") continue;

      if (item.type === "function_call" || item.type === "custom_tool_call") {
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
          function: { name: chatToolName(item.namespace, item.name), arguments: item.type === "custom_tool_call" ? JSON.stringify({ input: asText(item.input) }) : stringifyArgs(item.arguments) },
        });
        continue;
      }

      flushCalls();
      pendingAssistant = flushAssistantText(messages, pendingAssistant);

      if (item.type === "item_reference") {
        throw badRequest("StingyRoute /v1/responses is stateless; send full input[] instead of item_reference.");
      }

      if (item.type === "custom_tool_call_output") {
        const parts = stringifyOutput(item.output);
        const texts = Array.isArray(parts) && parts.every((part) => part.type === "text");
        const content = texts ? parts.map((part) => part.text).join("") : parts;
        const last = messages[messages.length - 1];
        // Codex may add a notice to a call that already has its result. Chat Completions allows one result per call.
        if (last?.role === "tool" && last.tool_call_id === item.call_id && typeof last.content === "string" && typeof content === "string") last.content += `\n${content}`;
        else messages.push({ role: "tool", tool_call_id: item.call_id || "", content });
        continue;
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
  const tools = mapTools(body);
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

// The model's call as Codex expects it: by its own name, in its namespace, and as free text for a custom tool.
function codexCall(name, args, tools) {
  const target = tools?.get(name);
  if (!target) return { type: "function_call", name, arguments: stringifyArgs(args) };
  const where = { name: target.name, ...(target.namespace ? { namespace: target.namespace } : {}) };
  if (!target.custom) return { type: "function_call", ...where, arguments: stringifyArgs(args) };
  const input = (typeof args === "string" ? JSON.parse(args || "{}") : args || {}).input;
  return { type: "custom_tool_call", ...where, input: typeof input === "string" ? input : stringifyArgs(input ?? "") };
}

export function chatResponseToResponses(chat, model, tools = null) {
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
      status: incomplete ? "incomplete" : "completed",
      call_id: call.id || call.call_id || hexId("call"),
      ...codexCall(call.function?.name || call.name || "", args, tools),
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

export function streamChatToResponsesSse(chat, model, tools = null) {
  const finalized = chatResponseToResponses(chat, model, tools);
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

    if (item.type === "custom_tool_call") {
      push({ type: "response.output_item.added", output_index: outputIndex, item: { ...item, status: "in_progress", input: "" } });
      if (item.input) push({ type: "response.custom_tool_call_input.delta", item_id: item.id, output_index: outputIndex, delta: item.input });
      push({ type: "response.custom_tool_call_input.done", item_id: item.id, output_index: outputIndex, input: item.input });
      push({ type: "response.output_item.done", output_index: outputIndex, item });
      liveOutput.push(item);
      continue;
    }

    const started = {
      id: item.id,
      type: "function_call",
      status: "in_progress",
      call_id: item.call_id,
      name: item.name,
      ...(item.namespace ? { namespace: item.namespace } : {}),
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
