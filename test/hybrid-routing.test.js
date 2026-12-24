import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { mergeEditableConfig, validateConfig, loadConfig } from "../src/config.js";
import { resolveRoute, stripContextHint } from "../src/router.js";
import { loadState, setCooldown } from "../src/state.js";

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

function jsonProvider(id, port, extras = {}) {
  return {
    id,
    dialect: extras.dialect || "openai",
    baseUrl: extras.baseUrl || `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: "MOCK_KEY",
    model: extras.model || id,
    modelPrefixes: extras.modelPrefixes || [],
    isFree: extras.isFree === true,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: true,
    supportsSystemRole: true,
    enabled: extras.enabled !== false,
    inputCostPer1M: extras.isFree ? 0 : 1,
    outputCostPer1M: extras.isFree ? 0 : 1,
    resetUtcHour: 0,
    passthroughPrefixMap: extras.passthroughPrefixMap,
    rpmLimit: extras.rpmLimit,
    local: extras.local,
  };
}

const OPENROUTER_PREFIX_MAP = {
  "claude-": "anthropic/",
  "gpt-": "openai/",
  "o3-": "openai/",
  "o4-": "openai/",
  "gemini-": "google/",
  "grok-": "x-ai/",
};

function chatOk(res, content = "ok") {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: "1",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 },
  }));
}

describe("hybrid routing", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-hybrid-"));
    blobDir = path.join(home, "blobs");
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
  });

  beforeEach(() => {
    resetMemoryForTests();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first test */ }
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("lets an exact profile match win over passthrough", () => {
    const config = {
      settings: { passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: {
        auto: { waterfall: ["openrouter-paid"], routingMode: "paid-only" },
        coding: { waterfall: ["openrouter-paid"], routingMode: "paid-only", compression: "light" },
      },
      providers: [{ id: "coding", enabled: true, model: "other", apiKeyEnv: "MOCK_KEY" }, { id: "openrouter-paid", enabled: true, model: "deepseek/deepseek-v4-flash", apiKeyEnv: "MOCK_KEY" }],
    };
    const resolved = resolveRoute(config, { model: "coding" }, {});
    assert.equal(resolved.routeType, "profile");
    assert.equal(resolved.profileName, "coding");
  });

  it("splits providerId/model on the first slash and keeps multi-slash slugs", async () => {
    let seen = "";
    const upstream = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        seen = JSON.parse(raw || "{}").model;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 } }));
      });
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["openrouter-paid"] } },
      providers: [jsonProvider("openrouter-paid", upstream.port, { model: "deepseek/deepseek-v4-flash", isFree: false })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "openrouter-paid/deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(seen, "deepseek/deepseek-v4-flash");
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].routeType, "passthrough");
      assert.equal(health.recent[0].model, "deepseek/deepseek-v4-flash");
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("strips [1m] and matches a claude- prefix without swapping the model", async () => {
    let seen = "";
    const upstream = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        seen = JSON.parse(raw || "{}").model;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "opus" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 3, output_tokens: 1 },
        }));
      });
    });
    assert.equal(stripContextHint("claude-opus-5-5[1m]"), "claude-opus-5-5");
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["free"] },
        coding: { compression: "light", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["anthropic-paid"] },
      },
      providers: [
        jsonProvider("free", upstream.port, { model: "free-model", isFree: true }),
        jsonProvider("anthropic-paid", upstream.port, { dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstream.port}`, model: "claude-sonnet-4-5", modelPrefixes: ["claude-"], isFree: false }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5[1m]", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "opus");
      assert.equal(seen, "claude-opus-5-5");
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("does not downgrade a failed or free-only-blocked passthrough model", async () => {
    let freeHits = 0;
    const free = await startMock((req, res) => {
      freeHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "free", choices: [{ message: { role: "assistant", content: "free" }, finish_reason: "stop" }] }));
    });
    const paid = await startMock((req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "down" } }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error", defaultCooldownSeconds: 1 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["free", "paid"] } },
      providers: [
        jsonProvider("free", free.port, { model: "free-model", isFree: true }),
        jsonProvider("paid", paid.port, { model: "strong-paid", modelPrefixes: ["strong-"], isFree: false }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const down = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "strong-paid", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(down.status >= 500 || down.status === 503 || down.status === 429, true);
      assert.equal(freeHits, 0);

      const blocked = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
        body: JSON.stringify({ model: "strong-paid", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error.type, "free_only");
      assert.equal(freeHits, 0);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("returns 404 for unknown models and falls back only when configured", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "auto" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, unknownModelBehavior: "error", passthroughRouting: true },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["first"] } },
      providers: [jsonProvider("first", upstream.port, { model: "mock-a", isFree: true })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
      });
      const chatJson = await chat.json();
      assert.equal(chat.status, 404);
      assert.equal(chatJson.error.code, "model_not_found");

      const responses = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "no-such-model", input: "hi" }),
      });
      assert.equal(responses.status, 404);
      assert.equal((await responses.json()).error.code, "model_not_found");

      const anthropic = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "no-such-model", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
      });
      const anthropicJson = await anthropic.json();
      assert.equal(anthropic.status, 404);
      assert.equal(anthropicJson.error.type, "not_found_error");

      config.settings.unknownModelBehavior = "auto";
      const fallback = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(fallback.status, 200);
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].skipReasons.some((item) => item.reason === "unknown_model_fallback"), true);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("applies scoped profile routes and rejects unknown or prototype profile paths", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "scoped" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, unknownModelBehavior: "error" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["first"] },
        coding: { compression: "light", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["first"] },
      },
      providers: [jsonProvider("first", upstream.port, { model: "mock-a", isFree: true })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "sr_test_key_value_123456", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const auth = { "content-type": "application/json", authorization: "Bearer sr_test_key_value_123456" };
    try {
      for (const pathName of ["/p/coding/v1/chat/completions", "/p/coding/v1/responses", "/p/coding/v1/messages", "/p/coding/messages"]) {
        const body = pathName.includes("responses")
          ? { model: "coding", input: "hi" }
          : pathName.includes("messages")
            ? { model: "coding", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }
            : { model: "coding", messages: [{ role: "user", content: "hi" }] };
        const res = await fetch(`http://127.0.0.1:${port}${pathName}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
        assert.equal(res.status, 200, pathName);
      }
      const models = await fetch(`http://127.0.0.1:${port}/p/coding/v1/models`, { headers: auth });
      assert.equal(models.status, 200);
      const listed = await models.json();
      assert.equal(listed.data.some((item) => item.id === "coding"), true);
      assert.equal(listed.data.some((item) => item.id === "first/mock-a"), true);

      const denied = await fetch(`http://127.0.0.1:${port}/p/coding/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coding", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(denied.status, 401);

      const csrf = await fetch(`http://127.0.0.1:${port}/p/coding/v1/models`, { headers: { ...auth, origin: "https://evil.example" } });
      assert.equal(csrf.status, 403);

      assert.equal((await fetch(`http://127.0.0.1:${port}/p/nope/v1/models`, { headers: auth })).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${port}/p/__proto__/v1/models`, { headers: auth })).status, 404);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("validates unknownModelBehavior, passthroughRouting, and modelPrefixes", () => {
    const live = {
      settings: {
        historyTruncation: "off",
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
        loopThreshold: 3,
        unknownModelBehavior: "error",
        passthroughRouting: true,
      },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["paid"], dailyBudgetUsd: 1 } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", enabled: true, modelPrefixes: [], inputCostPer1M: 1, outputCostPer1M: 1 }],
      runtime: { dailyBudgetDefault: 1 },
    };
    assert.throws(() => mergeEditableConfig(live, { settings: { unknownModelBehavior: "maybe" } }), /unknownModelBehavior/);
    assert.throws(() => mergeEditableConfig(live, { settings: { passthroughRouting: "yes" } }), /passthroughRouting/);
    assert.throws(() => mergeEditableConfig(live, { providers: [{ id: "paid", modelPrefixes: "claude-" }] }), /modelPrefixes/);
    const saved = mergeEditableConfig(live, { settings: { unknownModelBehavior: "auto", passthroughRouting: false }, providers: [{ id: "paid", modelPrefixes: ["claude-"] }] });
    assert.equal(saved.settings.unknownModelBehavior, "auto");
    assert.equal(saved.settings.passthroughRouting, false);
    assert.deepEqual(saved.providers[0].modelPrefixes, ["claude-"]);
  });

  it("maps claude-opus-5-5 onto openrouter-paid and keeps it paid under free-only", async () => {
    let seen = "";
    let hits = 0;
    const upstream = await startMock((req, res) => {
      hits += 1;
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        seen = JSON.parse(raw || "{}").model;
        chatOk(res, "mapped");
      });
    });
    const config = {
      settings: {
        loopThreshold: 99,
        historyTruncation: "off",
        requestTimeoutMs: 3000,
        passthroughRouting: true,
        unknownModelBehavior: "error",
        passthroughCompression: "light",
        passthroughOutputStyle: "off",
      },
      profiles: {
        auto: { compression: "aggressive", outputStyle: "terse", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free", "openrouter-paid"] },
      },
      providers: [
        jsonProvider("gemini-free", upstream.port, { model: "gemini-3.5-flash-lite", modelPrefixes: ["gemini-"], isFree: true, local: false }),
        jsonProvider("openrouter-paid", upstream.port, {
          model: "deepseek/deepseek-v4-flash",
          modelPrefixes: ["deepseek/"],
          isFree: false,
          passthroughPrefixMap: OPENROUTER_PREFIX_MAP,
        }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const resolved = resolveRoute(config, { model: "claude-opus-5-5" }, {});
    assert.equal(resolved.routeType, "passthrough");
    assert.equal(resolved.forwardModel, "anthropic/claude-opus-5-5");
    assert.equal(resolved.providers[0].id, "openrouter-paid");
    assert.equal(resolved.profile.compression, "light");
    assert.equal(resolved.profile.outputStyle, "off");

    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "mapped");
      assert.equal(seen, "anthropic/claude-opus-5-5");
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].provider, "openrouter-paid");
      assert.equal(health.recent[0].model, "anthropic/claude-opus-5-5");
      assert.equal(health.recent[0].routeType, "passthrough");
      assert.equal(health.recent[0].outputStyle, "off");
      assert.equal(health.recent[0].isFree, false);

      const slash = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(slash.status, 200);
      assert.equal(seen, "deepseek/deepseek-v4-flash");

      const blocked = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
        body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error.type, "free_only");
      assert.equal(hits, 2);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("prefers enabled anthropic-paid over OpenRouter mapping for claude-opus-5-5", async () => {
    let anthropicModel = "";
    let openrouterHits = 0;
    const anthropic = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        anthropicModel = JSON.parse(raw || "{}").model;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "direct" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 3, output_tokens: 1 },
        }));
      });
    });
    const openrouter = await startMock((req, res) => {
      openrouterHits += 1;
      chatOk(res, "mapped");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["anthropic-paid", "openrouter-paid"] } },
      providers: [
        jsonProvider("anthropic-paid", anthropic.port, {
          dialect: "anthropic",
          baseUrl: `http://127.0.0.1:${anthropic.port}`,
          model: "claude-sonnet-4-5",
          modelPrefixes: ["claude-"],
          isFree: false,
        }),
        jsonProvider("openrouter-paid", openrouter.port, {
          model: "deepseek/deepseek-v4-flash",
          isFree: false,
          passthroughPrefixMap: OPENROUTER_PREFIX_MAP,
        }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const resolved = resolveRoute(config, { model: "claude-opus-5-5" }, {});
    assert.equal(resolved.providers[0].id, "anthropic-paid");
    assert.equal(resolved.forwardModel, "claude-opus-5-5");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "direct");
      assert.equal(anthropicModel, "claude-opus-5-5");
      assert.equal(openrouterHits, 0);
    } finally {
      await close(proxy);
      await close(anthropic.server);
      await close(openrouter.server);
    }
  });

  it("enforces free-only for model free and returns 429 when free tiers are exhausted", async () => {
    let paidHits = 0;
    const free = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "free",
        choices: [{ message: { role: "assistant", content: "free" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }));
    });
    const paid = await startMock((req, res) => {
      paidHits += 1;
      chatOk(res, "paid");
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free", "openrouter-paid"] },
        free: { compression: "aggressive", outputStyle: "terse", dailyBudgetUsd: 0, routingMode: "free-only", waterfall: ["gemini-free", "openrouter-paid"] },
      },
      providers: [
        jsonProvider("gemini-free", free.port, { model: "gemini-3.5-flash-lite", isFree: true, local: false }),
        jsonProvider("openrouter-paid", paid.port, { model: "deepseek/deepseek-v4-flash", isFree: false }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const resolved = resolveRoute(config, { model: "free" }, {});
    assert.equal(resolved.routeType, "profile");
    assert.equal(resolved.profileName, "free");
    assert.equal(resolved.profile.routingMode, "free-only");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "free", messages: [{ role: "user", content: "hi" }] }),
      });
      const okJson = await ok.json();
      assert.equal(ok.status, 200);
      assert.equal(okJson.choices[0].message.content, "free");
      assert.equal(okJson.stingyroute.costUsd, 0);
      assert.equal(paidHits, 0);

      setCooldown(loadState(), "gemini-free", Date.now() + 60_000, 0);
      const exhausted = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "free", messages: [{ role: "user", content: "hi" }] }),
      });
      const exhaustedJson = await exhausted.json();
      assert.equal(exhausted.status, 429);
      assert.equal(exhaustedJson.error.type, "free_only");
      assert.equal(paidHits, 0);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("lists auto, free, and real provider slugs on GET /v1/models without duplicates", async () => {
    const config = {
      settings: { passthroughRouting: true },
      profiles: {
        auto: { waterfall: ["gemini-free"], routingMode: "free-first" },
        free: { waterfall: ["gemini-free"], routingMode: "free-only", dailyBudgetUsd: 0 },
        coding: { waterfall: ["openrouter-paid"], routingMode: "paid-only" },
        "cheap-smart": { waterfall: ["openrouter-paid"], routingMode: "paid-only" },
      },
      providers: [
        { id: "gemini-free", enabled: true, model: "gemini-3.5-flash-lite" },
        { id: "openrouter-paid", enabled: true, model: "deepseek/deepseek-v4-flash" },
        { id: "openai-paid", enabled: false, model: "gpt-4.1-mini" },
      ],
      runtime: {
        host: "127.0.0.1",
        port: 0,
        proxyApiKey: "",
        tunnel: false,
        maxBodyBytes: 1e6,
        blobSpilloverDir: blobDir,
        dailyBudgetDefault: 1,
        openRouterModels: ["anthropic/claude-opus-5-5", "deepseek/deepseek-v4-flash", "gemini-3.5-flash-lite"],
      },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const listed = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json();
      const ids = listed.data.map((item) => item.id);
      assert.deepEqual(ids.slice(0, 2), ["auto", "free"]);
      assert.equal(ids.includes("gemini-3.5-flash-lite"), true);
      assert.equal(ids.includes("deepseek/deepseek-v4-flash"), true);
      assert.equal(ids.includes("anthropic/claude-opus-5-5"), true);
      assert.equal(ids.includes("coding"), true);
      assert.equal(ids.includes("cheap-smart"), true);
      assert.equal(ids.includes("gpt-4.1-mini"), false);
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(ids.filter((id) => id === "deepseek/deepseek-v4-flash").length, 1);
      assert.equal(ids.filter((id) => id === "auto").length, 1);
    } finally {
      await close(proxy);
    }
  });

  it("rejects malformed passthrough maps, prototype keys, and free-provider vendor mapping", () => {
    const base = {
      settings: { historyTruncation: "off", passthroughCompression: "light", passthroughOutputStyle: "off" },
      profiles: { auto: { waterfall: ["paid"], outputStyle: "off" } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", enabled: true, inputCostPer1M: 1, outputCostPer1M: 1 }],
    };
    assert.throws(() => validateConfig({
      ...base,
      settings: { ...base.settings, passthroughCompression: "max" },
    }), /passthroughCompression/);
    assert.throws(() => validateConfig({
      ...base,
      settings: { ...base.settings, passthroughOutputStyle: "loud" },
    }), /passthroughOutputStyle/);
    assert.throws(() => validateConfig({
      ...base,
      providers: [{ ...base.providers[0], passthroughPrefixMap: ["claude-"] }],
    }), /passthroughPrefixMap/);
    assert.throws(() => validateConfig({
      ...base,
      providers: [{ ...base.providers[0], passthroughPrefixMap: JSON.parse('{"__proto__":"anthropic/"}') }],
    }), /passthroughPrefixMap/);
    assert.throws(() => validateConfig({
      ...base,
      providers: [{ ...base.providers[0], isFree: true, passthroughPrefixMap: { "*/*": "" } }],
    }), /passthroughPrefixMap|free/);
    const missing = resolveRoute({
      settings: { passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { waterfall: ["paid"] } },
      providers: [{ id: "paid", enabled: true, model: "m", passthroughPrefixMap: null }],
    }, { model: null }, {});
    assert.equal(missing.routeType, "profile");
    const unknown = resolveRoute({
      settings: { passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { waterfall: ["openrouter-paid"] } },
      providers: [{
        id: "openrouter-paid",
        enabled: true,
        isFree: false,
        model: "deepseek/deepseek-v4-flash",
        passthroughPrefixMap: OPENROUTER_PREFIX_MAP,
      }],
    }, { model: "totally-unknown-model" }, {});
    assert.equal(unknown.error.status, 404);
  });

  it("fills old configs with a free profile, default prefixes, and OpenRouter mapping", async () => {
    const old = {
      settings: { historyTruncation: "off", passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: {
        auto: { compression: "aggressive", outputStyle: "off", dailyBudgetUsd: 0.5, waterfall: ["gemini-free", "openrouter-paid"] },
      },
      providers: [
        { id: "gemini-free", dialect: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-3.5-flash-lite", isFree: true, enabled: true },
        { id: "openrouter-paid", dialect: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-flash", isFree: false, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1 },
        { id: "anthropic-paid", dialect: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5", isFree: false, enabled: false, inputCostPer1M: 1, outputCostPer1M: 1 },
      ],
    };
    const validated = validateConfig(old);
    assert.equal(validated.profiles.free.routingMode, "free-only");
    assert.equal(validated.profiles.free.dailyBudgetUsd, 0);
    assert.equal(validated.profiles.free.outputStyle, "terse");
    assert.deepEqual(validated.providers.find((item) => item.id === "gemini-free").modelPrefixes, ["gemini-"]);
    assert.deepEqual(validated.providers.find((item) => item.id === "anthropic-paid").modelPrefixes, ["claude-"]);
    assert.equal(validated.providers.find((item) => item.id === "openrouter-paid").passthroughPrefixMap["claude-"], "anthropic/");
    assert.equal(validated.providers.find((item) => item.id === "openrouter-paid").passthroughPrefixMap["deepseek-"], "deepseek/");

    const file = path.join(home, "old-providers.json");
    fs.writeFileSync(file, JSON.stringify(old));
    const loaded = loadConfig({ providersPath: file });
    assert.equal(resolveRoute(loaded, { model: "free" }, {}).profileName, "free");
    assert.equal(resolveRoute(loaded, { model: "free" }, {}).profile.routingMode, "free-only");
    assert.equal(resolveRoute(loaded, { model: "claude-opus-5-5" }, {}).forwardModel, "anthropic/claude-opus-5-5");
    assert.equal(resolveRoute(loaded, { model: "gemini-3.5-flash-lite" }, {}).providers[0].id, "gemini-free");

    const runtime = {
      settings: { passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free"] } },
      providers: [{ id: "gemini-free", enabled: true, isFree: true, model: "gemini-3.5-flash-lite" }],
    };
    const builtIn = resolveRoute(runtime, { model: "free" }, {});
    assert.equal(builtIn.routeType, "profile");
    assert.equal(builtIn.profileName, "free");
    assert.equal(builtIn.profile.routingMode, "free-only");
  });

  it("upgrades a non-free Gemini prefix hit to paid OpenRouter and still blocks free-only", async () => {
    let geminiHits = 0;
    let seen = "";
    const gemini = await startMock((req, res) => {
      geminiHits += 1;
      chatOk(res, "gemini");
    });
    const openrouter = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        seen = JSON.parse(raw || "{}").model;
        chatOk(res, "openrouter");
      });
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["gemini-free", "openrouter-paid"] } },
      providers: [
        jsonProvider("gemini-free", gemini.port, { model: "gemini-3.5-flash-lite", modelPrefixes: ["gemini-"], isFree: true, local: false }),
        jsonProvider("openrouter-paid", openrouter.port, {
          model: "deepseek/deepseek-v4-flash",
          isFree: false,
          passthroughPrefixMap: OPENROUTER_PREFIX_MAP,
        }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const resolved = resolveRoute(config, { model: "gemini-3.1-pro" }, {});
    assert.equal(resolved.providers[0].id, "openrouter-paid");
    assert.equal(resolved.forwardModel, "google/gemini-3.1-pro");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemini-3.1-pro", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).choices[0].message.content, "openrouter");
      assert.equal(seen, "google/gemini-3.1-pro");
      assert.equal(geminiHits, 0);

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
      await close(openrouter.server);
    }
  });

  it("matches unique OpenRouter cache ids and refuses ambiguous cache names", () => {
    const config = {
      settings: { passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { waterfall: ["openrouter-paid"] } },
      providers: [{
        id: "openrouter-paid",
        enabled: true,
        isFree: false,
        model: "deepseek/deepseek-v4-flash",
        passthroughPrefixMap: OPENROUTER_PREFIX_MAP,
      }],
      runtime: {
        openRouterModels: [
          "meta-llama/llama-3.3-70b",
          "cohere/command-r-plus",
          "other/command-r-plus",
        ],
      },
    };
    const unique = resolveRoute(config, { model: "llama-3.3-70b" }, {});
    assert.equal(unique.routeType, "passthrough");
    assert.equal(unique.providers[0].id, "openrouter-paid");
    assert.equal(unique.forwardModel, "meta-llama/llama-3.3-70b");
    const cached = resolveRoute(config, { model: "cohere/command-r-plus" }, {});
    assert.equal(cached.forwardModel, "cohere/command-r-plus");
    const ambiguous = resolveRoute(config, { model: "command-r-plus" }, {});
    assert.equal(ambiguous.error.status, 404);
  });

  it("lists free on GET /v1/models even when the config omitted that profile", async () => {
    const config = {
      settings: { passthroughRouting: true },
      profiles: { auto: { waterfall: ["gemini-free"], routingMode: "free-first" } },
      providers: [{ id: "gemini-free", enabled: true, model: "gemini-3.5-flash-lite" }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const listed = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json();
      const ids = listed.data.map((item) => item.id);
      assert.equal(ids[0], "auto");
      assert.equal(ids[1], "free");
    } finally {
      await close(proxy);
    }
  });
});
