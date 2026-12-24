import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse } from "../src/adapters/anthropic-front.js";
import { openaiToAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "../src/adapters/anthropic-up.js";
import { responsesRequestToChat, chatResponseToResponses, streamChatToResponsesSse } from "../src/adapters/responses-front.js";

const PNG = "data:image/png;base64,AAAA";
const CACHE = { type: "ephemeral" };

function parseSse(text) {
  return String(text || "")
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const data = block.split("\n").find((line) => line.startsWith("data: "));
      return data ? JSON.parse(data.slice(6)) : null;
    })
    .filter(Boolean);
}

function rolesAlternate(messages) {
  for (let i = 1; i < messages.length; i += 1) {
    if (messages[i].role === messages[i - 1].role) return false;
  }
  return true;
}

describe("fix-wave2 adapters", () => {
  it("C2 folds consecutive tool messages and a following user turn into one Anthropic user message", () => {
    const payload = openaiToAnthropic(
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "t1", type: "function", function: { name: "read", arguments: "{}" } },
              { id: "t2", type: "function", function: { name: "count", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "t1", content: "one" },
          { role: "tool", tool_call_id: "t2", content: "two" },
          { role: "user", content: "thanks" },
        ],
      },
      { model: "claude" },
    );
    assert.deepEqual(payload.messages.map((msg) => msg.role), ["user", "assistant", "user"]);
    assert.equal(rolesAlternate(payload.messages), true);
    const folded = payload.messages[2].content;
    assert.equal(Array.isArray(folded), true);
    assert.deepEqual(
      folded.filter((block) => block.type === "tool_result").map((block) => [block.tool_use_id, block.content]),
      [["t1", "one"], ["t2", "two"]],
    );
    assert.equal(folded.some((block) => block.type === "text" && block.text === "thanks"), true);
  });

  it("H7 preserves is_error on the internal tool message and copies it onto Anthropic tool_result", () => {
    const openai = anthropicRequestToOpenAI({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ENOENT", is_error: true }] },
      ],
    });
    assert.equal(openai.messages[1].role, "tool");
    assert.equal(openai.messages[1].is_error, true);

    const upstream = openaiToAnthropic(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "t1", content: "ENOENT", is_error: true },
        ],
      },
      { model: "claude" },
    );
    const result = upstream.messages[1].content[0];
    assert.equal(result.type, "tool_result");
    assert.equal(result.is_error, true);
  });

  it("H10 maps multipart tool text and image_url data URLs into Anthropic tool_result content blocks", () => {
    const payload = openaiToAnthropic(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "shot", arguments: "{}" } }] },
          {
            role: "tool",
            tool_call_id: "t1",
            content: [
              { type: "text", text: "screenshot" },
              { type: "image_url", image_url: { url: PNG } },
            ],
          },
        ],
      },
      { model: "claude" },
    );
    const result = payload.messages[1].content[0];
    assert.equal(result.type, "tool_result");
    assert.equal(Array.isArray(result.content), true);
    assert.deepEqual(result.content[0], { type: "text", text: "screenshot" });
    assert.equal(result.content[1].type, "image");
    assert.equal(result.content[1].source.type, "base64");
    assert.equal(result.content[1].source.media_type, "image/png");
    assert.equal(result.content[1].source.data, "AAAA");
  });

  it("M7 sets Anthropic stop_reason from surviving valid tool calls only", () => {
    const dropped = openaiResponseToAnthropic(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "t1", type: "function", function: { name: "write_file", arguments: '{"path":' } }],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.equal(dropped.content.some((block) => block.type === "tool_use"), false);
    assert.notEqual(dropped.stop_reason, "tool_use");

    const truncated = openaiResponseToAnthropic(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "t1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"hel' } }],
          },
          finish_reason: "length",
        }],
      },
      "auto",
    );
    assert.equal(truncated.content.some((block) => block.type === "tool_use"), false);
    assert.equal(truncated.stop_reason, "max_tokens");

    const mixed = openaiResponseToAnthropic(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "t1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt"}' } },
              { id: "t2", type: "function", function: { name: "write_file", arguments: '{"path":' } },
            ],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.deepEqual(mixed.content.filter((block) => block.type === "tool_use").map((block) => block.id), ["t1"]);
    assert.equal(mixed.stop_reason, "tool_use");
  });

  it("M8 joins array-form assistant content text parts into a clean string", () => {
    const anthropic = openaiResponseToAnthropic(
      {
        choices: [{
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Hello" }, { type: "text", text: " world" }],
          },
          finish_reason: "stop",
        }],
      },
      "auto",
    );
    assert.equal(typeof anthropic.content[0].text, "string");
    assert.equal(anthropic.content[0].text, "Hello world");
    assert.equal(anthropic.content[0].text.includes("["), false);
  });

  it("M9 preserves cache_control through the internal OpenAI shape and copies it back", () => {
    const openai = anthropicRequestToOpenAI({
      system: [{ type: "text", text: "sys", cache_control: CACHE }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", cache_control: CACHE }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", cache_control: CACHE }] },
      ],
    });
    const system = openai.messages.find((msg) => msg.role === "system");
    const user = openai.messages.find((msg) => msg.role === "user");
    const tool = openai.messages.find((msg) => msg.role === "tool");
    const marked = (content) => Array.isArray(content) && content.some((part) => part?.cache_control?.type === "ephemeral");
    assert.equal(marked(system.content) || system.cache_control?.type === "ephemeral", true);
    assert.equal(marked(user.content) || user.cache_control?.type === "ephemeral", true);
    assert.equal(tool.cache_control?.type === "ephemeral" || marked(tool.content), true);

    const upstream = openaiToAnthropic(openai, { model: "claude" });
    const systemBlocks = Array.isArray(upstream.system) ? upstream.system : [];
    assert.equal(systemBlocks.some((block) => block.cache_control?.type === "ephemeral"), true);
    const userTurn = upstream.messages.find((msg) => msg.role === "user" && JSON.stringify(msg.content).includes("hi"));
    const userBlocks = Array.isArray(userTurn.content) ? userTurn.content : [];
    assert.equal(userBlocks.some((block) => block.cache_control?.type === "ephemeral"), true);
    const toolTurn = upstream.messages.find((msg) => Array.isArray(msg.content) && msg.content.some((block) => block.type === "tool_result"));
    const toolResult = toolTurn.content.find((block) => block.type === "tool_result");
    assert.equal(toolResult.cache_control?.type === "ephemeral", true);
  });

  it("M12 omits truncated function_call items whose arguments are not valid JSON objects", () => {
    const converted = chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: "cut",
            tool_calls: [
              { id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":' } },
              { id: "c2", type: "function", function: { name: "write_file", arguments: '["nope"]' } },
            ],
          },
          finish_reason: "length",
        }],
      },
      "auto",
    );
    assert.equal(converted.status, "incomplete");
    assert.equal(converted.output.some((item) => item.type === "function_call"), false);

    const kept = chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } }],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.equal(kept.output.some((item) => item.type === "function_call" && item.arguments === '{"q":"a"}'), true);
  });

  it("M15 maps disable_parallel_tool_use and treats { type: auto } tool_choice as auto", () => {
    const openai = anthropicRequestToOpenAI({
      messages: [{ role: "user", content: "hi" }],
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
    });
    assert.equal(openai.tool_choice, "auto");
    assert.equal(openai.parallel_tool_calls, false);

    const upstream = openaiToAnthropic(
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }],
        tool_choice: "auto",
        parallel_tool_calls: false,
      },
      { model: "claude" },
    );
    assert.equal(upstream.tool_choice.type, "auto");
    assert.equal(upstream.tool_choice.disable_parallel_tool_use, true);

    const fromObject = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], tool_choice: { type: "auto" } },
      { model: "claude" },
    );
    assert.deepEqual(fromObject.tool_choice, { type: "auto" });
  });

  it("M16 keeps assistant tool_use images and rejects unknown file image sources without empty user turns", () => {
    const pictured = anthropicRequestToOpenAI({
      messages: [{
        role: "assistant",
        content: [
          { type: "text", text: "see this" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          { type: "tool_use", id: "t1", name: "read", input: {} },
        ],
      }],
    });
    const assistant = pictured.messages[0];
    assert.equal(assistant.role, "assistant");
    assert.equal(Array.isArray(assistant.content), true);
    assert.equal(assistant.content.some((part) => part.type === "image_url" && part.image_url.url === PNG), true);
    assert.equal(assistant.tool_calls[0].id, "t1");

    assert.throws(
      () => anthropicRequestToOpenAI({
        messages: [{ role: "user", content: [{ type: "image", source: { type: "file", file_id: "file_123" } }] }],
      }),
      (err) => err.status === 400,
    );

    const mapped = anthropicRequestToOpenAI({
      messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }],
    });
    assert.notEqual(mapped.messages[0].content, "");
    assert.equal(Array.isArray(mapped.messages[0].content), true);
  });

  it("M18 returns 400 for type item_reference the same way as previous_response_id", () => {
    assert.throws(
      () => responsesRequestToChat({ model: "auto", input: "hi", previous_response_id: "resp_123" }),
      (err) => err.status === 400,
    );
    assert.throws(
      () => responsesRequestToChat({
        model: "auto",
        input: [{ type: "item_reference", id: "msg_123" }, { role: "user", content: "continue" }],
      }),
      (err) => err.status === 400 && /item_reference|stateless|input\[\]/i.test(err.message),
    );
  });

  it("M19 copies cache_read_input_tokens and cache_creation_input_tokens into Anthropic SSE usage", () => {
    const anthropic = openaiResponseToAnthropic(
      {
        id: "chatcmpl-cache",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 40 },
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 8,
          anthropic_usage: true,
        },
      },
      "claude",
    );
    assert.equal(anthropic.usage.cache_read_input_tokens, 40);
    assert.equal(anthropic.usage.cache_creation_input_tokens, 8);

    const events = parseSse(openaiJsonToAnthropicSse(anthropic));
    const start = events.find((event) => event.type === "message_start");
    const delta = events.find((event) => event.type === "message_delta");
    assert.equal(start.message.usage.cache_read_input_tokens, 40);
    assert.equal(start.message.usage.cache_creation_input_tokens, 8);
    assert.equal(delta.usage.cache_read_input_tokens, 40);
    assert.equal(delta.usage.cache_creation_input_tokens, 8);
  });

  it("M20 keeps image-only tool_result content on the tool message instead of a detached user turn", () => {
    const openai = anthropicRequestToOpenAI({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shot", input: {} }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
          }],
        },
      ],
    });
    assert.deepEqual(openai.messages.map((msg) => msg.role), ["assistant", "tool"]);
    const tool = openai.messages[1];
    assert.equal(Array.isArray(tool.content), true);
    assert.equal(tool.content.some((part) => part.type === "image_url" && part.image_url.url === PNG), true);
    assert.equal(openai.messages.some((msg) => msg.role === "user"), false);
  });

  it("L11 guards null bodies and messages in Anthropic and Responses adapters", () => {
    assert.doesNotThrow(() => anthropicRequestToOpenAI(null));
    assert.doesNotThrow(() => anthropicRequestToOpenAI({ messages: [null, { role: "user", content: "hi" }] }));
    const guarded = anthropicRequestToOpenAI({ messages: [null, { role: "user", content: "hi" }] });
    assert.equal(guarded.messages.some((msg) => msg.role === "user" && msg.content === "hi"), true);

    assert.doesNotThrow(() => openaiResponseToAnthropic(null, "auto"));
    assert.doesNotThrow(() => openaiJsonToAnthropicSse(openaiResponseToAnthropic(null, "auto")));
    assert.doesNotThrow(() => openaiToAnthropic(null, null));
    assert.doesNotThrow(() => openaiToAnthropic({ messages: [null, { role: "user", content: "hi" }] }, { model: "claude" }));
    assert.doesNotThrow(() => anthropicToOpenAI(null, "claude"));
    assert.doesNotThrow(() => anthropicSseToOpenAIChunks(null, "claude", {}));

    assert.throws(() => responsesRequestToChat(null), (err) => err.status === 400);
    assert.doesNotThrow(() => responsesRequestToChat({ model: "auto", input: [null, { role: "user", content: "hi" }] }));
    assert.doesNotThrow(() => chatResponseToResponses(null, "auto"));
    assert.doesNotThrow(() => streamChatToResponsesSse(null, "auto"));
  });

  it("L12 uses max_tokens when present, including via ??, and rejects values <= 0", () => {
    const kept = openaiToAnthropic({ messages: [{ role: "user", content: "hi" }], max_tokens: 32 }, { model: "claude", maxOutputTokens: 8 });
    assert.equal(kept.max_tokens, 32);

    const zeroMax = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], max_completion_tokens: 16 },
      { model: "claude", maxOutputTokens: 8 },
    );
    assert.equal(zeroMax.max_tokens, 16);

    assert.throws(
      () => openaiToAnthropic({ messages: [{ role: "user", content: "hi" }], max_tokens: 0 }, { model: "claude" }),
      (err) => err.status === 400,
    );
    assert.throws(
      () => openaiToAnthropic({ messages: [{ role: "user", content: "hi" }], max_tokens: -4 }, { model: "claude" }),
      (err) => err.status === 400,
    );
  });

  it("L13 wraps a string stop_sequences value as a one-element stop array", () => {
    const openai = anthropicRequestToOpenAI({
      messages: [{ role: "user", content: "hi" }],
      stop_sequences: "END",
    });
    assert.deepEqual(openai.stop, ["END"]);
  });

  it("L14 maps content_filter stops to incomplete or failed instead of completed", () => {
    const converted = chatResponseToResponses(
      {
        choices: [{ message: { role: "assistant", content: "blocked" }, finish_reason: "content_filter" }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      },
      "auto",
    );
    assert.notEqual(converted.status, "completed");
    assert.equal(["incomplete", "failed"].includes(converted.status), true);

    const events = parseSse(streamChatToResponsesSse(
      {
        id: "chatcmpl-filter",
        created: 1,
        choices: [{ message: { role: "assistant", content: "blocked" }, finish_reason: "content_filter" }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      },
      "auto",
    ));
    const terminal = events.at(-1);
    assert.notEqual(terminal.response.status, "completed");
    assert.equal(["response.incomplete", "response.failed"].includes(terminal.type), true);
  });

  it("L15 copies function_call_output.is_error onto the internal tool message", () => {
    const chat = responsesRequestToChat({
      model: "auto",
      input: [
        { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ENOENT", is_error: true },
      ],
    });
    const tool = chat.messages.find((msg) => msg.role === "tool");
    assert.equal(tool.tool_call_id, "c1");
    assert.equal(tool.is_error, true);

    const ok = responsesRequestToChat({
      model: "auto",
      input: [{ type: "function_call_output", call_id: "c2", output: "ok" }],
    });
    assert.equal(ok.messages.find((msg) => msg.role === "tool").is_error, undefined);
  });
});
