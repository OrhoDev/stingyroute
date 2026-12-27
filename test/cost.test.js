import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeCost, resolveCost } from "../src/router.js";
import { parseUsage } from "../src/adapters/openai.js";
import { createProxyServer, listenProxy } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState } from "../src/state.js";
import {
  resetReconcileForTests,
  setReconcileOptionsForTests,
  waitForReconcileForTests,
} from "../src/reconcile.js";
import { resetBalancesForTests, setBalanceOptionsForTests } from "../src/balances.js";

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

function rawRequest(port, { path: reqPath = "/", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

function makePaidConfig(port, extras = {}) {
  return {
    settings: {
      loopThreshold: 3,
      loopAllowlist: ["wait"],
      defaultCooldownSeconds: 60,
      dailyQuotaCooldownSeconds: 3600,
      requestTimeoutMs: 5000,
      historyTruncation: "off",
      redactSecretsOnFreeTiers: false,
      keepRecentToolMessages: 2,
      olderToolMaxChars: 600,
      singleToolMaxChars: 12000,
      reconcileOpenRouterCosts: extras.reconcile !== false,
    },
    profiles: {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["openrouter-paid"] },
    },
    providers: [
      {
        id: "openrouter-paid",
        dialect: "openai",
        baseUrl: extras.baseUrl || `http://127.0.0.1:${port}/openrouter.ai/v1`,
        apiKeyEnv: "OPENROUTER_API_KEY",
        model: "mock-paid",
        isFree: false,
        mayLogOrTrain: false,
        supportsTools: true,
        supportsVision: true,
        enabled: true,
        inputCostPer1M: 10,
        outputCostPer1M: 10,
        resetUtcHour: 0,
      },
    ],
    runtime: {
      host: extras.host || "127.0.0.1",
      port: 0,
      proxyApiKey: extras.proxyApiKey || "",
      tunnel: Boolean(extras.tunnel),
      maxBodyBytes: 15 * 1024 * 1024,
      blobSpilloverDir: extras.blobDir,
      shadowBillInputPer1M: 0.5,
      shadowBillOutputPer1M: 2,
      dailyBudgetDefault: 1,
    },
  };
}

describe("openrouter cost tracking", () => {
  let home;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cost-"));
    process.env.STINGYROUTE_HOME = home;
    process.env.OPENROUTER_API_KEY = "or-test-key";
    setStatePath(path.join(home, "state.json"));
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetReconcileForTests();
    resetBalancesForTests();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch {}
    resetMemoryForTests();
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("uses usage.cost over token rates and never adds cost_details", () => {
    const provider = { inputCostPer1M: 10, outputCostPer1M: 10 };
    const usage = parseUsage({
      prompt_tokens: 1000,
      completion_tokens: 1000,
      cost: 0.0123,
      cost_details: { upstream_inference_cost: 0.99 },
    });
    const resolved = resolveCost(provider, usage);
    assert.equal(resolved.costSource, "reported");
    assert.equal(resolved.costUsd, 0.0123);
    assert.equal(computeCost(provider, usage), 0.0123);
  });

  it("falls back to token math when usage.cost is absent and ignores byok reported cost", () => {
    const provider = { inputCostPer1M: 1, outputCostPer1M: 2 };
    const estimated = resolveCost(provider, parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 500_000 }));
    assert.equal(estimated.costSource, "estimated");
    assert.equal(Number(estimated.costUsd.toFixed(6)), 2);
    const byok = resolveCost(provider, parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 0, cost: 0.5, is_byok: true }));
    assert.equal(byok.costSource, "estimated");
    assert.equal(Number(byok.costUsd.toFixed(6)), 1);
  });

  it("records reported cost on a live paid response", async () => {
    const upstream = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "gen-reported",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 1000, cost: 0.0042, cost_details: { total: 9 } },
        }));
      });
    });
    const proxy = createProxyServer(makePaidConfig(upstream.port, { blobDir: path.join(home, "blobs") }));
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.recent[0].costSource, "reported");
    assert.equal(health.recent[0].costUsd, 0.0042);
    assert.equal(health.totals.paidSpendUsd, 0.0042);
    assert.equal(health.totals.reportedCostUsd, 0.0042);
    await close(proxy);
    await close(upstream.server);
  });

  it("reconciles a missing-cost OpenRouter generation without double-counting", async (t) => {
    let generationHits = 0;
    // The real cost is held back until the estimate has been checked, however slow this machine is.
    let sendCost;
    const estimateChecked = new Promise((resolve) => { sendCost = resolve; });
    const upstream = await startMock(async (req, res) => {
      if (req.method === "GET" && String(req.url || "").includes("/generation")) {
        generationHits += 1;
        await estimateChecked;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "gen-123", total_cost: 0.0077, is_byok: false } }));
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "gen-123",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 0 },
        }));
      });
    });
    setReconcileOptionsForTests({
      delayMs: 20,
      timeoutMs: 30_000,
      apiBase: `http://127.0.0.1:${upstream.port}`,
      openRouterHost: "127.0.0.1",
    });
    const proxy = createProxyServer(makePaidConfig(upstream.port, { blobDir: path.join(home, "blobs") }));
    const port = await listen(proxy);
    // Also runs after a failed check. Servers left open would keep the test process from exiting.
    t.after(async () => {
      sendCost();
      await close(proxy);
      await close(upstream.server);
    });
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const before = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(before.recent[0].costSource, "estimated");
    const estimated = before.recent[0].costUsd;
    assert.equal(estimated > 0, true);
    sendCost();
    await waitForReconcileForTests(2000);
    const after = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(generationHits >= 1, true);
    assert.equal(after.recent[0].costSource, "reconciled");
    assert.equal(after.recent[0].costUsd, 0.0077);
    assert.equal(Number(after.totals.paidSpendUsd.toFixed(6)), 0.0077);
    assert.equal(after.totals.paidSpendUsd === estimated + 0.0077, false);
  });

  it("caches OpenRouter credits for 60s, computes remainingUsd, and fails cleanly on 403", async () => {
    let hits = 0;
    let status = 200;
    const upstream = await startMock((req, res) => {
      hits += 1;
      if (status === 403) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "org key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: 10, total_usage: 3.25 } }));
    });
    setBalanceOptionsForTests({ apiBase: `http://127.0.0.1:${upstream.port}`, cacheMs: 60_000, openRouterHost: "127.0.0.1" });
    const proxy = createProxyServer(makePaidConfig(upstream.port, { blobDir: path.join(home, "blobs") }));
    const port = await listen(proxy);
    const first = await fetch(`http://127.0.0.1:${port}/api/balances`);
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.openrouter.totalCreditsUsd, 10);
    assert.equal(firstBody.openrouter.totalUsageUsd, 3.25);
    assert.equal(firstBody.openrouter.remainingUsd, 6.75);
    const second = await fetch(`http://127.0.0.1:${port}/api/balances`);
    assert.equal(second.status, 200);
    assert.equal(hits, 1);
    await close(proxy);

    resetBalancesForTests();
    status = 403;
    setBalanceOptionsForTests({ apiBase: `http://127.0.0.1:${upstream.port}`, cacheMs: 60_000, openRouterHost: "127.0.0.1" });
    const proxy2 = createProxyServer(makePaidConfig(upstream.port, { blobDir: path.join(home, "blobs") }));
    const port2 = await listen(proxy2);
    const denied = await fetch(`http://127.0.0.1:${port2}/api/balances`);
    assert.equal(denied.status, 200);
    assert.deepEqual(await denied.json(), { error: "unavailable" });
    await close(proxy2);
    await close(upstream.server);
  });

  it("enforces Origin, Host, and PROXY_API_KEY guards on GET /api/balances", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: 1, total_usage: 0 } }));
    });
    const proxy = createProxyServer(makePaidConfig(upstream.port, { blobDir: path.join(home, "blobs") }));
    const port = await listen(proxy);
    const origin = await fetch(`http://127.0.0.1:${port}/api/balances`, { headers: { origin: "https://evil.example" } });
    assert.equal(origin.status, 403);
    const host = await rawRequest(port, { path: "/api/balances", headers: { host: "evil.example" } });
    assert.equal(host.status, 403);
    await close(proxy);

    const locked = makePaidConfig(upstream.port, {
      blobDir: path.join(home, "blobs"),
      host: "0.0.0.0",
      proxyApiKey: "sr_test_key_value_123456",
    });
    const lockedProxy = createProxyServer(locked);
    const lockedPort = await listen(lockedProxy);
    const missing = await rawRequest(lockedPort, { path: "/api/balances", headers: { host: "127.0.0.1" } });
    assert.equal(missing.status, 401);
    const allowed = await rawRequest(lockedPort, {
      path: "/api/balances",
      headers: { host: "127.0.0.1", authorization: "Bearer sr_test_key_value_123456" },
    });
    assert.equal(allowed.status, 200);
    await close(lockedProxy);
    await close(upstream.server);
  });
});
