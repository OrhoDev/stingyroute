import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyThoughtSignatures,
  captureThoughtSignatures,
  resetThoughtSignatures,
} from "../src/adapters/openai.js";
import { openaiToGemini, convertGeminiSseOnce } from "../src/adapters/gemini.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic } from "../src/adapters/anthropic-front.js";
import { openaiToAnthropic, anthropicToOpenAI, anthropicSseToOpenAIChunks } from "../src/adapters/anthropic-up.js";
import { chatResponseToResponses } from "../src/adapters/responses-front.js";

const PNG = "data:image/png;base64,AAAA";
const HTTP_PNG = "https://example.com/a.png";
const CACHE = { type: "ephemeral" };
const GEMINI = { dialect: "gemini", model: "gemini-flash" };

function marked(value) {
  return value?.cache_control?.type === "ephemeral";
}

function imageUrlParts(content) {
  return Array.isArray(content) ? content.filter((part) => part?.type === "image_url" || part?.image_url) : [];
}

describe("fix-rescan adapters", () => {
  it("H10 copies image cache_control onto the internal image_url part and the Anthropic image block", () => {
    const openai = anthropicRequestToOpenAI({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" }, cache_control: CACHE },
        ],
      }],
    });
    const images = imageUrlParts(openai.messages[0].content);
    assert.equal(images.length, 1);
    assert.equal(images[0].image_url.url, PNG);
    assert.equal(marked(images[0]), true);

    const toolFront = anthropicRequestToOpenAI({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shot", input: {} }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "url", url: HTTP_PNG }, cache_control: CACHE }],
          }],
        },
      ],
    });
    const toolImages = imageUrlParts(toolFront.messages[1].content);
    assert.equal(toolImages.length, 1);
    assert.equal(marked(toolImages[0]), true);

    const upstream = openaiToAnthropic(
      {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "see" },
            { type: "image_url", image_url: { url: PNG }, cache_control: CACHE },
          ],
        }],
      },
      { model: "claude" },
    );
    const imageBlock = upstream.messages[0].content.find((block) => block.type === "image");
    assert.equal(imageBlock.source.type, "base64");
    assert.equal(marked(imageBlock), true);

    const roundTrip = openaiToAnthropic(openai, { model: "claude" });
    const roundImage = roundTrip.messages[0].content.find((block) => block.type === "image");
    assert.equal(marked(roundImage), true);

    const textMarked = anthropicRequestToOpenAI({
      messages: [{ role: "user", content: [{ type: "text", text: "keep", cache_control: CACHE }] }],
    });
    const textUp = openaiToAnthropic(textMarked, { model: "claude" });
    const textBlocks = Array.isArray(textUp.messages[0].content) ? textUp.messages[0].content : [];
    assert.equal(textBlocks.some((block) => block.type === "text" && block.text === "keep" && marked(block)), true);
  });

  it("H11 keeps Gemini image tool results as inlineData or fileData next to functionResponse", () => {
    const pictured = openaiToGemini(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shot", arguments: "{}" } }] },
          {
            role: "tool",
            tool_call_id: "c1",
            content: [
              { type: "text", text: "see" },
              { type: "image_url", image_url: { url: PNG } },
            ],
          },
        ],
      },
      GEMINI,
    );
    const turn = pictured.contents[1];
    assert.equal(turn.role, "user");
    assert.equal(turn.parts[0].functionResponse.name, "shot");
    assert.equal(turn.parts.some((part) => part.inlineData?.data === "AAAA" && part.inlineData?.mimeType === "image/png"), true);
    assert.equal(turn.parts.some((part) => part.functionResponse && part.inlineData), false);

    const remote = openaiToGemini(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "shot", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c2", content: [{ type: "image_url", image_url: { url: HTTP_PNG } }] },
        ],
      },
      GEMINI,
    );
    const remoteTurn = remote.contents[1];
    assert.equal(remoteTurn.parts[0].functionResponse.name, "shot");
    assert.equal(remoteTurn.parts.some((part) => part.fileData?.fileUri === HTTP_PNG), true);

    const folded = openaiToGemini(
      {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "a", type: "function", function: { name: "one", arguments: "{}" } },
              { id: "b", type: "function", function: { name: "two", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "a", content: [{ type: "text", text: "first" }, { type: "image_url", image_url: { url: PNG } }] },
          { role: "tool", tool_call_id: "b", content: "second" },
          { role: "user", content: "thanks" },
        ],
      },
      GEMINI,
    );
    const foldedTurn = folded.contents[1];
    assert.equal(foldedTurn.role, "user");
    assert.equal(foldedTurn.parts.filter((part) => part.functionResponse).length, 2);
    assert.equal(foldedTurn.parts.some((part) => part.inlineData?.data === "AAAA"), true);
    assert.equal(foldedTurn.parts.some((part) => part.text === "thanks"), true);
  });

  it("H12 uses object tool arguments as Anthropic input and omits truncated or non-object leftovers", () => {
    const objectArgs = openaiToAnthropic(
      {
        messages: [{
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t1", type: "function", function: { name: "write_file", arguments: { path: "a.txt" } } }],
        }],
      },
      { model: "claude" },
    );
    const objectUse = objectArgs.messages[0].content.find((block) => block.type === "tool_use");
    assert.deepEqual(objectUse.input, { path: "a.txt" });
    assert.equal(Object.prototype.hasOwnProperty.call(objectUse.input, "raw"), false);

    const truncated = openaiToAnthropic(
      {
        messages: [{
          role: "assistant",
          content: "cut",
          tool_calls: [
            { id: "t1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt"}' } },
            { id: "t2", type: "function", function: { name: "write_file", arguments: '{"path":' } },
            { id: "t3", type: "function", function: { name: "write_file", arguments: '["nope"]' } },
          ],
        }],
      },
      { model: "claude" },
    );
    const uses = truncated.messages[0].content.filter((block) => block.type === "tool_use");
    assert.deepEqual(uses.map((block) => block.id), ["t1"]);
    assert.equal(JSON.stringify(truncated).includes('"raw"'), false);

    const frontObject = openaiResponseToAnthropic(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "t1", type: "function", function: { name: "lookup", arguments: { q: "a" } } }],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.equal(frontObject.content.some((block) => block.type === "tool_use" && block.input?.q === "a"), true);
    assert.equal(frontObject.stop_reason, "tool_use");

    const frontCut = openaiResponseToAnthropic(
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
    assert.equal(frontCut.content.some((block) => block.type === "tool_use"), false);
    assert.notEqual(frontCut.stop_reason, "tool_use");
  });

  it("H13 throws 400 for unsupported image URLs and never emits empty Anthropic content", () => {
    assert.throws(
      () => openaiToAnthropic(
        { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "ftp://cdn.example.test/a.png" } }] }] },
        { model: "claude" },
      ),
      (err) => err.status === 400,
    );
    assert.throws(
      () => openaiToAnthropic(
        { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "" } }] }] },
        { model: "claude" },
      ),
      (err) => err.status === 400,
    );
    assert.throws(
      () => openaiToAnthropic(
        {
          messages: [
            { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "shot", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "t1", content: [{ type: "image_url", image_url: { url: "file:///tmp/a.png" } }] },
          ],
        },
        { model: "claude" },
      ),
      (err) => err.status === 400,
    );

    const ok = openaiToAnthropic(
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: PNG } }, { type: "image_url", image_url: { url: HTTP_PNG } }] }] },
      { model: "claude" },
    );
    assert.equal(ok.messages[0].content.length > 0, true);
    assert.equal(ok.messages[0].content.some((block) => block.type === "image" && block.source?.type === "base64"), true);
    assert.equal(ok.messages[0].content.some((block) => block.type === "image" && block.source?.url === HTTP_PNG), true);
    assert.notDeepEqual(ok.messages[0].content, []);
  });

  it("M10 drops empty cache_control text, moves the mark, and 400s when nothing survives", () => {
    const moved = openaiToAnthropic(
      {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "hello" },
            { type: "text", text: "", cache_control: CACHE },
          ],
        }],
      },
      { model: "claude" },
    );
    const blocks = moved.messages[0].content;
    assert.equal(Array.isArray(blocks), true);
    assert.equal(blocks.some((block) => block.type === "text" && block.text === ""), false);
    assert.equal(blocks.some((block) => block.type === "text" && block.text === "hello" && marked(block)), true);

    const leading = openaiToAnthropic(
      {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "", cache_control: CACHE },
            { type: "image_url", image_url: { url: PNG } },
          ],
        }],
      },
      { model: "claude" },
    );
    assert.equal(leading.messages[0].content.some((block) => block.type === "text" && !block.text), false);
    assert.equal(leading.messages[0].content.some((block) => block.type === "image" && marked(block)), true);

    const piped = openaiToAnthropic(
      anthropicRequestToOpenAI({
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "prefix" },
            { type: "text", text: "", cache_control: CACHE },
          ],
        }],
      }),
      { model: "claude" },
    );
    assert.equal(piped.messages[0].content.some((block) => block.text === ""), false);
    assert.equal(piped.messages[0].content.some((block) => block.text === "prefix" && marked(block)), true);

    assert.throws(
      () => openaiToAnthropic(
        { messages: [{ role: "user", content: [{ type: "text", text: "", cache_control: CACHE }] }] },
        { model: "claude" },
      ),
      (err) => err.status === 400,
    );
  });

  it("M11 merges consecutive Gemini user/user and model/model turns, including plain text", () => {
    const users = openaiToGemini(
      {
        messages: [
          { role: "user", content: "hello" },
          { role: "user", content: "again" },
        ],
      },
      GEMINI,
    );
    assert.equal(users.contents.length, 1);
    assert.equal(users.contents[0].role, "user");
    assert.equal(users.contents[0].parts.some((part) => part.text === "hello"), true);
    assert.equal(users.contents[0].parts.some((part) => part.text === "again"), true);

    const models = openaiToGemini(
      {
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "one" },
          { role: "assistant", content: "two" },
        ],
      },
      GEMINI,
    );
    assert.equal(models.contents.length, 2);
    assert.equal(models.contents[1].role, "model");
    assert.equal(models.contents[1].parts.some((part) => part.text === "one"), true);
    assert.equal(models.contents[1].parts.some((part) => part.text === "two"), true);

    const afterTools = openaiToGemini(
      {
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "lookup", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_a", content: "{\"ok\":true}" },
          { role: "user", content: "see this" },
          { role: "user", content: "and continue" },
        ],
      },
      GEMINI,
    );
    assert.equal(afterTools.contents.length, 3);
    assert.equal(afterTools.contents[2].parts.some((part) => part.functionResponse), true);
    assert.equal(afterTools.contents[2].parts.some((part) => part.text === "see this"), true);
    assert.equal(afterTools.contents[2].parts.some((part) => part.text === "and continue"), true);
  });

  it("M12 omits Responses function_call items whose arguments are not a JSON object for any finish_reason", () => {
    const stopped = chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: "cut",
            tool_calls: [
              { id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":' } },
              { id: "c2", type: "function", function: { name: "write_file", arguments: '["nope"]' } },
              { id: "c3", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } },
            ],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.deepEqual(stopped.output.filter((item) => item.type === "function_call").map((item) => item.call_id), ["c3"]);

    const lengthCut = chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":' } }],
          },
          finish_reason: "length",
        }],
      },
      "auto",
    );
    assert.equal(lengthCut.output.some((item) => item.type === "function_call"), false);

    const objectArgs = chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c9", type: "function", function: { name: "lookup", arguments: { q: "z" } } }],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    assert.equal(objectArgs.output.some((item) => item.type === "function_call" && item.call_id === "c9"), true);
  });

  it("M13 maps content_filter to Anthropic refusal instead of end_turn", () => {
    const converted = openaiResponseToAnthropic(
      {
        choices: [{ message: { role: "assistant", content: "blocked" }, finish_reason: "content_filter" }],
      },
      "auto",
    );
    assert.notEqual(converted.stop_reason, "end_turn");
    assert.equal(converted.stop_reason, "refusal");

    const lengthStop = openaiResponseToAnthropic(
      { choices: [{ message: { role: "assistant", content: "cut" }, finish_reason: "length" }] },
      "auto",
    );
    assert.equal(lengthStop.stop_reason, "max_tokens");
  });

  it("M14 caps resolved Anthropic max_tokens with provider.maxOutputTokens", () => {
    const capped = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], max_tokens: 32 },
      { model: "claude", maxOutputTokens: 8 },
    );
    assert.equal(capped.max_tokens, 8);

    const completion = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], max_completion_tokens: 16 },
      { model: "claude", maxOutputTokens: 8 },
    );
    assert.equal(completion.max_tokens, 8);

    const under = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], max_tokens: 4 },
      { model: "claude", maxOutputTokens: 8 },
    );
    assert.equal(under.max_tokens, 4);

    const uncapped = openaiToAnthropic(
      { messages: [{ role: "user", content: "hi" }], max_tokens: 32 },
      { model: "claude" },
    );
    assert.equal(uncapped.max_tokens, 32);
  });

  it("M15 sets finish_reason tool_calls only when converted tool calls survive", () => {
    const emptyTools = anthropicToOpenAI(
      {
        content: [{ type: "text", text: "no tools" }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      "claude",
    );
    assert.equal(emptyTools.choices[0].message.tool_calls, undefined);
    assert.notEqual(emptyTools.choices[0].finish_reason, "tool_calls");

    const withTools = anthropicToOpenAI(
      {
        content: [{ type: "tool_use", id: "t1", name: "lookup", input: { q: "a" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      "claude",
    );
    assert.equal(withTools.choices[0].message.tool_calls.length, 1);
    assert.equal(withTools.choices[0].finish_reason, "tool_calls");

    const lengthStop = anthropicToOpenAI(
      { content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" },
      "claude",
    );
    assert.equal(lengthStop.choices[0].finish_reason, "length");
  });

  it("L5 skips or 400s null tool_calls entries without throwing 500", () => {
    resetThoughtSignatures();
    assert.doesNotThrow(() => applyThoughtSignatures(
      {
        messages: [{
          role: "assistant",
          content: null,
          tool_calls: [null, { id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        }],
      },
      { dialect: "gemini", model: "gemini-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    ));
    const signed = applyThoughtSignatures(
      {
        messages: [{
          role: "assistant",
          content: null,
          tool_calls: [null, { id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        }],
      },
      { dialect: "gemini", model: "gemini-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    );
    assert.equal(signed.messages[0].tool_calls.every((call) => call && typeof call === "object"), true);
    assert.equal(signed.messages[0].tool_calls[0].extra_content.google.thought_signature, "skip_thought_signature_validator");

    assert.doesNotThrow(() => captureThoughtSignatures([null, { id: "c2", extra_content: { google: { thought_signature: "sig-2" } } }]));

    const geminiCall = () => openaiToGemini(
      {
        messages: [{
          role: "assistant",
          content: null,
          tool_calls: [null, { id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        }],
      },
      GEMINI,
    );
    let geminiPayload;
    try {
      geminiPayload = geminiCall();
    } catch (err) {
      assert.equal(err.status, 400);
      geminiPayload = null;
    }
    if (geminiPayload) {
      const calls = geminiPayload.contents[0].parts.filter((part) => part.functionCall);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].functionCall.name, "lookup");
    }

    const anthropicCall = () => openaiToAnthropic(
      {
        messages: [{
          role: "assistant",
          content: null,
          tool_calls: [null, { id: "t1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        }],
      },
      { model: "claude" },
    );
    let anthropicPayload;
    try {
      anthropicPayload = anthropicCall();
    } catch (err) {
      assert.equal(err.status, 400);
      anthropicPayload = null;
    }
    if (anthropicPayload) {
      const uses = anthropicPayload.messages[0].content.filter((block) => block.type === "tool_use");
      assert.equal(uses.length, 1);
      assert.equal(uses[0].id, "t1");
    }

    const responsesCall = () => chatResponseToResponses(
      {
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [null, { id: "c1", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } }],
          },
          finish_reason: "tool_calls",
        }],
      },
      "auto",
    );
    let responsesPayload;
    try {
      responsesPayload = responsesCall();
    } catch (err) {
      assert.equal(err.status, 400);
      responsesPayload = null;
    }
    if (responsesPayload) {
      assert.equal(responsesPayload.output.some((item) => item.type === "function_call" && item.call_id === "c1"), true);
    }
  });

  it("L6 initializes Anthropic SSE usage state before message_delta writes", () => {
    const state = {};
    assert.doesNotThrow(() => anthropicSseToOpenAIChunks(
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4, cache_read_input_tokens: 2 } },
      "claude",
      state,
    ));
    const chunk = anthropicSseToOpenAIChunks(
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4, input_tokens: 9 } },
      "claude",
      {},
    );
    assert.equal(chunk.choices[0].finish_reason, "stop");
    assert.equal(chunk.usage.completion_tokens, 4);
    assert.equal(chunk.usage.prompt_tokens, 9);
    assert.equal(typeof state.usage, "object");

    const started = {};
    anthropicSseToOpenAIChunks(
      { type: "message_start", message: { id: "m1", usage: { input_tokens: 3, cache_read_input_tokens: 1 } } },
      "claude",
      started,
    );
    const afterStart = anthropicSseToOpenAIChunks(
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 2 } },
      "claude",
      started,
    );
    assert.equal(afterStart.usage.prompt_tokens, 3);
    assert.equal(afterStart.usage.completion_tokens, 2);
    assert.equal(afterStart.choices[0].finish_reason, "length");
  });

  it("H11 convertGeminiSseOnce still converts a native Gemini SSE payload once", () => {
    const converted = convertGeminiSseOnce(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      })}\n\n`,
      "gemini-flash",
      GEMINI,
    );
    assert.equal(Array.isArray(converted.chunks), true);
    assert.equal(converted.assembled.choices[0].message.content, "ok");
  });
});
