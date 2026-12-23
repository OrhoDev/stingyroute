import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState } from "../src/state.js";
import { selectCandidates, effectiveRoutingMode } from "../src/router.js";
import { mergeEditableConfig } from "../src/config.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function provider(id, port, extras = {}) {
  return {
    id,
    dialect: "openai",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: "MOCK_KEY",
    model: extras.model || id,
    isFree: extras.isFree,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: extras.supportsVision !== false,
    supportsSystemRole: true,
    enabled: true,
    inputCostPer1M: extras.isFree ? 0 : 1,
    outputCostPer1M: extras.isFree ? 0 : 1,
    resetUtcHour: 0,
  };
}

describe("routing mode", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-routing-"));
    blobDir = path.join(home, "blobs");
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
  });

  beforeEach(() => {
    resetMemoryForTests();
    try {
      fs.unlinkSync(path.join(home, "state.json"));
    } catch {
      // First test has no ledger yet.
    }
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("free-first tries free providers before paid even if paid appears earlier", () => {
    process.env.MOCK_KEY = "mock-secret";
    const config = {
      settings: {},
      profiles: { auto: { waterfall: ["paid-a", "free-b", "paid-c", "free-d"], dailyBudgetUsd: 1, routingMode: "free-first" } },
      providers: [
        { id: "paid-a", enabled: true, isFree: false, apiKeyEnv: "MOCK_KEY", resetUtcHour: 0 },
        { id: "free-b", enabled: true, isFree: true, apiKeyEnv: "MOCK_KEY", resetUtcHour: 0 },
        { id: "paid-c", enabled: true, isFree: false, apiKeyEnv: "MOCK_KEY", resetUtcHour: 0 },
        { id: "free-d", enabled: true, isFree: true, apiKeyEnv: "MOCK_KEY", resetUtcHour: 0 },
      ],
      runtime: { dailyBudgetDefault: 1 },
    };
    const picked = selectCandidates(config, { messages: [{ role: "user", content: "hi" }] }, config.profiles.auto, "auto", "default", loadState());
    assert.deepEqual(picked.selected.map((item) => item.id), ["free-b", "free-d", "paid-a", "paid-c"]);
    assert.equal(picked.routingMode, "free-first");
  });

  it("free-only skips paid and missing isFree, and returns 429 when free tiers are exhausted", async () => {
    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid" }, finish_reason: "stop" }] }));
    });
    const mystery = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "mystery", choices: [{ message: { role: "assistant", content: "mystery" }, finish_reason: "stop" }] }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-only", waterfall: ["paid", "mystery"] } },
      providers: [
        provider("paid", paid.port, { isFree: false }),
        { ...provider("mystery", mystery.port, { isFree: true }), isFree: undefined },
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 429);
      assert.equal(json.error.type, "free_only");
      assert.equal(json.error.skipped.every((item) => item.reason === "free_only"), true);
    } finally {
      await close(proxy);
      await close(paid.server);
      await close(mystery.server);
    }
  });

  it("paid-only skips free providers and routes to the paid model", async () => {
    let freeHits = 0;
    const free = await startMock((req, res) => {
      freeHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "free", choices: [{ message: { role: "assistant", content: "free" }, finish_reason: "stop" }] }));
    });
    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid-model" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["free", "paid"] } },
      providers: [provider("free", free.port, { isFree: true }), provider("paid", paid.port, { isFree: false })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "paid-model");
      assert.equal(freeHits, 0);
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.recent[0].routingMode, "paid-only");
      assert.equal(health.recent[0].skipReasons.some((item) => item.reason === "paid_only_mode"), true);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("X-Stingy-Free-Only overrides paid-only profile and global mode", async () => {
    const free = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "free", choices: [{ message: { role: "assistant", content: "free" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid" }, finish_reason: "stop" }] }));
    });
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, globalFreeTierMode: "paid-only" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["free", "paid"] } },
      providers: [provider("free", free.port, { isFree: true }), provider("paid", paid.port, { isFree: false })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    assert.equal(effectiveRoutingMode(config, config.profiles.auto, { "x-stingy-free-only": "1" }), "free-only");
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "free");
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("globalFreeTierMode hot-reloads across profiles and rejects invalid values", async () => {
    const free = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "free", choices: [{ message: { role: "assistant", content: "free" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const providersPath = path.join(home, "providers.json");
    const config = {
      settings: {
        loopThreshold: 99,
        historyTruncation: "off",
        requestTimeoutMs: 3000,
        globalFreeTierMode: "profile",
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
      },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["free", "paid"] },
        coding: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["free", "paid"] },
      },
      providers: [provider("free", free.port, { isFree: true }), provider("paid", paid.port, { isFree: false })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1, providersPath },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const first = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coding", messages: [{ role: "user", content: "hi" }] }),
      })).json();
      assert.equal(first.choices[0].message.content, "paid");

      const invalid = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { globalFreeTierMode: "cheap" } }),
      });
      assert.equal(invalid.status, 400);

      const badProfile = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profiles: { auto: { ...config.profiles.auto, routingMode: "sometimes" }, coding: config.profiles.coding } }),
      });
      assert.equal(badProfile.status, 400);

      const saved = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { globalFreeTierMode: "free-only" } }),
      });
      assert.equal(saved.status, 200);
      const after = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "coding", messages: [{ role: "user", content: "hi" }] }),
      })).json();
      assert.equal(after.choices[0].message.content, "free");
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paid.server);
    }
  });

  it("paid-only vision sidecar stays off when allowFreeVisionSidecar is false", async () => {
    let sidecarCalls = 0;
    const vision = await startMock((req, res) => {
      sidecarCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "vision", choices: [{ message: { role: "assistant", content: "described" }, finish_reason: "stop" }] }));
    });
    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid-image" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1 } }));
    });
    setImageCachePath(path.join(home, "image-cache.json"));
    resetImageCacheForTests();
    const image = "data:image/png;base64,aaa";
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision", allowFreeVisionSidecar: false },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", waterfall: ["paid"], visionOffload: "sidecar" },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["vision"] },
      },
      providers: [
        provider("vision", vision.port, { isFree: true, supportsVision: true }),
        provider("paid", paid.port, { isFree: false, supportsVision: true }),
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "paid-image");
      assert.equal(sidecarCalls, 0);
    } finally {
      await close(proxy);
      await close(vision.server);
      await close(paid.server);
    }
  });

  it("mergeEditableConfig rejects invalid routing modes", () => {
    const live = {
      settings: {
        historyTruncation: "off",
        globalFreeTierMode: "profile",
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
        loopThreshold: 3,
      },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["paid"], dailyBudgetUsd: 1 } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", enabled: true }],
      runtime: { dailyBudgetDefault: 1 },
    };
    assert.throws(() => mergeEditableConfig(live, { settings: { globalFreeTierMode: "nope" } }), /globalFreeTierMode/);
    assert.throws(() => mergeEditableConfig(live, { profiles: { auto: { ...live.profiles.auto, routingMode: "nope" } } }), /routingMode/);
  });
});
