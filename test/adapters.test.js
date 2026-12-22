import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { prepareOpenAIBody } from "../src/adapters/openai.js";
import { openaiToGemini, geminiToOpenAI, geminiChunkToOpenAI } from "../src/adapters/gemini.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse } from "../src/adapters/anthropic-front.js";
import { openaiToAnthropic, anthropicToOpenAI } from "../src/adapters/anthropic-up.js";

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

    const chunk = geminiChunkToOpenAI(
      { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
      "gemini",
      {},
    );
    assert.equal(chunk.choices[0].delta.content, "Hel");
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
    assert.equal(roundTrip.usage.prompt_tokens_details.cached_tokens, 1);
  });
});
