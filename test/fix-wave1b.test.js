import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer, listenProxy } from "../src/server.js";
import {
  loadConfig,
  applyProviderApiKey,
  readOpenRouterModelCache,
  openRouterModelsCachePath,
} from "../src/config.js";
import { checkHistoryLoop, checkResponseLoop } from "../src/loop-guard.js";
import {
  maybeReconcileOpenRouterCost,
  pendingReconcileCount,
  resetReconcileForTests,
  setReconcileOptionsForTests,
  waitForReconcileForTests,
} from "../src/reconcile.js";
import {
  readOpenRouterBalance,
  resetBalancesForTests,
  setBalanceOptionsForTests,
  invalidateBalanceCache,
} from "../src/balances.js";
import { setStatePath, resetMemoryForTests, flushStateSync } from "../src/state.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";

function listen(server, host = "127.0.0.1") {
  return new Promise((resolve) => {
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

function rawRequest(port, { method = "GET", path: reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(String(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers: payload ? { "content-length": payload.length, ...headers } : headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function minimalProviders() {
  return {
    settings: {
      loopThreshold: 3,
      historyTruncation: "off",
      redactSecretsOnFreeTiers: true,
    },
    profiles: {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["mock"] },
    },
    providers: [
      {
        id: "mock",
        dialect: "openai",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "WAVE1B_KEY",
        model: "mock-model",
        enabled: true,
        isFree: true,
        supportsTools: true,
        supportsVision: true,
      },
    ],
  };
}

function makeConfig(blobDir, extras = {}) {
  const disk = extras.disk || minimalProviders();
  return {
    settings: { ...disk.settings, loopAllowlist: ["wait"], requestTimeoutMs: 3000 },
    profiles: disk.profiles,
    providers: disk.providers.map((provider) => ({ ...provider })),
    runtime: {
      host: extras.host || "127.0.0.1",
      port: extras.port ?? 0,
      proxyApiKey: extras.proxyApiKey || "",
      tunnel: Boolean(extras.tunnel),
      maxBodyBytes: 1e6,
      blobSpilloverDir: blobDir,
      dailyBudgetDefault: 1,
      providersPath: extras.providersPath,
      envFile: extras.envFile,
    },
  };
}

function writeProviders(file, value, { bom = false } = {}) {
  const json = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(file, bom ? `\uFEFF${json}` : json);
}

describe("fix wave 1b", () => {
  let home;
  let blobDir;
  let providersPath;
  const savedEnv = {};

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave1b-"));
    blobDir = path.join(home, "blobs");
    providersPath = path.join(home, "providers.json");
    savedEnv.STINGYROUTE_HOME = process.env.STINGYROUTE_HOME;
    savedEnv.PROXY_API_KEY = process.env.PROXY_API_KEY;
    savedEnv.WAVE1B_KEY = process.env.WAVE1B_KEY;
    savedEnv.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
    process.env.STINGYROUTE_HOME = home;
    delete process.env.PROXY_API_KEY;
    process.env.WAVE1B_KEY = "wave1b-secret";
    setStatePath(path.join(home, "state.json"));
    setImageCachePath(path.join(home, "image-cache.json"));
    resetMemoryForTests();
    resetImageCacheForTests();
    resetBalancesForTests();
    resetReconcileForTests();
    writeProviders(providersPath, minimalProviders());
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    resetBalancesForTests();
    resetReconcileForTests();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first */ }
    writeProviders(providersPath, minimalProviders());
  });

  after(() => {
    resetMemoryForTests();
    resetBalancesForTests();
    resetReconcileForTests();
    flushStateSync();
    if (savedEnv.STINGYROUTE_HOME === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = savedEnv.STINGYROUTE_HOME;
    if (savedEnv.PROXY_API_KEY === undefined) delete process.env.PROXY_API_KEY;
    else process.env.PROXY_API_KEY = savedEnv.PROXY_API_KEY;
    if (savedEnv.WAVE1B_KEY === undefined) delete process.env.WAVE1B_KEY;
    else process.env.WAVE1B_KEY = savedEnv.WAVE1B_KEY;
    if (savedEnv.OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = savedEnv.OPENROUTER_API_KEY;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("H1 listenProxy rejects tunnel mode without PROXY_API_KEY", async () => {
    let started = null;
    try {
      await assert.rejects(
        () => listenProxy({
          ...makeConfig(blobDir),
          runtime: { host: "127.0.0.1", port: 0, tunnel: true, proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
        }).then((server) => {
          started = server;
          return server;
        }),
        /PROXY_API_KEY/,
      );
    } finally {
      await close(started);
    }

    const allowed = await listenProxy({
      ...makeConfig(blobDir, { tunnel: true, proxyApiKey: "sr_tunnel_key" }),
      runtime: {
        host: "127.0.0.1",
        port: 0,
        tunnel: true,
        proxyApiKey: "sr_tunnel_key",
        maxBodyBytes: 1e6,
        blobSpilloverDir: blobDir,
        dailyBudgetDefault: 1,
      },
    });
    try {
      const port = allowed.address().port;
      const health = await rawRequest(port, {
        path: "/health",
        headers: { authorization: "Bearer sr_tunnel_key" },
      });
      assert.equal(health.status, 200);
    } finally {
      await close(allowed);
    }
  });

  it("H21 loadConfig accepts providers.json saved as UTF-8 with BOM", async () => {
    writeProviders(providersPath, minimalProviders(), { bom: true });
    const loaded = loadConfig({ providersPath });
    assert.equal(loaded.providers[0].id, "mock");
    loaded.runtime.port = 0;
    loaded.runtime.host = "127.0.0.1";
    loaded.runtime.blobSpilloverDir = blobDir;
    const server = await listenProxy(loaded);
    try {
      const health = await rawRequest(server.address().port, { path: "/health" });
      assert.equal(health.status, 200);
    } finally {
      await close(server);
    }
  });

  it("M1 localhost bind accepts IPv4 127.0.0.1 clients without PROXY_API_KEY", async () => {
    const config = makeConfig(blobDir, { host: "localhost", proxyApiKey: "" });
    const server = await listenProxy(config);
    try {
      const port = server.address().port;
      const health = await rawRequest(port, { path: "/health" });
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.text).tunnel, false);
    } finally {
      await close(server);
    }
  });

  it("M2 POST /api/reset-cooldowns with x-forwarded-for is 403", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const reset = await rawRequest(port, {
        method: "POST",
        path: "/api/reset-cooldowns",
        headers: { "x-forwarded-for": "8.8.8.8" },
      });
      assert.equal(reset.status, 403);
      const dash = await rawRequest(port, {
        method: "POST",
        path: "/dashboard/cooldowns/reset",
        headers: { "x-forwarded-for": "8.8.8.8" },
      });
      assert.equal(dash.status, 403);
    } finally {
      await close(proxy);
    }
  });

  it("M3 non-loopback bind requires PROXY_API_KEY on GET /", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { host: "0.0.0.0", proxyApiKey: "sr_lan_key" }));
    const port = await listen(proxy);
    try {
      const denied = await rawRequest(port, { path: "/", headers: { host: "example.test" } });
      assert.equal(denied.status, 401);
      const dash = await rawRequest(port, { path: "/dashboard.html", headers: { host: "example.test" } });
      assert.equal(dash.status, 401);
      const asset = await rawRequest(port, { path: "/favicon.svg", headers: { host: "example.test" } });
      assert.equal(asset.status, 401);
      const allowed = await rawRequest(port, {
        path: "/",
        headers: { host: "example.test", authorization: "Bearer sr_lan_key" },
      });
      assert.equal(allowed.status, 200);
    } finally {
      await close(proxy);
    }
  });

  it("L1 raw /p/ traversal stays 404 and scoped probes keep working", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      for (const reqPath of ["/p/auto/../../health", "/p/auto/../../api/config"]) {
        const res = await rawRequest(port, { path: reqPath });
        assert.equal(res.status, 404, reqPath);
        assert.equal(/paidSpend|configPath|providers/i.test(res.text), false, reqPath);
      }
      const probes = [
        ["/p/auto//health", 404],
        ["/p/auto/./api/balances", 404],
        ["/p/auto/v1/../api/balances", 404],
        ["/p/%61pi/keys", 404],
        ["/p/__proto__/v1/models", 404],
        ["//", 400],
      ];
      for (const [reqPath, status] of probes) {
        const res = await rawRequest(port, { path: reqPath });
        assert.equal(res.status, status, reqPath);
      }
      const models = await rawRequest(port, { path: "/p/auto/v1/models" });
      assert.equal(models.status, 200);
    } finally {
      await close(proxy);
    }
  });

  it("L2 POST /api/config rejects loopThreshold < 1 and loop-guard stays safe", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const denied = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { loopThreshold: 0 } }),
      });
      assert.equal(denied.status, 400);
      const disk = JSON.parse(fs.readFileSync(providersPath, "utf8").replace(/^\uFEFF/, ""));
      assert.equal(disk.settings.loopThreshold, 3);
    } finally {
      await close(proxy);
    }

    const looped = [
      { role: "user", content: "go" },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
    ];
    assert.equal(checkHistoryLoop([{ role: "user", content: "hi" }], {}).blocked, false);
    assert.equal(checkHistoryLoop(looped, { loopThreshold: "nope", loopAllowlist: [] }).blocked, true);
    assert.equal(checkHistoryLoop([{ role: "user", content: "hi" }], { loopThreshold: -1, loopAllowlist: [] }).blocked, false);
    assert.equal(checkResponseLoop([], { choices: [{ message: { tool_calls: [] } }] }, { loopThreshold: undefined }).blocked, false);
  });

  it("L3 POST /api/config rejects string booleans", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const enabled = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providers: [{ id: "mock", enabled: "false" }] }),
      });
      assert.equal(enabled.status, 400);
      const redact = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { redactSecretsOnFreeTiers: "false" } }),
      });
      assert.equal(redact.status, 400);
      const truthy = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { redactSecretsOnFreeTiers: "true" } }),
      });
      assert.equal(truthy.status, 400);
      const disk = JSON.parse(fs.readFileSync(providersPath, "utf8"));
      assert.equal(disk.providers[0].enabled, true);
      assert.equal(disk.settings.redactSecretsOnFreeTiers, true);
    } finally {
      await close(proxy);
    }
  });

  it("L4 POST /api/config requires Content-Type application/json", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const plain = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.equal(plain.status, 400);
      const disk = JSON.parse(fs.readFileSync(providersPath, "utf8"));
      assert.equal(disk.settings.loopThreshold, 3);
    } finally {
      await close(proxy);
    }
  });

  it("L5 forwarding headers including empty values and x-forwarded-host are 403", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const host = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", "x-forwarded-host": "evil.example" },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.equal(host.status, 403);
      const empty = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", "x-forwarded-for": "" },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.equal(empty.status, 403);
      const proto = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.equal(proto.status, 403);
    } finally {
      await close(proxy);
    }
  });

  it("L6 POST /api/keys rejects U+2028 line separator injection", async () => {
    const envFile = path.join(home, ".env");
    fs.writeFileSync(envFile, "WAVE1B_KEY=\n");
    const config = makeConfig(blobDir, { providersPath, envFile });
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const injected = await rawRequest(port, {
        method: "POST",
        path: "/api/keys",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ envVar: "WAVE1B_KEY", value: "abc\u2028PATH=hacked" }),
      });
      assert.equal(injected.status, 400);
      assert.equal(fs.readFileSync(envFile, "utf8").includes("PATH=hacked"), false);
      assert.throws(
        () => applyProviderApiKey(config, { envVar: "WAVE1B_KEY", value: "abc\u2029PATH=hacked" }),
        /invalid characters/,
      );
      assert.throws(
        () => applyProviderApiKey(config, { envVar: "WAVE1B_KEY", value: "abc\u0085PATH=hacked" }),
        /invalid characters/,
      );
    } finally {
      await close(proxy);
    }
  });

  it("L8 api.openrouter.ai is treated as OpenRouter for balances, reconcile, and key-save cache", async () => {
    let creditHits = 0;
    let generationHits = 0;
    const upstream = await startMock((req, res) => {
      if (String(req.url || "").includes("/credits")) {
        creditHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { total_credits: 9, total_usage: 2 } }));
        return;
      }
      generationHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { total_cost: 0.01 } }));
    });
    process.env.OPENROUTER_API_KEY = "or-test-key";
    const provider = {
      id: "openrouter-paid",
      dialect: "openai",
      baseUrl: "https://api.openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
      model: "openrouter/auto",
      enabled: true,
      isFree: false,
    };
    try {
      setBalanceOptionsForTests({ apiBase: `http://127.0.0.1:${upstream.port}`, cacheMs: 60_000 });
      const balance = await readOpenRouterBalance({ providers: [provider] });
      assert.equal(balance.openrouter.totalCreditsUsd, 9);
      assert.equal(creditHits, 1);

      setReconcileOptionsForTests({ delayMs: 1, timeoutMs: 1000, apiBase: `http://127.0.0.1:${upstream.port}` });
      maybeReconcileOpenRouterCost({
        config: { settings: { reconcileOpenRouterCosts: true } },
        provider,
        usage: {},
        generationId: "gen-wave1b",
      });
      assert.equal(pendingReconcileCount() > 0, true);
      await waitForReconcileForTests(2000);
      assert.equal(generationHits >= 1, true);

      invalidateBalanceCache();
      const envFile = path.join(home, ".env");
      fs.writeFileSync(envFile, "OPENROUTER_API_KEY=or-test-key\n");
      const config = makeConfig(blobDir, { providersPath, envFile });
      config.providers = [provider];
      config.profiles.auto.waterfall = ["openrouter-paid"];
      const proxy = createProxyServer(config);
      const port = await listen(proxy);
      try {
        const first = await rawRequest(port, { path: "/api/balances" });
        assert.equal(first.status, 200);
        assert.equal(JSON.parse(first.text).openrouter.totalCreditsUsd, 9);
        const hitsAfterFirst = creditHits;
        const saved = await rawRequest(port, {
          method: "POST",
          path: "/api/keys",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ envVar: "OPENROUTER_API_KEY", value: "or-test-key-2" }),
        });
        assert.equal(saved.status, 200);
        const second = await rawRequest(port, { path: "/api/balances" });
        assert.equal(second.status, 200);
        assert.equal(creditHits > hitsAfterFirst, true);
      } finally {
        await close(proxy);
      }
    } finally {
      resetBalancesForTests();
      resetReconcileForTests();
      await close(upstream.server);
    }
  });

  it("L27 openrouter-models.json with UTF-8 BOM still loads", () => {
    const file = openRouterModelsCachePath();
    fs.writeFileSync(file, `\uFEFF${JSON.stringify({ models: ["openrouter/auto", "openai/gpt-4o"] })}\n`);
    assert.deepEqual(readOpenRouterModelCache({}), ["openrouter/auto", "openai/gpt-4o"]);
    fs.writeFileSync(file, "{not-json");
    assert.deepEqual(readOpenRouterModelCache({}), []);
    fs.rmSync(file, { force: true });
    assert.deepEqual(readOpenRouterModelCache({}), []);
  });

  it("L28 corrupt providers.json fails closed with a damaged message and leaves the file unchanged", () => {
    const damaged = '{"settings":';
    fs.writeFileSync(providersPath, damaged);
    assert.throws(() => loadConfig({ providersPath }), /damaged providers\.json/);
    assert.equal(fs.readFileSync(providersPath, "utf8"), damaged);

    const dirPath = path.join(home, "providers-dir.json");
    fs.mkdirSync(dirPath, { recursive: true });
    assert.throws(() => loadConfig({ providersPath: dirPath }), (err) => {
      assert.equal(/damaged providers\.json/.test(err.message), false);
      return true;
    });
  });
});
