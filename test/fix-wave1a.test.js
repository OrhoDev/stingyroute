import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import {
  setStatePath,
  resetMemoryForTests,
  loadState,
  paidSpendToday,
  recordCompletion,
  reserveBudget,
  paidRequestInFlight,
  flushStateSync,
  scheduleSave,
  reservedBudgetKeyCount,
} from "../src/state.js";
import {
  parseUsage,
  prepareOpenAIBody,
  applyThoughtSignatures,
  resetThoughtSignatures,
  captureThoughtSignatures,
  lookupThoughtSignature,
  callOpenAI,
  openaiHeaders,
} from "../src/adapters/openai.js";
import {
  resolveCost,
  billedUsageParts,
  resolveRoute,
  routeChat,
  effectiveRoutingMode,
  isForwardedModelFree,
  sseToOpenAIResponse,
  selectCandidates,
} from "../src/router.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function jsonOk(res, content = "ok", extras = {}) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: extras.id || "gen-1",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: extras.usage || { prompt_tokens: 10, completion_tokens: 2 },
  }));
}

function provider(id, port, extras = {}) {
  return {
    id,
    dialect: extras.dialect || "openai",
    baseUrl: extras.baseUrl || `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: "MOCK_KEY",
    model: extras.model || id,
    modelPrefixes: extras.modelPrefixes || [],
    freeModels: extras.freeModels,
    freeSuffix: extras.freeSuffix,
    allowArbitraryFreeSuffix: extras.allowArbitraryFreeSuffix,
    isFree: extras.isFree === true,
    local: extras.local === true ? true : extras.local === false ? false : undefined,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: extras.supportsVision !== false,
    supportsSystemRole: true,
    enabled: extras.enabled !== false,
    inputCostPer1M: extras.inputCostPer1M ?? (extras.isFree ? 0 : 1),
    outputCostPer1M: extras.outputCostPer1M ?? (extras.isFree ? 0 : 1),
    resetUtcHour: 0,
    maxBodyBytes: extras.maxBodyBytes,
    passthroughPrefixMap: extras.passthroughPrefixMap,
    stripFields: extras.stripFields,
    extraBody: extras.extraBody,
    stripStrictSchema: extras.stripStrictSchema,
  };
}

function runtime(blobDir) {
  return {
    host: "127.0.0.1",
    port: 0,
    proxyApiKey: "",
    tunnel: false,
    maxBodyBytes: 1e6,
    blobSpilloverDir: blobDir,
    dailyBudgetDefault: 1,
  };
}

describe("fix wave 1a", () => {
  let home;
  let blobDir;
  const temps = [];

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave1a-"));
    blobDir = path.join(home, "blobs");
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    setImageCachePath(path.join(home, "image-cache.json"));
    resetMemoryForTests();
    resetImageCacheForTests();
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    resetThoughtSignatures();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first */ }
  });

  after(() => {
    resetMemoryForTests();
    resetThoughtSignatures();
    for (const dir of temps) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("C1 negative prompt/completion tokens must not record negative spend or bypass dailyBudgetUsd", async () => {
    let hits = 0;
    const upstream = await startMock(async (req, res) => {
      await readBody(req);
      hits += 1;
      const usage = hits === 1
        ? { prompt_tokens: -1000000, completion_tokens: -1000000 }
        : { prompt_tokens: 2_000_000, completion_tokens: 0 };
      jsonOk(res, "paid", { usage });
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port, { model: "paid-model", isFree: false, inputCostPer1M: 1, outputCostPer1M: 1 })],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const first = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "paid-model", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(first.status, 200);
      const spend = paidSpendToday(loadState(), "default", "auto");
      assert.equal(Number.isFinite(spend), true);
      assert.equal(spend >= 0, true);
      const second = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "paid-model", messages: [{ role: "user", content: "again" }] }),
      });
      assert.equal(second.status, 200);
      const after = paidSpendToday(loadState(), "default", "auto");
      assert.equal(after >= 1, true);
      const third = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "paid-model", messages: [{ role: "user", content: "third" }] }),
      });
      assert.equal(third.status, 429);
      assert.equal((await third.json()).error.type, "budget_exceeded");
      assert.equal(hits, 2);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("H5 prompt_tokens 1e309 must not set spend to Infinity or cap the day", async () => {
    const upstream = await startMock(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"id":"inf","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1e309,"completion_tokens":1}}');
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port, { model: "paid-model", isFree: false, inputCostPer1M: 1, outputCostPer1M: 1 })],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const first = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "paid-model", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(first.status, 200);
      const spend = paidSpendToday(loadState(), "default", "auto");
      assert.equal(Number.isFinite(spend), true);
      assert.equal(spend >= 0, true);
      assert.notEqual(spend, Infinity);
      const second = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "paid-model", messages: [{ role: "user", content: "again" }] }),
      });
      assert.equal(second.status, 200);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("L10 prompt_tokens 100 with cached_tokens -50 must not inflate estimated input", () => {
    const parsed = parseUsage({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: -50 } });
    assert.equal(parsed.prompt, 100);
    assert.equal(parsed.cached >= 0, true);
    assert.equal(Number.isFinite(parsed.cached), true);
    const parts = billedUsageParts(parsed);
    assert.equal(parts.uncached <= 100, true);
    assert.equal(parts.promptTokens <= 100, true);
    const resolved = resolveCost({ inputCostPer1M: 1, outputCostPer1M: 1 }, parsed);
    assert.equal(Number.isFinite(resolved.costUsd), true);
    assert.equal(resolved.costUsd >= 0, true);
    assert.equal(resolved.costUsd <= 101 / 1_000_000, true);
  });

  it("C1/H5/L10 parseUsage, resolveCost, and addSpend refuse non-finite or negative values", () => {
    const parsed = parseUsage({
      prompt_tokens: -5,
      completion_tokens: Number.NaN,
      cached_tokens: Infinity,
      cache_write_tokens: -2,
      cost: -1,
    });
    for (const key of ["prompt", "completion", "cached", "cacheWrite"]) {
      assert.equal(Number.isFinite(parsed[key]), true, key);
      assert.equal(parsed[key] >= 0, true, key);
    }
    const negative = resolveCost({ inputCostPer1M: 1, outputCostPer1M: 1 }, { prompt: 1, completion: 1, cost: -9 });
    assert.equal(negative.costUsd >= 0, true);
    const infinite = resolveCost({ inputCostPer1M: 1, outputCostPer1M: 1 }, { prompt: Infinity, completion: 1 });
    assert.equal(Number.isFinite(infinite.costUsd), true);
    const state = loadState();
    recordCompletion(state, {
      isFree: false,
      costUsd: -3,
      costSource: "estimated",
      agent: "default",
      profile: "auto",
      provider: "paid",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    });
    assert.equal(paidSpendToday(state, "default", "auto") >= 0, true);
    recordCompletion(state, {
      isFree: false,
      costUsd: Infinity,
      costSource: "estimated",
      agent: "default",
      profile: "auto",
      provider: "paid",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    });
    assert.equal(Number.isFinite(paidSpendToday(state, "default", "auto")), true);
  });

  it("C3 cold-cache Gemini replay injects skip sentinel only on index 0 and leaves later unsigned siblings untouched", () => {
    resetThoughtSignatures();
    const gemini = {
      dialect: "openai",
      model: "gemini-3.5-flash-lite",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    };
    const replay = applyThoughtSignatures(
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" }, extra_content: { google: { thought_signature: "sig-live" } } },
              { id: "call_2", type: "function", function: { name: "lookup", arguments: "{}" } },
            ],
          },
        ],
      },
      gemini,
    );
    assert.equal(replay.messages[0].tool_calls[0].extra_content.google.thought_signature, "sig-live");
    assert.equal(replay.messages[0].tool_calls[1].extra_content, undefined);

    resetThoughtSignatures();
    const bothMiss = applyThoughtSignatures(
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "miss_1", type: "function", function: { name: "a", arguments: "{}" } },
              { id: "miss_2", type: "function", function: { name: "b", arguments: "{}" } },
            ],
          },
        ],
      },
      gemini,
    );
    assert.equal(bothMiss.messages[0].tool_calls[0].extra_content.google.thought_signature, "skip_thought_signature_validator");
    assert.equal(bothMiss.messages[0].tool_calls[1].extra_content, undefined);

    captureThoughtSignatures([
      { id: "warm_1", extra_content: { google: { thought_signature: "sig-warm" } } },
      { id: "warm_2" },
    ]);
    assert.equal(lookupThoughtSignature("warm_1"), "sig-warm");
    assert.equal(lookupThoughtSignature("warm_2"), null);
    const warm = applyThoughtSignatures(
      { messages: [{ role: "assistant", tool_calls: [{ id: "warm_1" }, { id: "warm_2" }] }] },
      gemini,
    );
    assert.equal(warm.messages[0].tool_calls[0].extra_content.google.thought_signature, "sig-warm");
    assert.equal(warm.messages[0].tool_calls[1].extra_content, undefined);
  });

  it("H2 gemini-3.1-pro with only gemini-free returns 404 and never forwards the paid name; free-only still 429", async () => {
    let geminiHits = 0;
    let seen = "";
    const gemini = await startMock(async (req, res) => {
      geminiHits += 1;
      const raw = await readBody(req);
      seen = JSON.parse(raw || "{}").model;
      jsonOk(res, "gemini");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free"] } },
      providers: [provider("gemini-free", gemini.port, { model: "gemini-3.5-flash-lite", modelPrefixes: ["gemini-"], isFree: true, local: false })],
      runtime: runtime(blobDir),
    };
    const resolved = resolveRoute(config, { model: "gemini-3.1-pro" }, {});
    assert.equal(resolved.error?.status, 404);
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-3.1-pro", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error.code, "model_not_found");
      assert.equal(geminiHits, 0);
      assert.notEqual(seen, "gemini-3.1-pro");

      const blocked = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
        body: JSON.stringify({ model: "gemini-3.1-pro", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error.type, "free_only");
      assert.equal(geminiHits, 0);
    } finally {
      await close(proxy);
      await close(gemini.server);
    }
  });

  it("H3 slash :free slugs route to enabled free providers that honor :free", async () => {
    let seen = "";
    const free = await startMock(async (req, res) => {
      const raw = await readBody(req);
      seen = JSON.parse(raw || "{}").model;
      jsonOk(res, "free");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["openrouter-free", "vaaya-free"] } },
      providers: [
        provider("openrouter-free", free.port, {
          model: "openrouter/free",
          isFree: true,
          local: false,
          baseUrl: "https://openrouter.ai/api/v1",
          allowArbitraryFreeSuffix: true,
        }),
        provider("vaaya-free", free.port, { model: "deepseek/deepseek-v4.1-flash:free", isFree: true, local: false }),
      ],
      runtime: runtime(blobDir),
    };
    config.providers[0].baseUrl = `http://127.0.0.1:${free.port}/v1`;
    config.providers[0].freeSuffix = true;
    const llama = resolveRoute(config, { model: "meta/llama:free" }, {});
    assert.equal(llama.routeType, "passthrough");
    assert.equal(llama.providers.some((item) => item.id === "openrouter-free"), true);
    assert.equal(llama.forwardModel, "meta/llama:free");
    const oss = resolveRoute(config, { model: "openai/gpt-oss-120b:free" }, {});
    assert.equal(oss.providers.some((item) => item.id === "openrouter-free" || item.id === "vaaya-free"), true);
    const exact = resolveRoute(config, { model: "openrouter/free" }, {});
    assert.equal(exact.providers[0].id, "openrouter-free");
    const explicit = resolveRoute(config, { model: "openrouter-free/meta/llama:free" }, {});
    assert.equal(explicit.providers[0].id, "openrouter-free");
    assert.equal(explicit.forwardModel, "meta/llama:free");

    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "meta/llama:free", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(seen, "meta/llama:free");
      const named = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openrouter-free/meta/llama:free", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(named.status, 200);
    } finally {
      await close(proxy);
      await close(free.server);
    }
  });

  it("H4 global paid-only overrides a free-only profile; X-Stingy-Free-Only stays highest priority", async () => {
    let freeHits = 0;
    let paidHits = 0;
    const free = await startMock(async (req, res) => {
      await readBody(req);
      freeHits += 1;
      jsonOk(res, "free");
    });
    const paid = await startMock(async (req, res) => {
      await readBody(req);
      paidHits += 1;
      jsonOk(res, "paid");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, globalFreeTierMode: "paid-only" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["free", "paid"] },
        free: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-only", waterfall: ["free", "paid"] },
      },
      providers: [
        provider("free", free.port, { model: "free-model", isFree: true }),
        provider("paid", paid.port, { model: "paid-model", isFree: false }),
      ],
      runtime: runtime(blobDir),
    };
    assert.equal(effectiveRoutingMode(config, config.profiles.free, {}), "paid-only");
    assert.equal(effectiveRoutingMode(config, config.profiles.free, { "x-stingy-free-only": "1" }), "free-only");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "free", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "paid");
      assert.equal(freeHits, 0);
      assert.equal(paidHits, 1);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("H6 Gemini stream conversion reuses the same chunk IDs and usage for accounting and the client", async () => {
    const signature = "sig-stream-live";
    let replayBody = null;
    const gemini = await startMock(async (req, res) => {
      const raw = await readBody(req);
      if (String(req.url || "").includes("streamGenerateContent")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({
          candidates: [{
            content: { parts: [{ functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: signature }] },
            finishReason: "STOP",
          }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
        })}\n\n`);
        return;
      }
      replayBody = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 },
      }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["gem"] } },
      providers: [{
        ...provider("gem", gemini.port, { model: "gemini-flash", isFree: true }),
        dialect: "gemini",
        baseUrl: `http://127.0.0.1:${gemini.port}`,
      }],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const streamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "use tool" }] }),
      });
      const sse = await streamed.text();
      assert.equal(streamed.status, 200);
      const ids = [];
      for (const line of sse.split(/\r?\n/)) {
        if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
        const parsed = JSON.parse(line.slice(5).trim());
        const call = parsed.choices?.[0]?.delta?.tool_calls?.[0];
        if (call?.id) ids.push(call.id);
      }
      assert.equal(ids.length >= 1, true);
      const clientId = ids[0];
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].prompt, 4);
      const assembled = sseToOpenAIResponse(config.providers[0], `data: ${JSON.stringify({
        candidates: [{
          content: { parts: [{ functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: signature }] },
          finishReason: "STOP",
        }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
      })}\n\n`, "gemini-flash");
      const assembledAgain = sseToOpenAIResponse(config.providers[0], `data: ${JSON.stringify({
        candidates: [{
          content: { parts: [{ functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: signature }] },
          finishReason: "STOP",
        }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
      })}\n\n`, "gemini-flash");
      assert.equal(assembled.choices[0].message.tool_calls[0].id, assembledAgain.choices[0].message.tool_calls[0].id);
      assert.equal(assembled.usage.prompt_tokens, 4);

      const replay = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [
            { role: "user", content: "use tool" },
            { role: "assistant", content: null, tool_calls: [{ id: clientId, type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
            { role: "tool", tool_call_id: clientId, content: "{\"ok\":true}" },
          ],
        }),
      });
      assert.equal(replay.status, 200);
      const forwardedSig = replayBody?.contents?.flatMap((item) => item.parts || []).find((part) => part.functionCall)?.thoughtSignature;
      assert.equal(forwardedSig, signature);
    } finally {
      await close(proxy);
      await close(gemini.server);
    }
  });

  it("L11 openai adapter entry points tolerate null or missing provider/body", async () => {
    assert.doesNotThrow(() => parseUsage(null));
    const parsed = parseUsage(null);
    assert.equal(parsed.prompt, 0);
    assert.equal(parsed.completion, 0);
    assert.doesNotThrow(() => applyThoughtSignatures(null, null));
    assert.equal(applyThoughtSignatures(null, null), null);
    assert.doesNotThrow(() => prepareOpenAIBody(null, null, null));
    const prepared = prepareOpenAIBody(null, null, null);
    assert.equal(prepared && typeof prepared === "object", true);
    assert.doesNotThrow(() => openaiHeaders(null, null));
    assert.doesNotThrow(() => callOpenAI(null, null, {}));
  });

  it("H9 stripSchemaKeys keeps user properties named strict and additionalProperties", () => {
    const prepared = prepareOpenAIBody(
      {
        tools: [{
          type: "function",
          function: {
            name: "lookup",
            strict: true,
            parameters: {
              $schema: "http://json-schema.org",
              type: "object",
              additionalProperties: false,
              properties: {
                additionalProperties: { type: "string" },
                strict: { type: "boolean" },
                q: { type: "string" },
              },
            },
          },
        }],
        messages: [],
      },
      { model: "gemini", stripStrictSchema: true, stripFields: [], extraBody: {} },
      {},
    );
    const params = prepared.tools[0].function.parameters;
    assert.equal(params.$schema, undefined);
    assert.equal(params.additionalProperties, undefined);
    assert.equal(params.properties.additionalProperties.type, "string");
    assert.equal(params.properties.strict.type, "boolean");
    assert.equal(params.properties.q.type, "string");
  });

  it("H15 sidecar pending on supportsVision false must not skip max-body before offload when post-offload body fits", async () => {
    let paidHits = 0;
    let paidBody = "";
    const vision = await startMock(async (req, res) => {
      await readBody(req);
      jsonOk(res, "a short caption");
    });
    const paid = await startMock(async (req, res) => {
      paidHits += 1;
      paidBody = await readBody(req);
      jsonOk(res, "paid saw text");
    });
    const image = `data:image/png;base64,${"A".repeat(8000)}`;
    const payload = {
      model: "auto",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: image } },
        ],
      }],
    };
    const rawBytes = Buffer.byteLength(JSON.stringify(payload));
    assert.equal(rawBytes >= 8000, true);
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", visionOffload: "sidecar", waterfall: ["paid-text"] },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, requireVision: true, waterfall: ["vision"] },
      },
      providers: [
        provider("vision", vision.port, { model: "mock-vision", isFree: true, supportsVision: true }),
        provider("paid-text", paid.port, { model: "mock-paid-text", isFree: false, supportsVision: false, maxBodyBytes: 2000 }),
      ],
      runtime: runtime(blobDir),
    };
    const state = loadState();
    const selected = selectCandidates(config, payload, config.profiles.auto, "auto", "default", state, Date.now(), {});
    assert.equal(selected.skipped.some((item) => item.id === "paid-text" && item.reason === "max-body"), false);
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "paid saw text");
      assert.equal(paidHits, 1);
      assert.equal(paidBody.includes("image_url"), false);
      assert.equal(Buffer.byteLength(paidBody) <= 2000, true);
    } finally {
      await close(proxy);
      await close(vision.server);
      await close(paid.server);
    }
  });

  it("M4 invented :free suffixes are not free unless listed or allowArbitraryFreeSuffix is set", () => {
    const openrouter = {
      id: "openrouter-free",
      isFree: true,
      local: false,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openrouter/free",
      freeModels: ["meta/llama:free"],
    };
    assert.equal(isForwardedModelFree(openrouter, "openrouter/free"), true);
    assert.equal(isForwardedModelFree(openrouter, "meta/llama:free"), true);
    assert.equal(isForwardedModelFree(openrouter, "anthropic/claude-opus-5-5:free"), false);
    const vaaya = {
      id: "vaaya-free",
      isFree: true,
      local: false,
      baseUrl: "https://vaaya.ai/api/llm/v1",
      model: "deepseek/deepseek-v4.1-flash:free",
    };
    assert.equal(isForwardedModelFree(vaaya, "deepseek/deepseek-v4.1-flash:free"), true);
    assert.equal(isForwardedModelFree(vaaya, "openai/gpt-5.6-sol:free"), false);
    assert.equal(isForwardedModelFree({ ...openrouter, allowArbitraryFreeSuffix: true }, "anthropic/claude-opus-5-5:free"), true);
  });

  it("M4 free-only rejects invented openrouter-free and vaaya-free :free suffixes", async () => {
    const hits = [];
    const free = await startMock(async (req, res) => {
      hits.push(req.url);
      jsonOk(res, "free");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["openrouter-free", "vaaya-free"] } },
      providers: [
        provider("openrouter-free", free.port, { model: "openrouter/free", isFree: true, local: false, freeSuffix: true }),
        provider("vaaya-free", free.port, { model: "deepseek/deepseek-v4.1-flash:free", isFree: true, local: false }),
      ],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      for (const model of ["openrouter-free/anthropic/claude-opus-5-5:free", "vaaya-free/openai/gpt-5.6-sol:free"]) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 429, model);
        assert.equal((await res.json()).error.type, "free_only");
      }
      assert.equal(hits.length, 0);
    } finally {
      await close(proxy);
      await close(free.server);
    }
  });

  it("M5 openrouter-free/*/* and bare * are not forwarded on free providers", async () => {
    let hits = 0;
    const free = await startMock(async (req, res) => {
      hits += 1;
      await readBody(req);
      jsonOk(res, "free");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["openrouter-free"] } },
      providers: [provider("openrouter-free", free.port, { model: "openrouter/free", isFree: true, local: false, freeSuffix: true })],
      runtime: runtime(blobDir),
    };
    const star = resolveRoute(config, { model: "openrouter-free/*/*" }, {});
    assert.equal(Boolean(star.error) || star.providers?.every((item) => item.isFree !== true), true);
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      for (const model of ["openrouter-free/*/*", "openrouter-free/*", "*"]) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status === 404 || res.status === 429, true, model);
      }
      assert.equal(hits, 0);
    } finally {
      await close(proxy);
      await close(free.server);
    }
  });

  it("M6 is_byok string true estimates instead of trusting usage.cost", () => {
    const providerRates = { inputCostPer1M: 1, outputCostPer1M: 2 };
    const parsed = parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 0, cost: 0.5, is_byok: "true" });
    assert.equal(parsed.is_byok, true);
    const resolved = resolveCost(providerRates, parsed);
    assert.equal(resolved.costSource, "estimated");
    assert.equal(Number(resolved.costUsd.toFixed(6)), 1);
    const mixed = parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 0, cost: 0.5, isByok: "TRUE" });
    assert.equal(mixed.is_byok, true);
    assert.equal(resolveCost(providerRates, mixed).costSource, "estimated");
  });

  it("M13 non-Gemini targets drop extra_content, thoughtSignature, and thought_signature", () => {
    const groq = applyThoughtSignatures(
      {
        messages: [{
          role: "assistant",
          tool_calls: [{
            id: "call_a",
            extra_content: { google: { thought_signature: "sig-a" } },
            thoughtSignature: "sig-a",
            thought_signature: "sig-a",
          }],
        }],
      },
      { dialect: "openai", model: "llama", baseUrl: "https://api.groq.com/openai/v1" },
    );
    const call = groq.messages[0].tool_calls[0];
    assert.equal(call.extra_content, undefined);
    assert.equal(call.thoughtSignature, undefined);
    assert.equal(call.thought_signature, undefined);
  });

  it("M14 extraBody.logprobs is stripped when stripFields includes logprobs", () => {
    const prepared = prepareOpenAIBody(
      { messages: [{ role: "user", content: "hi" }] },
      { model: "groq", stripFields: ["logprobs"], extraBody: { logprobs: true, user: "keep" } },
      {},
    );
    assert.equal(prepared.logprobs, undefined);
    assert.equal(prepared.user, "keep");
  });

  it("M30 failed debounced flush stays dirty and retries until disk catches up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave1a-flush-"));
    temps.push(dir);
    const file = path.join(dir, "state.json");
    setStatePath(file);
    resetMemoryForTests();
    const state = loadState();
    fs.mkdirSync(file);
    recordCompletion(state, {
      isFree: false,
      costUsd: 0.25,
      costSource: "estimated",
      agent: "default",
      profile: "auto",
      provider: "paid",
      model: "m",
      promptTokens: 3,
      completionTokens: 1,
    });
    scheduleSave();
    await new Promise((resolve) => setTimeout(resolve, 400));
    fs.rmSync(file, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(fs.existsSync(file) && fs.statSync(file).isFile(), true);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.totals.paidSpendUsd, 0.25);
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
  });

  it("L9 free_slug_paid returns HTTP 429 like free_only", async () => {
    const paid = await startMock(async (req, res) => {
      await readBody(req);
      jsonOk(res, "paid");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["openrouter-paid"] } },
      providers: [provider("openrouter-paid", paid.port, {
        model: "deepseek/deepseek-v4-flash",
        isFree: false,
        passthroughPrefixMap: { "gpt-": "openai/" },
      })],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "meta/llama:free", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 429);
      assert.equal(json.error.skipped.some((item) => item.reason === "free_slug_paid"), true);
    } finally {
      await close(proxy);
      await close(paid.server);
    }
  });

  it("L23 reserveBudget deletes zero-count keys after release", () => {
    const release = reserveBudget("agent-a", "profile-a");
    assert.equal(paidRequestInFlight("agent-a", "profile-a"), true);
    assert.equal(reservedBudgetKeyCount() > 0, true);
    release();
    assert.equal(paidRequestInFlight("agent-a", "profile-a"), false);
    assert.equal(reservedBudgetKeyCount(), 0);
    const again = reserveBudget("agent-a", "profile-a");
    again();
    assert.equal(paidRequestInFlight("agent-a", "profile-a"), false);
    assert.equal(reservedBudgetKeyCount(), 0);
    assert.equal(paidRequestInFlight("other", "auto"), false);
  });

  it("L24 save prunes state.days entries older than 90 days", () => {
    const state = loadState();
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recent = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    state.days[old] = { paidSpendUsd: 9, shadowBillUsd: 0, byAgent: {}, byProfile: {} };
    state.days[recent] = { paidSpendUsd: 1, shadowBillUsd: 0, byAgent: {}, byProfile: {} };
    recordCompletion(state, {
      isFree: true,
      costUsd: 0,
      agent: "default",
      profile: "auto",
      provider: "free",
      model: "m",
      promptTokens: 1,
      completionTokens: 1,
    });
    flushStateSync();
    const saved = JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8"));
    assert.equal(Object.hasOwn(saved.days, old), false);
    assert.equal(Object.hasOwn(saved.days, recent), true);
  });
});
