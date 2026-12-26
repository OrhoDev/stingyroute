import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  prepareOpenAIBody,
  captureThoughtSignatures,
  lookupThoughtSignature,
  resetThoughtSignatures,
  applyThoughtSignatures,
} from "../src/adapters/openai.js";
import { openaiToGemini, geminiToOpenAI, geminiChunkToOpenAI } from "../src/adapters/gemini.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse } from "../src/adapters/anthropic-front.js";
import { sseToOpenAIResponse } from "../src/router.js";
import { normalizeOpenAIJson, normalizeOpenAISse } from "../src/adapters/openai.js";
import { openaiToAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "../src/adapters/anthropic-up.js";
import { responsesRequestToChat } from "../src/adapters/responses-front.js";

describe("adapters", () => {
  it("strips Groq quirks, forces n=1, caps output tokens, merges system, and strips strict schema", () => {
    const groq = {
      model: "openai/gpt-oss-120b",
      stripFields: ["logprobs", "logit_bias", "top_logprobs", "messages[].name"],
      maxOutputTokens: 128,
      supportsSystemRole: true,
      stripStrictSchema: false,
      extraBody: {},
    };
    const prepared = prepareOpenAIBody(
      {
        model: "cheap-fast",
        n: 3,
        logprobs: true,
        logit_bias: { 1: 1 },
        top_logprobs: 2,
        max_tokens: 999,
        messages: [{ role: "user", name: "alice", content: "hi" }],
      },
      groq,
      {},
    );
    assert.equal(prepared.n, 1);
    assert.equal(prepared.logprobs, undefined);
    assert.equal(prepared.logit_bias, undefined);
    assert.equal(prepared.top_logprobs, undefined);
    assert.equal(prepared.messages[0].name, undefined);
    assert.equal(prepared.max_tokens, 128);

    const noSystem = prepareOpenAIBody(
      { messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] },
      { model: "x", supportsSystemRole: false, stripFields: [], extraBody: {} },
      {},
    );
    assert.equal(noSystem.messages[0].role, "user");
    assert.match(noSystem.messages[0].content, /sys/);

    const stripped = prepareOpenAIBody(
      {
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              strict: true,
              parameters: { $schema: "http://json-schema.org", type: "object", additionalProperties: false, properties: { q: { type: "string" } } },
            },
          },
        ],
        messages: [],
      },
      { model: "gemini", stripStrictSchema: true, stripFields: [], extraBody: {} },
      { defaultReasoningEffort: "high" },
    );
    assert.equal(stripped.tools[0].function.parameters.$schema, undefined);
    assert.equal(stripped.tools[0].function.parameters.additionalProperties, undefined);
    assert.equal(stripped.reasoning_effort, "high");
  });

  it("translates tool turns with function names, object responses, grouped results, and assistant text", () => {
    const call = (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } });
    const out = openaiToGemini(
      {
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "Reading both.", tool_calls: [call("call_a", "read_file"), call("call_b", "count")] },
          { role: "tool", tool_call_id: "call_a", content: "[1,2]" },
          { role: "tool", tool_call_id: "call_b", content: "42" },
          { role: "assistant", content: null, tool_calls: [call("call_c", "note")] },
          { role: "tool", tool_call_id: "call_c", content: "plain text" },
          { role: "tool", tool_call_id: "call_d", name: "named", content: '{"ok":true}' },
        ],
      },
      { dialect: "gemini" },
    );
    assert.deepEqual(out.contents[1].parts.map((part) => part.text || part.functionCall.name), ["Reading both.", "read_file", "count"]);
    assert.equal(out.contents[2].parts.length, 2);
    assert.deepEqual(out.contents[2].parts.map((part) => part.functionResponse), [
      { name: "read_file", response: { result: [1, 2] } },
      { name: "count", response: { result: 42 } },
    ]);
    assert.deepEqual(out.contents[3].parts.map((part) => part.functionCall.name), ["note"]);
    assert.deepEqual(out.contents[4].parts.map((part) => part.functionResponse), [
      { name: "note", response: { result: "plain text" } },
      { name: "named", response: { ok: true } },
    ]);
  });

  it("translates Gemini native JSON, SSE chunks, and tool calls including thoughtSignature", () => {
    const geminiReq = openaiToGemini(
      {
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "weather?" },
        ],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", additionalProperties: false, properties: {} } } }],
      },
      { stripStrictSchema: true, extraBody: {} },
    );
    assert.equal(geminiReq.systemInstruction.parts[0].text, "sys");
    assert.equal(geminiReq.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);

    const openai = geminiToOpenAI(
      {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "lookup", args: { q: "x" }, id: "c1" }, thoughtSignature: "sig-1" }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, cachedContentTokenCount: 2 },
      },
      "gemini-2.5-flash-lite",
    );
    assert.equal(openai.choices[0].message.tool_calls[0].function.name, "lookup");
    assert.equal(openai.choices[0].message.tool_calls[0].thoughtSignature, "sig-1");
    assert.equal(openai.usage.prompt_tokens_details.cached_tokens, 2);
    assert.equal(
      geminiToOpenAI({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "cut" }] } }] }, "gemini").choices[0].finish_reason,
      "length",
    );

    const chunk = geminiChunkToOpenAI(
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
      "gemini",
      {},
    );
    assert.equal(chunk.choices[0].delta.content, "Hel");

    const firstId = geminiToOpenAI({ candidates: [{ content: { parts: [{ functionCall: { name: "read_a", args: {} } }] } }] }, "gemini").choices[0].message.tool_calls[0].id;
    const secondId = geminiToOpenAI({ candidates: [{ content: { parts: [{ functionCall: { name: "read_b", args: {} } }] } }] }, "gemini").choices[0].message.tool_calls[0].id;
    assert.notEqual(firstId, secondId);
    assert.notEqual(firstId, "call_1");

    const streamState = {};
    const callChunk = geminiChunkToOpenAI({ candidates: [{ content: { parts: [{ functionCall: { name: "r", args: {} } }] } }] }, "gemini", streamState);
    assert.equal(callChunk.choices[0].delta.tool_calls[0].index, 0);
    const doneChunk = geminiChunkToOpenAI({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] }, "gemini", streamState);
    assert.equal(doneChunk.choices[0].finish_reason, "tool_calls");
  });

  it("captures Gemini thought signatures, injects the skip sentinel on miss, and strips extra_content for other hosts", () => {
    resetThoughtSignatures();
    captureThoughtSignatures([
      {
        id: "call_1",
        type: "function",
        function: { name: "lookup", arguments: "{}" },
        extra_content: { google: { thought_signature: "sig-live-1" } },
      },
      {
        id: "call_2",
        type: "function",
        function: { name: "lookup", arguments: "{\"q\":2}" },
      },
    ]);
    assert.equal(lookupThoughtSignature("call_1"), "sig-live-1");
    assert.equal(lookupThoughtSignature("call_2"), null);

    const gemini = {
      dialect: "openai",
      model: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      stripFields: [],
      extraBody: {},
    };
    const replay = prepareOpenAIBody(
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } },
              { id: "call_2", type: "function", function: { name: "lookup", arguments: "{\"q\":2}" } },
              { id: "call_miss", type: "function", function: { name: "lookup", arguments: "{}" } },
            ],
          },
        ],
      },
      gemini,
      {},
    );
    assert.equal(replay.messages[0].tool_calls[0].extra_content.google.thought_signature, "sig-live-1");
    assert.equal(replay.messages[0].tool_calls[1].extra_content, undefined);
    assert.equal(replay.messages[0].tool_calls[2].extra_content, undefined);

    const preserved = applyThoughtSignatures(
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_client",
                type: "function",
                function: { name: "lookup", arguments: "{}" },
                extra_content: { google: { thought_signature: "from-client" } },
              },
            ],
          },
        ],
      },
      gemini,
    );
    assert.equal(preserved.messages[0].tool_calls[0].extra_content.google.thought_signature, "from-client");

    const groq = prepareOpenAIBody(
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "lookup", arguments: "{}" },
                extra_content: { google: { thought_signature: "sig-live-1" } },
              },
            ],
          },
        ],
      },
      { model: "openai/gpt-oss-120b", baseUrl: "https://api.groq.com/openai/v1", stripFields: [], extraBody: {} },
      {},
    );
    assert.equal(groq.messages[0].tool_calls[0].extra_content, undefined);
    resetThoughtSignatures();
  });

  it("translates incoming Anthropic messages to OpenAI and back, including tool_use JSON and SSE", () => {
    const openai = anthropicRequestToOpenAI({
      model: "coding",
      system: "be brief",
      max_tokens: 32,
      messages: [
        { role: "user", content: "use the tool" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "a" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
        },
      ],
      tools: [{ name: "lookup", description: "d", input_schema: { type: "object", properties: { q: { type: "string" } } } }],
    });
    assert.equal(openai.messages[0].role, "system");
    assert.equal(openai.messages[2].tool_calls[0].function.name, "lookup");
    assert.equal(openai.messages[3].role, "tool");
    assert.equal(openai.tools[0].function.name, "lookup");

    const pictured = anthropicRequestToOpenAI({
      messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }],
    });
    assert.equal(pictured.messages[0].content[1].type, "image_url");
    assert.match(pictured.messages[0].content[1].image_url.url, /^data:image\/png;base64,AAAA$/);

    const ordered = anthropicRequestToOpenAI({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "r", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "res", is_error: true }, { type: "text", text: "reminder" }] },
      ],
      tool_choice: { type: "tool", name: "r" },
      stop_sequences: ["END"],
      top_p: 0.5,
    });
    assert.deepEqual(ordered.messages.map((msg) => msg.role), ["assistant", "tool", "user"]);
    assert.equal(ordered.messages[1].is_error, true);
    assert.equal(ordered.messages[2].content, "reminder");
    assert.deepEqual(ordered.stop, ["END"]);
    assert.equal(ordered.top_p, 0.5);
    assert.equal(ordered.tool_choice.function.name, "r");

    const anthropic = openaiResponseToAnthropic(
      {
        id: "chatcmpl-1",
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "toolu_1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"a\"}" } }],
            },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      },
      "coding",
    );
    assert.equal(anthropic.content[0].type, "tool_use");
    assert.equal(anthropic.stop_reason, "tool_use");
    const sse = openaiJsonToAnthropicSse(anthropic);
    assert.match(sse, /event: message_start/);
    assert.match(sse, /event: content_block_start/);
    assert.match(sse, /tool_use/);
    assert.match(sse, /event: message_stop/);

    const upstream = openaiToAnthropic(openai, { model: "claude-sonnet-4-5" });
    assert.equal(upstream.model, "claude-sonnet-4-5");
    const roundTrip = anthropicToOpenAI(
      {
        id: "msg_1",
        content: [{ type: "text", text: "hello" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 1 },
      },
      "claude",
    );
    assert.equal(roundTrip.choices[0].message.content, "hello");

    const textDoc = { type: "document", source: { type: "text", media_type: "text/plain", data: "Revenue was 42." }, title: "Report" };
    const withDoc = anthropicRequestToOpenAI({ messages: [{ role: "user", content: [textDoc, { type: "text", text: "summarize" }] }] });
    assert.match(withDoc.messages[0].content, /Report\nRevenue was 42\./);
    assert.match(withDoc.messages[0].content, /summarize/);
    const contentDoc = anthropicRequestToOpenAI({ messages: [{ role: "user", content: [{ type: "document", source: { type: "content", content: [{ type: "text", text: "Part one" }] } }] }] });
    assert.equal(contentDoc.messages[0].content, "Part one");
    const inResult = anthropicRequestToOpenAI({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [textDoc] }] },
      ],
    });
    assert.match(inResult.messages[1].content, /Revenue was 42\./);
    assert.throws(
      () => anthropicRequestToOpenAI({ messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }] }] }),
      (err) => err.status === 400 && /plain-text documents/.test(err.message),
    );
    assert.equal(roundTrip.usage.prompt_tokens_details.cached_tokens, 1);
    assert.equal(anthropicToOpenAI({ content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" }, "claude").choices[0].finish_reason, "length");

    const toolPayload = openaiToAnthropic(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "r", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "t1", content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }] },
          { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
        ],
      },
      { model: "claude" },
    );
    assert.equal(toolPayload.messages[0].content.some((block) => block.type === "text" && block.text === ""), false);
    assert.equal(toolPayload.messages[1].content[0].cache_control.type, "ephemeral");
    assert.equal(toolPayload.messages[1].content.some((block) => block.type === "image" && block.source?.url === "https://example.com/a.png"), true);
    assert.equal(toolPayload.messages[2], undefined);

    const streamState = {};
    const firstTool = anthropicSseToOpenAIChunks(
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "a", name: "r1" } },
      "claude",
      streamState,
    );
    const secondTool = anthropicSseToOpenAIChunks(
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "b", name: "r2" } },
      "claude",
      streamState,
    );
    assert.equal(firstTool.choices[0].delta.tool_calls[0].index, 0);
    assert.equal(secondTool.choices[0].delta.tool_calls[0].index, 1);

    const normalized = normalizeOpenAIJson({
      choices: [
        {
          message: { role: "assistant", tool_calls: [{ id: "c1", function: { name: "lookup", arguments: "{}" } }] },
          finish_reason: "stop",
        },
      ],
    });
    assert.equal(normalized.choices[0].finish_reason, "tool_calls");
    const normalizedSse = normalizeOpenAISse(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "lookup" } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
    assert.match(normalizedSse, /"finish_reason":"tool_calls"/);

    const assembledTools = sseToOpenAIResponse(
      { dialect: "openai" },
      [
        `data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: "hi" } }] })}`,
        `data: ${JSON.stringify({ id: "1", choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "r1", arguments: "{\"p\":1}" } }] } }] })}`,
        `data: ${JSON.stringify({ id: "1", choices: [{ delta: { tool_calls: [{ index: 1, id: "b", function: { name: "r2", arguments: "{\"p\":2}" } }] } }] })}`,
        `data: ${JSON.stringify({ id: "1", choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
        "data: [DONE]",
      ].join("\n\n"),
      "mock",
    );
    assert.equal(assembledTools.choices[0].message.tool_calls.length, 2);
    const anthropicStream = sseToOpenAIResponse(
      { dialect: "anthropic" },
      [
        `data: ${JSON.stringify({ type: "message_start", message: { id: "m", usage: { input_tokens: 1 } } })}`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "a", name: "r1" } })}`,
        `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"p\":1}" } })}`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "b", name: "r2" } })}`,
        `data: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"p\":2}" } })}`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}`,
      ].join("\n\n"),
      "claude",
    );
    assert.equal(anthropicStream.choices[0].message.tool_calls.length, 2);
    assert.equal(anthropicStream.choices[0].message.tool_calls[1].function.arguments, "{\"p\":2}");
    assert.equal(assembledTools.choices[0].finish_reason, "tool_calls");
    const anthropicSse = openaiJsonToAnthropicSse(openaiResponseToAnthropic(assembledTools, "auto"));
    const starts = [...anthropicSse.matchAll(/"type":"content_block_start"/g)];
    assert.equal(starts.length, 3);
    assert.match(anthropicSse, /"name":"r1"/);
    assert.match(anthropicSse, /"name":"r2"/);
    assert.match(anthropicSse, /"partial_json":"\{\\"p\\":1\}"/);
    assert.match(anthropicSse, /"partial_json":"\{\\"p\\":2\}"/);
    assert.match(anthropicSse, /"stop_reason":"tool_use"/);

    const truncated = openaiResponseToAnthropic(
      { choices: [{ message: { role: "assistant", content: "cut" }, finish_reason: "length" }], usage: {} },
      "auto",
    );
    assert.equal(truncated.stop_reason, "max_tokens");
  });

  it("drops tool calls whose arguments were cut off and reports max_tokens", () => {
    const call = (id, args) => ({ id, type: "function", function: { name: "write_file", arguments: args } });
    const cut = openaiResponseToAnthropic(
      { choices: [{ message: { role: "assistant", content: null, tool_calls: [call("t1", '{"path":"a.txt","content":"hel')] }, finish_reason: "length" }] },
      "auto",
    );
    assert.equal(cut.content.some((block) => block.type === "tool_use"), false);
    assert.equal(cut.stop_reason, "max_tokens");
    assert.equal(openaiJsonToAnthropicSse(cut).includes('"tool_use"'), false);

    const mixed = openaiResponseToAnthropic(
      { choices: [{ message: { role: "assistant", content: null, tool_calls: [call("t1", '{"path":"a.txt"}'), call("t2", '{"path":')] }, finish_reason: "tool_calls" }] },
      "auto",
    );
    assert.deepEqual(mixed.content.map((block) => block.id), ["t1"]);
    assert.equal(mixed.stop_reason, "tool_use");

    const valid = openaiResponseToAnthropic(
      { choices: [{ message: { role: "assistant", content: null, tool_calls: [call("t1", ""), call("t2", '{"path":"a.txt"}')] }, finish_reason: "tool_calls" }] },
      "auto",
    );
    assert.deepEqual(valid.content.map((block) => block.input), [{}, { path: "a.txt" }]);
    assert.equal(valid.stop_reason, "tool_use");
  });

  it("keeps Anthropic thinking, cached system documents, Gemini usage and tool images, and Responses files", () => {
    const thinkingReq = anthropicRequestToOpenAI({
      model: "claude",
      max_tokens: 2048,
      thinking: { type: "enabled", budget_tokens: 1024 },
      system: [{ type: "document", source: { type: "text", data: "Keep this." }, cache_control: { type: "ephemeral" } }],
      messages: [{
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: "sig-1" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "text", text: "done" },
        ],
      }],
    });
    assert.deepEqual(thinkingReq.thinking, { type: "enabled", budget_tokens: 1024 });
    assert.equal(thinkingReq.messages[0].content[0].text, "Keep this.");
    assert.equal(thinkingReq.messages[0].content[0].cache_control.type, "ephemeral");
    assert.equal(thinkingReq.messages[1].thinking_blocks[0].signature, "sig-1");
    assert.equal(thinkingReq.messages[1].thinking_blocks[1].type, "redacted_thinking");

    const upstream = openaiToAnthropic(thinkingReq, { model: "claude" });
    assert.deepEqual(upstream.thinking, { type: "enabled", budget_tokens: 1024 });
    assert.equal(upstream.messages[0].content[0].type, "thinking");
    assert.equal(upstream.system[0].text, "Keep this.");

    const fromUp = anthropicToOpenAI({
      content: [
        { type: "thinking", thinking: "plan", signature: "sig-1" },
        { type: "text", text: "done" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 1 },
    }, "claude");
    assert.equal(fromUp.choices[0].message.thinking_blocks[0].signature, "sig-1");
    const back = openaiResponseToAnthropic(fromUp, "claude");
    assert.equal(back.content[0].type, "thinking");
    assert.equal(back.content[0].signature, "sig-1");
    assert.match(openaiJsonToAnthropicSse(back), /thinking_delta/);

    const streamed = sseToOpenAIResponse(
      { dialect: "anthropic" },
      [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n',
      ].join("\n"),
      "claude",
    );
    assert.equal(streamed.choices[0].message.thinking_blocks[0].signature, "sig-1");
    assert.equal(streamed.choices[0].message.content, "done");

    const usage = geminiToOpenAI({
      candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 7, toolUsePromptTokenCount: 3 },
    }, "gemini").usage;
    assert.equal(usage.prompt_tokens, 13);
    assert.equal(usage.completion_tokens, 11);
    assert.equal(usage.total_tokens, 24);

    const toolImage = openaiToGemini({
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shot", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      ],
    }, { dialect: "gemini" });
    assert.equal(toolImage.contents[1].parts.some((part) => part.inlineData?.data === "AAAA"), true);

    const chat = responsesRequestToChat({
      model: "auto",
      input: [{ role: "user", content: [{ type: "input_text", text: "read" }, { type: "input_file", file_id: "file-1", filename: "a.pdf" }] }],
      text: { format: { type: "json_schema", name: "out", strict: true, schema: { type: "object" } } },
    });
    assert.equal(chat.messages[0].content[1].type, "file");
    assert.equal(chat.messages[0].content[1].file.file_id, "file-1");
    assert.equal(chat.response_format.json_schema.name, "out");
    assert.throws(
      () => responsesRequestToChat({ model: "auto", input: [{ role: "user", content: [{ type: "input_file", file_url: "https://example.test/a.pdf" }] }] }),
      (err) => err.status === 400,
    );
    assert.throws(
      () => responsesRequestToChat({ model: "auto", input: [{ role: "user", content: [{ type: "input_file" }] }] }),
      (err) => err.status === 400,
    );
    assert.throws(() => responsesRequestToChat(null), (err) => err.status === 400);
    assert.throws(() => openaiToAnthropic({ max_tokens: 0, messages: [{ role: "user", content: "hi" }] }, { model: "claude" }), (err) => err.status === 400);
    assert.throws(
      () => openaiToGemini({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "ftp://x" } }] }] }, { dialect: "gemini" }),
      (err) => err.status === 400,
    );
  });

  it("strips OpenRouter-only reasoning and usage fields for non-OpenRouter upstreams", () => {
    const body = {
      model: "auto",
      messages: [{ role: "user", content: "hi" }],
      reasoning: { enabled: false },
      usage: { include: true },
    };
    const geminiOut = prepareOpenAIBody(body, {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-3.5-flash-lite",
      isFree: true,
    });
    assert.equal("reasoning" in geminiOut, false);
    assert.equal("usage" in geminiOut, false);

    const openrouterOut = prepareOpenAIBody(body, {
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openrouter/free",
      isFree: true,
    });
    assert.deepEqual(openrouterOut.reasoning, { enabled: false });
    assert.deepEqual(openrouterOut.usage, { include: true });
  });
});
