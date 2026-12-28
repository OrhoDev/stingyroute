import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState } from "../src/state.js";
import { validateConfig, loadConfig, applyInitProviderSelection, defaultExamplePath, atomicWriteFile } from "../src/config.js";
import { isForwardedModelFree, streamFailureReason, effectiveRoutingMode } from "../src/router.js";
import { prepareOpenAIBody } from "../src/adapters/openai.js";
import { redactSecrets } from "../src/redact.js";
import { isPrivateAddress } from "../src/mcp.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";
import { mergeMemoryChunk } from "../bin/stingyroute.js";
import { setReconcileOptionsForTests, resetReconcileForTests, maybeReconcileOpenRouterCost, waitForReconcileForTests } from "../src/reconcile.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function readReq(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

function jsonOk(res, content, extras = {}) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: extras.id || "1",
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: extras.usage || { prompt_tokens: 8, completion_tokens: 2 },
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
    isFree: extras.isFree === true,
    local: false,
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

function rawPost(port, pathName, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(body);
    let status = 0;
    let text = "";
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      resolve({ status, text, err });
    };
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: pathName,
      agent: false,
      headers: { "content-type": "application/json", "content-length": data.length },
    }, (res) => {
      status = res.statusCode;
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => finish());
      res.on("error", (err) => finish(err.code || err.message));
    });
    req.on("error", (err) => finish(err.code || err.message));
    req.end(data);
  });
}

describe("audit fixes", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-audit-"));
    blobDir = path.join(home, "blobs");
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    setImageCachePath(path.join(home, "image-cache.json"));
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    resetReconcileForTests();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first */ }
    try { fs.unlinkSync(path.join(home, "image-cache.json")); } catch { /* first */ }
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("requires PROXY_API_KEY for /messages and /p/<profile>/messages", async () => {
    let hits = 0;
    const upstream = await startMock((req, res) => {
      hits += 1;
      jsonOk(res, "paid");
    });
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "sr_test_key", tunnel: true, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      for (const pathName of ["/messages", "/p/auto/messages"]) {
        const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "auto", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 401, pathName);
      }
      assert.equal(hits, 0);
      const allowed = await fetch(`http://127.0.0.1:${port}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sr_test_key" },
        body: JSON.stringify({ model: "auto", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(hits, 1);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("runs the CLI when argv points at the real file through a link", () => {
    const direct = spawnSync(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "help"], { encoding: "utf8" });
    assert.equal(direct.status, 0);
    assert.match(direct.stdout, /StingyRoute/);
    const linkDir = path.join(home, "cli-link");
    fs.symlinkSync(ROOT, linkDir, "junction");
    try {
      const linked = spawnSync(process.execPath, [path.join(linkDir, "bin", "stingyroute.js"), "help"], { encoding: "utf8" });
      assert.equal(linked.status, 0);
      assert.match(linked.stdout, /StingyRoute/);
    } finally {
      fs.unlinkSync(linkDir);
    }
  });

  it("keeps paid-only vision off free sidecars after loadConfig defaults", async () => {
    let freeHits = 0;
    let paidHits = 0;
    const free = await startMock((req, res) => {
      freeHits += 1;
      jsonOk(res, "free-vision");
    });
    const paidVision = await startMock((req, res) => {
      paidHits += 1;
      jsonOk(res, "paid-vision");
    });
    const paid = await startMock((req, res) => jsonOk(res, "answered"));
    const providersPath = path.join(home, "providers-m2.json");
    fs.writeFileSync(providersPath, JSON.stringify({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision", allowFreeVisionSidecar: true },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", visionOffload: "sidecar", waterfall: ["paid"] },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, requireVision: true, waterfall: ["vision-free", "vision-paid"] },
      },
      providers: [
        provider("vision-free", free.port, { isFree: true }),
        provider("vision-paid", paidVision.port),
        { ...provider("paid", paid.port), supportsVision: false },
      ],
    }));
    const config = loadConfig({ providersPath });
    assert.equal(config.settings.allowFreeVisionSidecar, true);
    assert.equal(config.settings.allowFreeVisionSidecarOnPaidOnly, false);
    config.runtime.blobSpilloverDir = blobDir;
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const image = "data:image/png;base64,aaa";
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(freeHits, 0);
      assert.equal(paidHits, 1);
    } finally {
      await close(proxy);
      await close(free.server);
      await close(paidVision.server);
      await close(paid.server);
    }
  });

  it("records paid spend when the client aborts a buffered stream", async () => {
    let reached;
    const atProvider = new Promise((resolve) => { reached = resolve; });
    const upstream = await startMock(async (req, res) => {
      await readReq(req);
      reached();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "gen-abort", choices: [{ delta: { content: "partial" } }] })}\n\n`);
      setTimeout(() => {
        res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 1000, cost: 0.42 } })}\n\ndata: [DONE]\n\n`);
      }, 400);
    });
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      await new Promise((resolve) => {
        const body = JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] });
        const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/chat/completions", agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
        req.on("error", () => {});
        req.end(body);
        // Not after a fixed time: on a busy computer the provider may not have the request yet, and then nothing is billed.
        atProvider.then(() => setTimeout(() => {
          req.destroy();
          resolve();
        }, 80));
      });
      const state = loadState();
      for (let i = 0; i < 100 && !(state.totals.paidSpendUsd > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(state.totals.paidSpendUsd > 0, true);
      assert.equal(state.totals.requests, 0);
      assert.equal(state.recent[0].status, "failed");
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("strips paid routing fields from free provider requests", () => {
    const body = prepareOpenAIBody({
      model: "ignored",
      messages: [{ role: "user", content: "hi" }],
      models: ["anthropic/claude-opus-5-5"],
      plugins: [{ id: "web" }],
      route: "fallback",
      provider: { sort: "price" },
    }, { isFree: true, model: "openrouter/free", stripFields: [] }, {});
    assert.equal(body.model, "openrouter/free");
    assert.equal(body.models, undefined);
    assert.equal(body.plugins, undefined);
    assert.equal(body.route, undefined);
    assert.equal(body.provider, undefined);
  });

  it("accepts CRLF SSE and rejects DONE-only or truncated-then-DONE streams", async () => {
    const gemini = await startMock(async (req, res) => {
      await readReq(req);
      const chunk = (text, done) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, ...(done ? { finishReason: "STOP" } : {}) }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${chunk("Hello ")}\r\n\r\n${chunk("world", true)}\r\n\r\n`);
    });
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["gem"] } },
      providers: [{ ...provider("gem", gemini.port), dialect: "gemini", baseUrl: `http://127.0.0.1:${gemini.port}` }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.match(text, /Hello/);
      assert.match(text, /world/);
    } finally {
      await close(proxy);
      await close(gemini.server);
    }

    assert.equal(streamFailureReason({ dialect: "openai" }, "data: [DONE]\n\n"), "empty-stream");
    assert.equal(streamFailureReason({ dialect: "openai" }, "data: {\"choices\":[{\"delta\":{\"content\":\"PART\"}}]}\n\ndata: {\"choices\":[{\"del\n\ndata: [DONE]\n\n"), "malformed-stream");
    assert.equal(streamFailureReason({ dialect: "openai" }, "data: {\"choices\":[{\"delta\":{\"content\":\"PART\"}}]}\r\n\r\ndata: {\"error\":{\"message\":\"boom\"}}\r\n\r\ndata: [DONE]\r\n\r\n"), "sse-error");
  });

  it("returns a clean 413 for large oversized bodies", async () => {
    const upstream = await startMock((req, res) => jsonOk(res, "ok"));
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1000, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      const body = JSON.stringify({ model: "auto", messages: [{ role: "user", content: "x".repeat(5_000_000) }] });
      // Far larger than the socket buffers, so the client is still sending when the 413 goes out.
      for (const pathName of ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/p/auto/v1/chat/completions"]) {
        const results = await Promise.all(Array.from({ length: 8 }, () => rawPost(port, pathName, body)));
        for (const result of results) {
          assert.equal(result.err, undefined, `${pathName} ${result.err}`);
          assert.equal(result.status, 413, pathName);
        }
      }
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("does not fall back after the proxy accepts a clean-memory request and resets", async () => {
    let proxyHits = 0;
    let paidHits = 0;
    const proxy = await startMock(async (req, res) => {
      proxyHits += 1;
      await readReq(req);
      req.socket.destroy();
    });
    const paid = await startMock((req, res) => {
      paidHits += 1;
      jsonOk(res, "should-not-run");
    });
    try {
      await assert.rejects(() => mergeMemoryChunk({
        settings: { requestTimeoutMs: 3000 },
        profiles: { auto: { waterfall: ["paid"] } },
        providers: [provider("paid", paid.port)],
        runtime: { port: proxy.port, proxyApiKey: "" },
      }, "chunk", { allowPaid: true, profile: "auto" }));
      assert.equal(proxyHits, 1);
      assert.equal(paidHits, 0);
    } finally {
      await close(proxy.server);
      await close(paid.server);
    }
  });

  it("redacts bare bearer tokens, github_pat, and JWTs", () => {
    const text = "Bearer abcdefghijklmnopqrstuvwxyz012345 github_pat_abcdefghijklmnopqrstuvwxyz0123456789 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart";
    const redacted = redactSecrets(text);
    assert.equal(redacted.includes("abcdefghijklmnopqrstuvwxyz012345"), false);
    assert.equal(redacted.includes("github_pat_"), false);
    assert.equal(redacted.includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assert.match(redactSecrets("see src/task-management-dashboard.ts"), /task-management-dashboard/);
  });

  it("records spend when a paid provider received a request whose attempt failed", async () => {
    let mode = "nonjson";
    const handler = (body, res) => {
      if (mode === "nonjson") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not json");
      } else if (mode === "doneonly") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
      } else if (mode === "timeout") {
        // Never answers; the proxy times out first.
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
      }
    };
    const upstream = await startMock(async (req, res) => handler(await readReq(req), res));
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 300, defaultCooldownSeconds: 0 },
      profiles: plain(["paid"]),
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      for (mode of ["nonjson", "doneonly", "timeout"]) {
        resetMemoryForTests();
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "auto", stream: mode === "doneonly", messages: [{ role: "user", content: "hi" }] }),
        });
        await res.text();
        assert.equal(res.status, 502, mode);
        assert.equal(loadState().totals.paidSpendUsd > 0, true, mode);
        assert.equal(loadState().recent[0].status, "failed", mode);
      }
      mode = "http500";
      resetMemoryForTests();
      const failed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      });
      await failed.text();
      assert.equal(loadState().totals.paidSpendUsd, 0);
    } finally {
      proxy.closeAllConnections();
      upstream.server.closeAllConnections();
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("rejects paid providers without prices and non-numeric budgets or cost caps", () => {
    const make = (provider, profile = {}, settings = {}) => ({
      settings: { historyTruncation: "off", ...settings },
      profiles: { auto: { waterfall: ["paid"], ...profile } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", isFree: false, ...provider }],
    });
    assert.throws(() => validateConfig(make({})), /inputCostPer1M/);
    assert.throws(() => validateConfig(make({ inputCostPer1M: "free", outputCostPer1M: 1 })), /inputCostPer1M/);
    validateConfig(make({ inputCostPer1M: 1, outputCostPer1M: 1 }));
    validateConfig(make({ isFree: true }));
    assert.throws(() => validateConfig(make({ inputCostPer1M: 1, outputCostPer1M: 1 }, { dailyBudgetUsd: "unlimited" })), /dailyBudgetUsd/);
    assert.throws(() => validateConfig(make({ inputCostPer1M: 1, outputCostPer1M: 1 }, { maxRequestCostUsd: "nope" })), /maxRequestCostUsd/);
    assert.throws(() => validateConfig(make({ inputCostPer1M: 1, outputCostPer1M: 1 }, {}, { maxRequestCostUsd: "nope" })), /maxRequestCostUsd/);
  });

  it("rejects a shared quota group whose providers reset at different hours", () => {
    const make = (hourB) => ({
      settings: { historyTruncation: "off" },
      profiles: { auto: { waterfall: ["a"] } },
      providers: [
        { id: "a", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", quotaGroup: "g", resetUtcHour: 0, inputCostPer1M: 1, outputCostPer1M: 1 },
        { id: "b", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", quotaGroup: "g", resetUtcHour: hourB, inputCostPer1M: 1, outputCostPer1M: 1 },
      ],
    });
    assert.throws(() => validateConfig(make(12)), /resetUtcHour/);
    validateConfig(make(0));
  });

  it("writes through a symlinked file instead of replacing the link", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-link-"));
    const target = path.join(dir, "real.md");
    const link = path.join(dir, "CLAUDE.md");
    fs.writeFileSync(target, "old");
    try {
      fs.symlinkSync(target, link, "file");
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      t.skip(`symlinks not permitted here: ${err.code}`);
      return;
    }
    try {
      atomicWriteFile(link, "new");
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(target, "utf8"), "new");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes through a hard-linked file without splitting the other name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-hard-"));
    const target = path.join(dir, "real.md");
    const link = path.join(dir, "alias.md");
    fs.writeFileSync(target, "old");
    fs.linkSync(target, link);
    try {
      atomicWriteFile(link, "new");
      assert.equal(fs.statSync(target).nlink, 2);
      assert.equal(fs.readFileSync(target, "utf8"), "new");
      assert.equal(fs.readFileSync(link, "utf8"), "new");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("times out a clean-memory merge when the local proxy never answers", async () => {
    const hang = http.createServer(() => {});
    const port = await listen(hang);
    const started = Date.now();
    try {
      await assert.rejects(
        () => mergeMemoryChunk({
          settings: { requestTimeoutMs: 250 },
          profiles: { auto: { waterfall: ["free"] } },
          providers: [{ id: "free", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", isFree: true, enabled: true }],
          runtime: { port, proxyApiKey: "" },
        }, "chunk", { profile: "auto" }),
      );
      assert.equal(Date.now() - started < 4000, true);
    } finally {
      await close(hang);
    }
  });

  it("adds anthropic-paid to init waterfalls and rejects bad modelPrices", () => {
    const example = applyInitProviderSelection(JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8")), { ANTHROPIC_API_KEY: "k" }, {});
    validateConfig(example);
    assert.equal(example.providers.find((item) => item.id === "anthropic-paid").enabled, true);
    assert.equal(example.profiles.auto.waterfall.includes("anthropic-paid"), true);
    assert.throws(() => validateConfig({
      settings: { historyTruncation: "off" },
      profiles: { auto: { waterfall: ["paid"], outputStyle: "off" } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", modelPrices: { other: { inputCostPer1M: "abc", outputCostPer1M: 1 } } }],
    }), /modelPrices/);
  });

  it("does not treat a Gemini :free slug as free, and blocks special-use fetch addresses", () => {
    assert.equal(isForwardedModelFree({
      isFree: true,
      local: false,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-3.5-flash-lite",
    }, "gemini-3.1-pro:free"), false);
    assert.equal(isForwardedModelFree({
      isFree: true,
      local: false,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openrouter/free",
    }, "anthropic/claude-opus-5-5:free"), false);
    for (const address of ["192.88.99.1", "fec0::1", "2001:0:4136:e378::1"]) {
      assert.equal(isPrivateAddress(address), true, address);
    }
    assert.equal(isPrivateAddress("2001:4860:4860::8888"), false);
  });

  it("runs reconcile lookups concurrently when jobs arrive one at a time", async () => {
    let active = 0;
    let peak = 0;
    const upstream = await startMock((req, res) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { total_cost: 0.01 } }));
      }, 80);
    });
    setReconcileOptionsForTests({ delayMs: 1, timeoutMs: 1000, apiBase: `http://127.0.0.1:${upstream.port}`, openRouterHost: "127.0.0.1" });
    process.env.MOCK_KEY = "mock-secret";
    const paid = { isFree: false, baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "MOCK_KEY" };
    try {
      for (let i = 0; i < 6; i += 1) {
        maybeReconcileOpenRouterCost({ config: {}, provider: paid, usage: {}, generationId: `gen-${i}` });
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await waitForReconcileForTests(5000);
      assert.equal(peak >= 2, true);
    } finally {
      resetReconcileForTests();
      await close(upstream.server);
    }
  });

  async function withProxy(handler, providers, profiles, run) {
    const upstream = await startMock(async (req, res) => handler(await readReq(req), res, req));
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, defaultCooldownSeconds: 0 },
      profiles,
      providers: providers(upstream.port),
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    const post = (body, signal) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }], ...body }),
    });
    try {
      await run(post);
    } finally {
      proxy.closeAllConnections();
      upstream.server.closeAllConnections();
      await close(proxy);
      await close(upstream.server);
    }
  }

  const plain = (waterfall) => ({ auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall } });
  const sse = (res, ...frames) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frames.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""));
  };

  it("records failed attempts without output as failed, charges their prompt, and counts no request", async () => {
    const handler = (body, res) => {
      if (body.model === "good") return sse(res, { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }, "[DONE]");
      if (body.model === "bad") return sse(res, { error: { message: "rate limited" } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end();
    };
    await withProxy(handler, (port) => [provider("bad", port), provider("empty", port), provider("good", port)], plain(["bad", "empty", "good"]), async (post) => {
      assert.equal((await post({ stream: true })).status, 200);
      const state = loadState();
      assert.equal(state.totals.requests, 1);
      assert.deepEqual(state.recent.map((row) => [row.provider, row.status]), [["good", "ok"], ["empty", "failed"], ["bad", "failed"]]);
      assert.equal(state.recent[1].costUsd > 0 && state.recent[2].costUsd > 0, true);
    });
  });

  it("charges partial output of a truncated stream as a failed attempt", async () => {
    const handler = (body, res) => sse(res, { choices: [{ delta: { content: "x".repeat(300) } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] });
    await withProxy(handler, (port) => [provider("paid", port)], plain(["paid"]), async (post) => {
      assert.equal((await post({ stream: true })).status, 502);
      const state = loadState();
      assert.equal(state.totals.requests, 0);
      assert.equal(state.totals.paidSpendUsd > 0, true);
      assert.equal(state.recent[0].status, "failed");
      assert.equal(state.recent[0].completion, 100);
    });
  });

  it("estimates usage when a successful upstream reports none", async () => {
    const handler = (body, res) => {
      if (body.stream) return sse(res, { choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] }, "[DONE]");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }));
    };
    await withProxy(handler, (port) => [provider("paid", port)], plain(["paid"]), async (post) => {
      for (const stream of [true, false]) {
        const before = loadState().totals.paidSpendUsd;
        const res = await post({ stream });
        assert.equal(res.status, 200);
        await res.text();
        assert.equal(loadState().totals.paidSpendUsd > before, true, `stream=${stream}`);
      }
    });
  });

  it("records a non-streaming reply that breaks mid-body", async () => {
    const handler = (body, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 500 });
      res.write('{"choices":[{"message":{"content":"par');
      setTimeout(() => res.destroy(), 30);
    };
    await withProxy(handler, (port) => [provider("paid", port)], plain(["paid"]), async (post) => {
      assert.equal((await post({})).status, 502);
      assert.equal(loadState().totals.paidSpendUsd > 0, true);
      assert.equal(loadState().totals.requests, 0);
    });
  });

  it("never charges a main model the request did not reach", async () => {
    const seen = [];
    const handler = (body, res) => {
      seen.push(body.model);
      setTimeout(() => jsonOk(res, "a picture"), 400);
    };
    const providers = (port) => [provider("vis", port, { isFree: true }), { ...provider("paid", port), supportsVision: false }];
    const profiles = {
      auto: { ...plain(["paid"]).auto, visionOffload: "sidecar" },
      "cheap-vision": { ...plain(["vis"]).auto, requireVision: true },
    };
    await withProxy(handler, providers, profiles, async (post) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 100);
      await post({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,wxyz" } }] }] }, abort.signal).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.deepEqual(seen, ["vis"]);
      assert.equal(loadState().totals.paidSpendUsd, 0);
      assert.equal(loadState().recent.some((row) => row.provider === "paid"), false);
    });
  });

  it("keeps a paid-only request off a free-only vision profile", () => {
    const settings = { allowFreeVisionSidecar: true };
    const profile = { routingMode: "free-only" };
    const options = { isSidecar: true, parentRoutingMode: "paid-only" };
    assert.equal(effectiveRoutingMode({ settings }, profile, {}, options), "paid-only");
    assert.equal(effectiveRoutingMode({ settings: { ...settings, allowFreeVisionSidecarOnPaidOnly: true } }, profile, {}, options), "free-only");
    assert.equal(effectiveRoutingMode({ settings }, profile, { "x-stingy-free-only": "1" }, options), "free-only");
  });

  it("keeps privacy preferences and drops billed add-ons for free OpenRouter requests", () => {
    const free = { isFree: true, baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free", stripFields: [] };
    const body = prepareOpenAIBody({
      messages: [{ role: "user", content: "hi" }],
      provider: { data_collection: "deny", zdr: true, sort: "price" },
      tools: [{ type: "openrouter:web_search" }],
      tool_choice: "auto",
    }, free, {});
    assert.deepEqual(body.provider, { data_collection: "deny", zdr: true });
    assert.equal(body.tools, undefined);
    assert.equal(body.tool_choice, undefined);
    assert.equal(isForwardedModelFree({ ...free, local: false }, "meta/llama:online:free"), false);
    assert.equal(isForwardedModelFree({ ...free, local: false }, "meta/llama:free"), false);
  });

  it("does not add anthropic-paid to init profiles that already have a usable provider", () => {
    const example = applyInitProviderSelection(JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8")), { ANTHROPIC_API_KEY: "k", OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "k" }, {});
    for (const name of ["auto", "cheap-fast", "cheap-vision", "coding"]) {
      assert.equal(example.profiles[name].waterfall.includes("anthropic-paid"), false, name);
    }
  });

  const budgeted = (waterfall, budget) => ({ auto: { ...plain(waterfall).auto, dailyBudgetUsd: budget } });
  // The provider bills $1 for a tiny prompt, far more than any estimate from the request.
  const slowOk = (body, res) => setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000000, completion_tokens: 0 } }));
  }, 200);

  it("holds the daily budget while paid requests are in flight", async () => {
    let calls = 0;
    await withProxy((body, res) => { calls += 1; slowOk(body, res); }, (port) => [provider("paid", port)], budgeted(["paid"], 0.5), async (post) => {
      const statuses = await Promise.all(Array.from({ length: 10 }, () => post({ max_tokens: 400000 }).then((res) => res.status)));
      assert.equal(calls, 1);
      assert.equal(statuses.filter((status) => status === 200).length, 1);
      assert.equal(statuses.filter((status) => status === 429).length, 9);
      assert.equal(loadState().totals.paidSpendUsd, 1);
    });
  });

  it("runs paid requests side by side while their highest cost fits under the cap", async () => {
    let active = 0;
    let peak = 0;
    const handler = (body, res) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 100000 } }));
      }, 100);
    };
    await withProxy(handler, (port) => [provider("paid", port, { inputCostPer1M: 1, outputCostPer1M: 1 })], budgeted(["paid"], 0.55), async (post) => {
      const replies = await Promise.all(Array.from({ length: 10 }, () => post({ max_tokens: 100000 })));
      // Each costs $0.10: five fit at first, and one more runs once the real costs are known.
      assert.equal(peak, 5);
      assert.equal(replies.filter((res) => res.status === 200).length, 6);
      const refused = replies.find((res) => res.status === 429);
      assert.equal(refused.headers.get("x-should-retry"), "false");
      assert.ok(loadState().totals.paidSpendUsd < 0.65);
    });
  });

  it("keeps the budget hold until a buffered stream is accounted", async () => {
    let calls = 0;
    const handler = (body, res) => {
      calls += 1;
      setTimeout(() => sse(res, { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000000, completion_tokens: 0 } }, "[DONE]"), 200);
    };
    await withProxy(handler, (port) => [provider("paid", port)], budgeted(["paid"], 0.5), async (post) => {
      const first = post({ stream: true, max_tokens: 400000 }).then((res) => res.text());
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal((await post({ stream: true, max_tokens: 400000 })).status, 429);
      await first;
      assert.equal(calls, 1);
      assert.equal((await post({})).status, 429);
    });
  });

  it("releases the budget hold after a failed attempt", async () => {
    let calls = 0;
    const handler = (body, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      jsonOk(res, "ok");
    };
    await withProxy(handler, (port) => [provider("paid", port)], budgeted(["paid"], 5), async (post) => {
      assert.equal((await post({})).status, 500);
      assert.equal((await post({})).status, 200);
    });
  });

  it("lets paid requests run in parallel, for one agent or several", async () => {
    let active = 0;
    let peak = 0;
    // Holds the first answer back until the second request is there too, however slow the computer is.
    const handler = async (body, res) => {
      active += 1;
      peak = Math.max(peak, active);
      for (const end = Date.now() + 2000; peak < 2 && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      jsonOk(res, "ok");
    };
    const upstream = await startMock(async (req, res) => handler(await readReq(req), res));
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { ...budgeted(["paid"], 5), other: { ...plain(["paid"]).auto, dailyBudgetUsd: 5 } },
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    const send = (agent, pathName) => fetch(`http://127.0.0.1:${port}${pathName}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stingy-agent": agent },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
    }).then((res) => res.status);
    try {
      assert.deepEqual(await Promise.all([send("alice", "/v1/chat/completions"), send("bob", "/p/other/v1/chat/completions")]), [200, 200]);
      assert.equal(peak, 2);
      peak = 0;
      assert.deepEqual((await Promise.all([send("alice", "/v1/chat/completions"), send("bob", "/v1/chat/completions")])), [200, 200]);
      assert.equal(peak, 2);
    } finally {
      proxy.closeAllConnections();
      upstream.server.closeAllConnections();
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("rechecks rate limits before failing over to the next provider", async () => {
    let badCalls = 0;
    let limitedCalls = 0;
    const bad = await startMock((req, res) => {
      badCalls += 1;
      req.resume();
      setTimeout(() => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "down" } }));
      }, 100);
    });
    const limited = await startMock((req, res) => {
      limitedCalls += 1;
      req.resume();
      jsonOk(res, "ok");
    });
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, defaultCooldownSeconds: 0 },
      profiles: plain(["bad", "limited"]),
      providers: [provider("bad", bad.port, { isFree: true }), { ...provider("limited", limited.port, { isFree: true }), rpmLimit: 1 }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      await Promise.all(Array.from({ length: 5 }, () => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      }).then((res) => res.text())));
      assert.equal(badCalls, 5);
      assert.equal(limitedCalls, 1);
    } finally {
      proxy.closeAllConnections();
      bad.server.closeAllConnections();
      limited.server.closeAllConnections();
      await close(proxy);
      await close(bad.server);
      await close(limited.server);
    }
  });

  it("refuses a second proxy on the same home and the offline clean-memory fallback while locked", async () => {
    const lockHome = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-lock-"));
    const upstream = await startMock((req, res) => jsonOk(res, "ok"));
    fs.writeFileSync(path.join(lockHome, "providers.json"), JSON.stringify({
      settings: { historyTruncation: "off" },
      profiles: { auto: { waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port, { isFree: true })],
    }));
    const env = { ...process.env, STINGYROUTE_HOME: lockHome };
    const first = spawnSync(process.execPath, ["--input-type=module", "-e", ""], { env });
    void first;
    const holder = (await import("node:child_process")).spawn(process.execPath, ["--input-type=module", "-e", `const s = await import(${JSON.stringify(new URL("../src/state.js", import.meta.url).href)}); s.acquireStateLock(); console.log("locked"); setTimeout(() => {}, 10000);`], { env });
    await new Promise((resolve) => holder.stdout.on("data", resolve));
    try {
      const second = spawnSync(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "start", "--port", "0"], { env, encoding: "utf8", timeout: 8000 });
      assert.notEqual(second.status, 0);
      assert.match(second.stderr, new RegExp(`pid ${holder.pid}`));
      // A closed port refuses connections, so the merge takes the offline fallback. Never the default port, which may be a real proxy.
      const closed = http.createServer();
      const closedPort = await listen(closed);
      await close(closed);
      const merge = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL("../bin/stingyroute.js", import.meta.url).href)}); const c = (await import(${JSON.stringify(new URL("../src/config.js", import.meta.url).href)})).loadConfig(); c.runtime.port = ${closedPort}; try { await m.mergeMemoryChunk(c, "chunk", { profile: "auto" }); console.log("merged"); } catch (err) { console.log(err.message); }`], { env, encoding: "utf8", timeout: 8000 });
      assert.match(merge.stdout, /already writing/);
    } finally {
      holder.kill();
      await close(upstream.server);
      fs.rmSync(lockHome, { recursive: true, force: true });
    }
  });

  it("preserves upstream status on streamed /v1/responses and /v1/messages errors", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "missing" } }));
    });
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, defaultCooldownSeconds: 0 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid"] } },
      providers: [provider("paid", upstream.port)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    try {
      const responses = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, input: "hi" }),
      });
      assert.equal(responses.status, 404);
      assert.match(await responses.text(), /response\.failed/);
      const messages = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "no-such", stream: true, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(messages.status, 404);
      assert.match(await messages.text(), /not_found_error/);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("returns 400 when an adapter rejects max_tokens or an unsupported Gemini image URL", async () => {
    process.env.MOCK_KEY = "mock-secret";
    const anthropicUp = await startMock((req, res) => jsonOk(res, "no"));
    const geminiUp = await startMock((req, res) => jsonOk(res, "no"));
    const anthropicProxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["claude"] } },
      providers: [provider("claude", anthropicUp.port, { dialect: "anthropic", baseUrl: `http://127.0.0.1:${anthropicUp.port}` })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1024 * 1024, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const geminiProxy = createProxyServer({
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000 },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["gemini"] } },
      providers: [provider("gemini", geminiUp.port, { dialect: "gemini", baseUrl: `http://127.0.0.1:${geminiUp.port}` })],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1024 * 1024, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const anthropicPort = await listen(anthropicProxy);
    const geminiPort = await listen(geminiProxy);
    try {
      const badMax = await fetch(`http://127.0.0.1:${anthropicPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", max_tokens: 0, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(badMax.status, 400);
      assert.match((await badMax.json()).error.message, /max_tokens/);
      const badImage = await fetch(`http://127.0.0.1:${geminiPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "ftp://cdn.example.test/a.png" } }] }],
        }),
      });
      assert.equal(badImage.status, 400);
      assert.match((await badImage.json()).error.message, /unsupported image_url/);
    } finally {
      await close(anthropicProxy);
      await close(geminiProxy);
      await close(anthropicUp.server);
      await close(geminiUp.server);
    }
  });
});
