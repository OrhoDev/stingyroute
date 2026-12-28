import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState } from "../src/state.js";
import { applyInitProviderSelection, defaultExamplePath, mergeEditableConfig } from "../src/config.js";
import { isForwardedModelFree, resolveCost, effectiveRoutingMode } from "../src/router.js";
import { openaiToGemini } from "../src/adapters/gemini.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";
import { delegateCheap } from "../src/mcp.js";
import { mergeMemoryChunk } from "../bin/stingyroute.js";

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

function jsonOk(res, content, extras = {}) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: extras.id || "1",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: extras.usage || { prompt_tokens: 2, completion_tokens: 1 },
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
    isFree: extras.isFree === true,
    local: extras.local === true,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: extras.supportsVision !== false,
    supportsSystemRole: true,
    enabled: extras.enabled !== false,
    inputCostPer1M: extras.inputCostPer1M ?? (extras.isFree ? 0 : 0.1),
    outputCostPer1M: extras.outputCostPer1M ?? (extras.isFree ? 0 : 0.4),
    resetUtcHour: 0,
  };
}

function runtime(blobDir, extras = {}) {
  return {
    host: extras.host || "127.0.0.1",
    port: 0,
    proxyApiKey: extras.proxyApiKey || "",
    tunnel: Boolean(extras.tunnel),
    maxBodyBytes: extras.maxBodyBytes || 1e6,
    blobSpilloverDir: blobDir,
    dailyBudgetDefault: extras.dailyBudgetDefault ?? 1,
  };
}

describe("ship fixes", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-ship-"));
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
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first */ }
    try { fs.unlinkSync(path.join(home, "image-cache.json")); } catch { /* first */ }
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("C1 blocks paid passthrough on free providers and honors freeModels", async () => {
    const hits = [];
    const free = await startMock((req, res) => {
      hits.push(req.url);
      jsonOk(res, "free");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["openrouter-free", "vaaya-free", "gemini-free"] } },
      providers: [
        provider("openrouter-free", free.port, { model: "openrouter/free", isFree: true, local: false, freeModels: ["openrouter/free-listed"] }),
        provider("vaaya-free", free.port, { model: "deepseek/deepseek-v4.1-flash:free", isFree: true, local: false }),
        provider("gemini-free", free.port, { model: "gemini-3.5-flash-lite", modelPrefixes: ["gemini-"], isFree: true, local: false }),
      ],
      runtime: runtime(blobDir),
    };
    assert.equal(isForwardedModelFree(config.providers[0], "openrouter/free"), true);
    assert.equal(isForwardedModelFree(config.providers[0], "anthropic/claude-opus-5-5"), false);
    assert.equal(isForwardedModelFree(config.providers[0], "openrouter/free-listed"), true);
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      for (const model of ["openrouter-free/anthropic/claude-opus-5-5", "vaaya-free/openai/gpt-5.6-sol", "gemini-3.1-pro"]) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 429, model);
        assert.equal((await res.json()).error.type, "free_only");
      }
      assert.equal(hits.length, 0);
      const listed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
        body: JSON.stringify({ model: "openrouter-free/openrouter/free-listed", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(listed.status, 200);
      await assert.rejects(
        () => delegateCheap({ task: "t", input: "i", profile: "openrouter-free/anthropic/claude-opus-5-5", allowPaid: false }, config),
        /configured profile name/,
      );
    } finally {
      await close(proxy);
      await close(free.server);
    }
  });

  it("H1 returns 404 for scoped health and balances under tunnel and LAN auth", async () => {
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid"] } },
      providers: [provider("paid", 9, { isFree: false })],
      runtime: runtime(blobDir, { proxyApiKey: "sr_test_key_value_123456", tunnel: true, host: "127.0.0.1" }),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      for (const pathName of ["/p/auto/api/balances", "/p/auto/health", "/p/auto/api/config"]) {
        const res = await fetch(`http://127.0.0.1:${port}${pathName}`);
        assert.equal(res.status, 404, pathName);
        const text = await res.text();
        assert.equal(/balance|paidSpend|spendUsd/i.test(text), false, pathName);
      }
    } finally {
      await close(proxy);
    }

    const lan = createProxyServer({
      ...config,
      runtime: runtime(blobDir, { proxyApiKey: "sr_test_key_value_123456", tunnel: false, host: "0.0.0.0" }),
    });
    const lanPort = await listen(lan);
    try {
      assert.equal((await fetch(`http://127.0.0.1:${lanPort}/p/auto/health`)).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${lanPort}/p/auto/api/balances`)).status, 404);
    } finally {
      await close(lan);
    }
  });

  it("H2 keeps reported usage.cost on default-model passthrough", async () => {
    const upstream = await startMock((req, res) => {
      jsonOk(res, "paid", { usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.42 } });
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["openrouter-paid"] } },
      providers: [provider("openrouter-paid", upstream.port, { model: "deepseek/deepseek-v4-flash", isFree: false })],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openrouter-paid/deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.stingyroute.costUsd, 0.42);
      assert.equal(json.stingyroute.costSource, "reported");
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].costUsd, 0.42);
      assert.equal(health.recent[0].costSource, "reported");
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("H3 keeps coding when model is auto under header or /p/coding", async () => {
    let freeHits = 0;
    const free = await startMock((req, res) => {
      freeHits += 1;
      jsonOk(res, "gemini-free");
    });
    const paid = await startMock((req, res) => jsonOk(res, "coding-paid"));
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free", "openrouter-paid"] },
        coding: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", excludeTrainingFree: true, waterfall: ["openrouter-paid"] },
      },
      providers: [
        provider("gemini-free", free.port, { model: "gemini-flash", isFree: true }),
        provider("openrouter-paid", paid.port, { model: "deepseek/deepseek-v4-flash", isFree: false }),
      ],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const header = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-profile": "coding" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "code" }] }),
      });
      assert.equal((await header.json()).choices[0].message.content, "coding-paid");
      const scoped = await fetch(`http://127.0.0.1:${port}/p/coding/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "code" }] }),
      });
      assert.equal((await scoped.json()).choices[0].message.content, "coding-paid");
      const plain = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "code" }] }),
      });
      assert.equal((await plain.json()).choices[0].message.content, "gemini-free");
      assert.equal(freeHits, 1);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("H4 ignores client X-Stingy-Sidecar under global paid-only", async () => {
    const free = await startMock((req, res) => jsonOk(res, "gemini-free"));
    const paid = await startMock((req, res) => jsonOk(res, "paid"));
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, globalFreeTierMode: "paid-only" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free", "paid"] } },
      providers: [
        provider("gemini-free", free.port, { isFree: true }),
        provider("paid", paid.port, { isFree: false }),
      ],
      runtime: runtime(blobDir),
    };
    assert.equal(effectiveRoutingMode(config, config.profiles.auto, { "x-stingy-sidecar": "1" }), "paid-only");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-sidecar": "1" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal((await res.json()).choices[0].message.content, "paid");
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("H6 failovers truncated and error-only streams and emits failure payloads", async () => {
    const bad = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ error: { message: "boom" } })}\n\n`);
    });
    const truncated = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
    });
    const good = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "2", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    const failoverConfig = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["bad", "good"] } },
      providers: [provider("bad", bad.port, { isFree: true }), provider("good", good.port, { isFree: true })],
      runtime: runtime(blobDir),
    };
    const proxy = createProxyServer(failoverConfig);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.match(text, /ok/);
    } finally {
      await close(proxy);
    }

    const truncConfig = {
      ...failoverConfig,
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cut", "good"] } },
      providers: [provider("cut", truncated.port, { isFree: true }), provider("good", good.port, { isFree: true })],
    };
    const truncProxy = createProxyServer(truncConfig);
    const truncPort = await listen(truncProxy);
    try {
      const res = await fetch(`http://127.0.0.1:${truncPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.match(await res.text(), /ok/);
    } finally {
      await close(truncProxy);
    }

    const failConfig = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["bad"] } },
      providers: [provider("bad", bad.port, { isFree: true })],
      runtime: runtime(blobDir),
    };
    const failProxy = createProxyServer(failConfig);
    const failPort = await listen(failProxy);
    try {
      const responses = await fetch(`http://127.0.0.1:${failPort}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, input: "hi" }),
      });
      const responsesText = await responses.text();
      assert.match(responsesText, /response\.failed/);
      assert.equal(responsesText.includes("response.completed"), false);

      const messages = await fetch(`http://127.0.0.1:${failPort}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
      });
      const messagesText = await messages.text();
      assert.equal(messages.status >= 400, true);
      assert.match(messagesText, /error/);
      assert.equal(messagesText.includes("end_turn"), false);
    } finally {
      await close(failProxy);
      await close(bad.server);
      await close(truncated.server);
      await close(good.server);
    }
  });

  it("M1-M3 redacts sidecar secrets and keeps paid sidecars available", async () => {
    const secret = "sk-proj-ABCDEFGHIJKLMNOPQRSTUV";
    let freeVision = 0;
    let paidVision = 0;
    const free = await startMock((req, res) => {
      freeVision += 1;
      jsonOk(res, `seen ${secret}`);
    });
    const paidVisionUp = await startMock((req, res) => {
      paidVision += 1;
      jsonOk(res, "paid description");
    });
    const paid = await startMock((req, res) => jsonOk(res, "answered"));
    const image = "data:image/png;base64,aaa";
    const base = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["paid"], visionOffload: "sidecar" },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", requireVision: true, waterfall: ["vision-free", "vision-paid"] },
      },
      providers: [
        provider("vision-free", free.port, { isFree: true, supportsVision: true }),
        provider("vision-paid", paidVisionUp.port, { isFree: false, supportsVision: true }),
        provider("paid", paid.port, { isFree: false, supportsVision: false }),
      ],
      runtime: runtime(blobDir),
    };

    const paidOnlyDefault = createProxyServer(base);
    const portA = await listen(paidOnlyDefault);
    try {
      const res = await fetch(`http://127.0.0.1:${portA}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(freeVision, 0);
      assert.equal(paidVision, 1);
    } finally {
      await close(paidOnlyDefault);
    }

    freeVision = 0;
    paidVision = 0;
    resetImageCacheForTests();
    try { fs.unlinkSync(path.join(home, "image-cache.json")); } catch { /* ignore */ }
    const opted = createProxyServer({
      ...base,
      settings: { ...base.settings, allowFreeVisionSidecarOnPaidOnly: true },
    });
    const portB = await listen(opted);
    try {
      const res = await fetch(`http://127.0.0.1:${portB}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(freeVision, 1);
      const cached = fs.readFileSync(path.join(home, "image-cache.json"), "utf8");
      assert.equal(cached.includes(secret), false);
      assert.match(cached, /REDACTED_SECRET/);
    } finally {
      await close(opted);
    }

    freeVision = 0;
    paidVision = 0;
    resetImageCacheForTests();
    try { fs.unlinkSync(path.join(home, "image-cache.json")); } catch { /* ignore */ }
    const noFree = createProxyServer({
      ...base,
      settings: { ...base.settings, allowFreeVisionSidecar: false },
      profiles: {
        ...base.profiles,
        auto: { ...base.profiles.auto, routingMode: "free-first" },
      },
    });
    const portC = await listen(noFree);
    try {
      const res = await fetch(`http://127.0.0.1:${portC}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(freeVision, 0);
      assert.equal(paidVision, 1);
    } finally {
      await close(noFree);
      await close(free.server);
      await close(paidVisionUp.server);
      await close(paid.server);
    }
  });

  it("M5 does not bypass a proxy 429 budget cap", async () => {
    let hits = 0;
    const proxy = await startMock((req, res) => {
      hits += 1;
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Daily paid budget exceeded and no free provider is available.", type: "budget_exceeded" } }));
    });
    const paid = await startMock((req, res) => {
      hits += 1;
      jsonOk(res, "should-not-run");
    });
    try {
      await assert.rejects(
        () => mergeMemoryChunk(
          {
            settings: { requestTimeoutMs: 3000 },
            profiles: { auto: { waterfall: ["paid"], dailyBudgetUsd: 0 } },
            providers: [provider("paid", paid.port, { isFree: false })],
            runtime: { port: proxy.port, proxyApiKey: "" },
          },
          "chunk",
          { allowPaid: true, profile: "auto" },
        ),
        /budget|429|exceeded/i,
      );
      assert.equal(hits, 1);
    } finally {
      await close(proxy.server);
      await close(paid.server);
    }
  });

  it("M6 prices unknown paid passthrough at a conservative high rate", () => {
    const providerCfg = {
      id: "openrouter-paid",
      model: "example/not-in-the-price-list",
      configuredModel: "deepseek/deepseek-v4-flash",
      isFree: false,
      inputCostPer1M: 0.1,
      outputCostPer1M: 0.4,
    };
    const usage = { prompt: 1_000_000, completion: 1_000_000, promptIncludesCached: false };
    const resolved = resolveCost(providerCfg, usage);
    assert.equal(resolved.costSource, "estimated_unknown_model");
    assert.equal(resolved.costUsd, 90);
    // A listed model counts at its own list price, so a cheap one does not use up the daily cap early.
    for (const [model, costUsd] of [["anthropic/claude-opus-5-5", 24], ["claude-haiku-4-5-20251001", 6], ["anthropic/claude-haiku-4.5:free", 6]]) {
      assert.deepEqual(resolveCost({ ...providerCfg, model }, usage), { costUsd, costSource: "estimated" }, model);
    }
    const cached = { prompt: 1_000_000, cached: 1_000_000, completion: 0 };
    assert.equal(resolveCost({ ...providerCfg, model: "claude-haiku-4-5" }, cached).costUsd, 0.1);
    const cheap = resolveCost({ ...providerCfg, model: "deepseek/deepseek-v4-flash" }, usage);
    assert.equal(cheap.costSource, "estimated");
    assert.equal(cheap.costUsd < resolved.costUsd, true);
  });

  it("L1-L6 cover 413, free-only commas, null mode, Gemini systems, bad URL, and DeepSeek init", async () => {
    const upstream = await startMock((req, res) => jsonOk(res, "ok"));
    const providersPath = path.join(home, "providers.json");
    const config = {
      settings: {
        loopThreshold: 99,
        historyTruncation: "off",
        requestTimeoutMs: 3000,
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
        globalFreeTierMode: "profile",
      },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["free", "paid"] },
        coding: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["free"] },
      },
      providers: [
        provider("free", upstream.port, { isFree: true }),
        provider("paid", upstream.port, { isFree: false }),
      ],
      runtime: { ...runtime(blobDir, { maxBodyBytes: 1000 }), providersPath },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      for (const pathName of ["/v1/chat/completions", "/p/coding/v1/chat/completions"]) {
        let ok = 0;
        for (let i = 0; i < 20; i += 1) {
          const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "x".repeat(2000),
          });
          if (res.status === 413) ok += 1;
        }
        assert.equal(ok, 20, pathName);
      }

      const comma = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1, 1" },
        body: JSON.stringify({ model: "paid", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(comma.status, 429);

      for (const value of [null, ""]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ settings: { globalFreeTierMode: value } }),
        });
        assert.equal(res.status, 400, String(value));
      }

      const badUrl = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, path: "//" }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(badUrl.status, 400);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }

    const gemini = openaiToGemini({
      messages: [
        { role: "system", content: "first rules" },
        { role: "developer", content: "second rules" },
        { role: "user", content: "hi" },
      ],
    }, { extraBody: {} });
    assert.match(gemini.systemInstruction.parts[0].text, /first rules/);
    assert.match(gemini.systemInstruction.parts[0].text, /second rules/);

    const example = applyInitProviderSelection(JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8")), { DEEPSEEK_API_KEY: "k" }, { modeAnswer: "3" });
    assert.equal(example.profiles.auto.waterfall.includes("deepseek-paid"), true);
    assert.equal(example.providers.find((item) => item.id === "deepseek-paid").enabled, true);

    const live = {
      settings: {
        historyTruncation: "off",
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
        loopThreshold: 3,
        globalFreeTierMode: "profile",
      },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["paid"], dailyBudgetUsd: 1 } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", enabled: true }],
      runtime: { dailyBudgetDefault: 1 },
    };
    assert.throws(() => mergeEditableConfig(live, { settings: { globalFreeTierMode: null } }), /globalFreeTierMode/);
    assert.throws(() => mergeEditableConfig(live, { providers: [{ id: "paid", freeModels: [""] }] }), /freeModels/);
  });
});
