import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";
import {
  lookupThoughtSignature,
  resetThoughtSignatures,
} from "../src/adapters/openai.js";
import {
  openaiToGemini,
  geminiToOpenAI,
  geminiChunkToOpenAI,
  convertGeminiSseOnce,
} from "../src/adapters/gemini.js";

const GEMINI_PROVIDER = {
  dialect: "gemini",
  model: "gemini-flash",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  extraBody: {},
};

function sseFrom(payloads) {
  return payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("");
}

function chunkToolCalls(converted) {
  const calls = [];
  for (const item of converted.chunks || []) {
    const deltaCalls = item?.chunk?.choices?.[0]?.delta?.tool_calls;
    if (Array.isArray(deltaCalls)) calls.push(...deltaCalls);
  }
  return calls;
}

describe("fix wave 2 gemini", () => {
  let home;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave2-gemini-"));
    process.env.STINGYROUTE_HOME = home;
    setStatePath(path.join(home, "state.json"));
    setImageCachePath(path.join(home, "image-cache.json"));
    resetMemoryForTests();
    resetImageCacheForTests();
  });

  after(() => {
    resetThoughtSignatures();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetThoughtSignatures();
  });

  it("H6 native Gemini SSE conversion emits stable tool_call ids once and records unsigned siblings as null", () => {
    const sseText = sseFrom([
      {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: "sig-parallel" },
                { functionCall: { name: "count", args: { n: 2 } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
      },
    ]);

    const converted = convertGeminiSseOnce(sseText, "gemini-flash", GEMINI_PROVIDER);
    const clientCalls = chunkToolCalls(converted);
    const assembledCalls = converted.assembled?.choices?.[0]?.message?.tool_calls || [];

    assert.equal(clientCalls.length, 2);
    assert.equal(assembledCalls.length, 2);
    assert.equal(typeof clientCalls[0].id, "string");
    assert.equal(typeof clientCalls[1].id, "string");
    assert.notEqual(clientCalls[0].id, clientCalls[1].id);
    assert.equal(clientCalls[0].id, assembledCalls[0].id);
    assert.equal(clientCalls[1].id, assembledCalls[1].id);
    assert.equal(clientCalls[0].thoughtSignature, "sig-parallel");
    assert.equal(assembledCalls[0].extra_content.google.thought_signature, "sig-parallel");
    assert.equal(assembledCalls[1].thoughtSignature, undefined);
    assert.equal(lookupThoughtSignature(assembledCalls[0].id), "sig-parallel");
    assert.equal(lookupThoughtSignature(assembledCalls[1].id), null);

    const reused = converted;
    assert.equal(reused.assembled.choices[0].message.tool_calls[0].id, clientCalls[0].id);
    assert.equal(reused.assembled.choices[0].message.tool_calls[1].id, clientCalls[1].id);
    assert.equal(converted.assembled.usage.prompt_tokens, 8);
  });

  it("H8 maps https image_url parts to Gemini fileData and keeps data URLs as inlineData", () => {
    const remote = openaiToGemini(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe" },
              { type: "image_url", image_url: { url: "https://cdn.example.test/cat.png" } },
              { type: "image_url", image_url: { url: "http://cdn.example.test/dog.jpg" } },
            ],
          },
        ],
      },
      GEMINI_PROVIDER,
    );
    const parts = remote.contents[0].parts;
    assert.equal(parts.some((part) => part.fileData?.fileUri === "https://cdn.example.test/cat.png"), true);
    assert.equal(parts.find((part) => part.fileData?.fileUri === "https://cdn.example.test/cat.png").fileData.mimeType, "image/png");
    assert.equal(parts.some((part) => part.fileData?.fileUri === "http://cdn.example.test/dog.jpg"), true);
    assert.equal(parts.find((part) => part.fileData?.fileUri === "http://cdn.example.test/dog.jpg").fileData.mimeType, "image/jpeg");
    assert.equal(parts.filter((part) => part.inlineData || part.fileData).length, 2);

    const inline = openaiToGemini(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }],
          },
        ],
      },
      GEMINI_PROVIDER,
    );
    assert.deepEqual(inline.contents[0].parts[0].inlineData, { mimeType: "image/png", data: "AAA" });
    assert.equal(inline.contents[0].parts[0].fileData, undefined);

    assert.throws(
      () =>
        openaiToGemini(
          {
            messages: [
              {
                role: "user",
                content: [{ type: "image_url", image_url: { url: "ftp://cdn.example.test/secret.png" } }],
              },
            ],
          },
          GEMINI_PROVIDER,
        ),
      /unsupported image_url/i,
    );
  });

  it("H9 stripSchemaKeys keeps user properties named strict and additionalProperties", () => {
    const payload = openaiToGemini(
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              parameters: {
                $schema: "http://json-schema.org",
                type: "object",
                additionalProperties: false,
                strict: true,
                properties: {
                  additionalProperties: { type: "string" },
                  strict: { type: "boolean" },
                  nested: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      strict: { type: "number" },
                    },
                  },
                  q: { type: "string" },
                },
              },
            },
          },
        ],
      },
      { ...GEMINI_PROVIDER, stripStrictSchema: true },
    );
    const params = payload.tools[0].functionDeclarations[0].parameters;
    assert.equal(params.$schema, undefined);
    assert.equal(params.additionalProperties, undefined);
    assert.equal(params.strict, undefined);
    assert.equal(params.properties.additionalProperties.type, "string");
    assert.equal(params.properties.strict.type, "boolean");
    assert.equal(params.properties.q.type, "string");
    assert.equal(params.properties.nested.additionalProperties, undefined);
    assert.equal(params.properties.nested.properties.strict.type, "number");
  });

  it("H11 skips thought parts when building visible OpenAI assistant content", () => {
    const openai = geminiToOpenAI(
      {
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: "internal chain of thought" }, { text: "visible answer" }],
            },
            finishReason: "STOP",
          },
        ],
      },
      "gemini-flash",
    );
    assert.equal(openai.choices[0].message.content, "visible answer");

    const chunk = geminiChunkToOpenAI(
      {
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: "internal chain of thought" }, { text: "visible answer" }],
            },
          },
        ],
      },
      "gemini-flash",
      {},
    );
    assert.equal(chunk.choices[0].delta.content, "visible answer");
  });

  it("M10 maps tool_choice, top_p, and stop onto Gemini toolConfig and generationConfig", () => {
    const required = openaiToGemini(
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }],
        tool_choice: "required",
        top_p: 0.4,
        stop: ["END", "HALT"],
      },
      GEMINI_PROVIDER,
    );
    assert.deepEqual(required.toolConfig, { functionCallingConfig: { mode: "ANY" } });
    assert.equal(required.generationConfig.topP, 0.4);
    assert.deepEqual(required.generationConfig.stopSequences, ["END", "HALT"]);

    const named = openaiToGemini(
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }],
        tool_choice: { type: "function", function: { name: "lookup" } },
        stop: "END",
        top_p: 0,
      },
      GEMINI_PROVIDER,
    );
    assert.deepEqual(named.toolConfig, {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] },
    });
    assert.deepEqual(named.generationConfig.stopSequences, ["END"]);
    assert.equal(named.generationConfig.topP, 0);

    const none = openaiToGemini(
      {
        messages: [{ role: "user", content: "hi" }],
        tool_choice: "none",
      },
      GEMINI_PROVIDER,
    );
    assert.deepEqual(none.toolConfig, { functionCallingConfig: { mode: "NONE" } });

    const auto = openaiToGemini(
      {
        messages: [{ role: "user", content: "hi" }],
        tool_choice: "auto",
      },
      GEMINI_PROVIDER,
    );
    assert.deepEqual(auto.toolConfig, { functionCallingConfig: { mode: "AUTO" } });
  });

  it("M11 maps SAFETY RECITATION and BLOCKLIST finish reasons to content_filter", () => {
    for (const reason of ["SAFETY", "RECITATION", "BLOCKLIST"]) {
      const openai = geminiToOpenAI(
        { candidates: [{ finishReason: reason, content: { parts: [{ text: "" }] } }] },
        "gemini-flash",
      );
      assert.equal(openai.choices[0].finish_reason, "content_filter");
    }
    assert.equal(
      geminiToOpenAI({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }, "gemini-flash").choices[0]
        .finish_reason,
      "stop",
    );
    assert.equal(
      geminiToOpenAI({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "cut" }] } }] }, "gemini-flash")
        .choices[0].finish_reason,
      "length",
    );

    const chunk = geminiChunkToOpenAI(
      { candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] },
      "gemini-flash",
      {},
    );
    assert.equal(chunk.choices[0].finish_reason, "content_filter");
  });

  it("M17 merges consecutive user text and images after functionResponse onto the same user turn", () => {
    const payload = openaiToGemini(
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_a", type: "function", function: { name: "lookup", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call_a", content: "{\"ok\":true}" },
          {
            role: "user",
            content: [
              { type: "text", text: "see this" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
            ],
          },
          { role: "user", content: "and continue" },
        ],
      },
      GEMINI_PROVIDER,
    );

    const toolTurn = payload.contents[2];
    assert.equal(toolTurn.role, "user");
    assert.equal(toolTurn.parts[0].functionResponse.name, "lookup");
    assert.equal(toolTurn.parts.some((part) => part.text === "see this"), true);
    assert.deepEqual(toolTurn.parts.find((part) => part.inlineData)?.inlineData, { mimeType: "image/png", data: "AAA" });
    assert.equal(toolTurn.parts.some((part) => part.text === "and continue"), true);
    assert.equal(payload.contents.length, 3);
  });

  it("L11 openaiToGemini tolerates null body, null messages, and a missing provider", () => {
    assert.doesNotThrow(() => openaiToGemini(null));
    const empty = openaiToGemini(null);
    assert.equal(empty && typeof empty === "object", true);
    assert.equal(Array.isArray(empty.contents), true);

    assert.doesNotThrow(() => openaiToGemini({ messages: [null] }));
    const skipped = openaiToGemini({ messages: [null, { role: "user", content: "hi" }] });
    assert.equal(skipped.contents.length, 1);
    assert.equal(skipped.contents[0].parts[0].text, "hi");

    assert.doesNotThrow(() => openaiToGemini({ messages: [{ role: "user", content: "hi" }] }));
    const noProvider = openaiToGemini({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(noProvider.contents[0].role, "user");

    assert.doesNotThrow(() => openaiToGemini(null, null));
    assert.doesNotThrow(() => convertGeminiSseOnce(null, "gemini-flash", null));
  });
});
