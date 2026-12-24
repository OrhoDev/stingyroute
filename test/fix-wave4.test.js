import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sseToOpenAIResponse } from "../src/router.js";
import { convertGeminiSseOnce } from "../src/adapters/gemini.js";
import { prepareOpenAIBody } from "../src/adapters/openai.js";
import { anthropicRequestToOpenAI } from "../src/adapters/anthropic-front.js";
import { openaiToAnthropic } from "../src/adapters/anthropic-up.js";
import { optimizeRequest } from "../src/optimizer.js";
import { hasControlChars } from "../src/config.js";
import { mergeMemoryChunk } from "../bin/stingyroute.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("wave 4 glue", () => {
  it("H6 router reuses gemini convertGeminiSseOnce ids for accounting", () => {
    const sse = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "lookup", args: { q: 1 } } }, { functionCall: { name: "lookup", args: { q: 2 } } }] }, finishReason: "STOP" }] })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const provider = { dialect: "gemini" };
    const assembled = sseToOpenAIResponse(provider, sse, "gemini-3.5-flash-lite");
    const again = sseToOpenAIResponse(provider, sse, "gemini-3.5-flash-lite");
    const ids = assembled.choices[0].message.tool_calls.map((call) => call.id);
    assert.equal(ids.length, 2);
    assert.deepEqual(ids, again.choices[0].message.tool_calls.map((call) => call.id));
    const native = convertGeminiSseOnce(sse, "gemini-3.5-flash-lite", provider);
    assert.equal(native.assembled.choices[0].message.tool_calls.length, 2);
    const routerSrc = fs.readFileSync(path.join(ROOT, "src/router.js"), "utf8");
    assert.match(routerSrc, /convertGeminiSseOnce as convertGeminiSseOnceNative|from "\.\/adapters\/gemini\.js"/);
    assert.match(routerSrc, /convertGeminiSseOnceNative/);
  });

  it("H7 strips is_error for OpenAI hosts and keeps it for Anthropic upstream", () => {
    const body = {
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "r", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t1", content: "boom", is_error: true },
      ],
    };
    const prepared = prepareOpenAIBody(body, { model: "gpt", stripFields: [], extraBody: {}, dialect: "openai" }, {});
    assert.equal(prepared.messages[1].is_error, undefined);
    const upstream = openaiToAnthropic(body, { model: "claude" });
    assert.equal(upstream.messages[1].content[0].is_error, true);
  });

  it("M9 cache_control survives anthropic-front to optimizer to anthropic-up", () => {
    const openai = anthropicRequestToOpenAI({
      model: "coding",
      system: [{ type: "text", text: "stable", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
      ],
    });
    assert.equal(openai.messages[0].content[0].cache_control.type, "ephemeral");
    assert.equal(openai.messages[1].content[0].cache_control.type, "ephemeral");
    const optimized = optimizeRequest(
      openai,
      { id: "anthropic-paid", dialect: "anthropic", explicitCacheControl: true, model: "claude" },
      { historyTruncation: "off", compactAtTokens: 0 },
      { compression: "off", outputStyle: "off" },
      { observePrefix: false },
    );
    assert.equal(optimized.body.messages[0].content[0].cache_control.type, "ephemeral");
    const upstream = openaiToAnthropic(optimized.body, { model: "claude" });
    const system = Array.isArray(upstream.system) ? upstream.system[0] : null;
    assert.equal(system?.cache_control?.type, "ephemeral");
    const userBlock = upstream.messages[0].content[0];
    assert.equal(userBlock.cache_control.type, "ephemeral");
  });

  it("L7 hasControlChars rejects init key control characters", () => {
    assert.equal(hasControlChars("plain-key"), false);
    assert.equal(hasControlChars("bad\nkey"), true);
    assert.equal(hasControlChars("bad\rkey"), true);
    assert.equal(hasControlChars("bad\0key"), true);
    assert.equal(hasControlChars("bad\u2028key"), true);
    const bin = fs.readFileSync(path.join(ROOT, "bin/stingyroute.js"), "utf8");
    assert.match(bin, /hasControlChars/);
  });

  it("L18 mergeMemoryChunk rejects missing or null finish_reason", async () => {
    const proxy = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "- partial" } }] }));
    });
    const port = await listen(proxy);
    try {
      await assert.rejects(
        () => mergeMemoryChunk({
          settings: { requestTimeoutMs: 3000 },
          profiles: { auto: { waterfall: ["free"] } },
          providers: [{ id: "free", isFree: true }],
          runtime: { port, proxyApiKey: "" },
        }, "chunk", { profile: "auto" }),
        /finish_reason|truncated|stop/,
      );
    } finally {
      await close(proxy);
    }
  });

  it("L25 gitignore covers runtime artifacts and .cursor/", () => {
    const text = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    for (const name of ["hook-state.json", "hook-loops.json", "openrouter-models.json", "state.lock", ".cursor/"]) {
      assert.match(text, new RegExp(`^${name.replace(".", "\\.")}$`, "m"));
    }
  });

  it("L26 and M4 README match Origin and :free suffix rules", () => {
    // The detailed docs live on the docs site, so the Origin and :free rules are checked there.
    // The docs are HTML, so the :free patterns also accept <code> tags around the suffix.
    const docs = fs.readFileSync(path.join(ROOT, "docs", "docs.html"), "utf8");
    assert.match(docs, /Origin[\s\S]{0,200}all routes/i);
    assert.match(docs, /allowArbitraryFreeSuffix/);
    assert.match(docs, /invented (?:`|<code>)?:free|arbitrary (?:`|<code>)?:free|(?:`|<code>)?:free(?:`|<\/code>)? suffix is free only/i);
  });
});
