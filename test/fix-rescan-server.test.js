import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer, parseHostHeader, hostIsLocal } from "../src/server.js";
import { validateConfig, loadConfig, mergeEditableConfig } from "../src/config.js";
import { checkHistoryLoop, checkResponseLoop } from "../src/loop-guard.js";
import { setStatePath, resetMemoryForTests, flushStateSync } from "../src/state.js";
import { setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";

const STATIC_ASSET_PATHS = [
  "/favicon.svg",
  "/icon.svg",
  "/favicon.ico",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/icon.png",
];

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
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

function minimalProviders(overrides = {}) {
  return {
    settings: {
      loopThreshold: 3,
      historyTruncation: "off",
      redactSecretsOnFreeTiers: true,
      keepRecentToolMessages: 2,
      olderToolMaxChars: 600,
      singleToolMaxChars: 12000,
      reconcileOpenRouterCosts: true,
      ...(overrides.settings || {}),
    },
    profiles: {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["mock"] },
      ...(overrides.profiles || {}),
    },
    providers: overrides.providers || [
      {
        id: "mock",
        dialect: "openai",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "RESCAN_KEY",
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
    settings: {
      ...disk.settings,
      loopAllowlist: ["wait"],
      requestTimeoutMs: 3000,
      memorySweep: "off",
      safeTrailingRuntimeNote: true,
    },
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

function writeProviders(file, value) {
  const json = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(file, json);
}

function readProviders(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

describe("fix rescan server", () => {
  let home;
  let blobDir;
  let providersPath;
  const savedEnv = {};

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-server-"));
    blobDir = path.join(home, "blobs");
    providersPath = path.join(home, "providers.json");
    savedEnv.STINGYROUTE_HOME = process.env.STINGYROUTE_HOME;
    savedEnv.PROXY_API_KEY = process.env.PROXY_API_KEY;
    savedEnv.RESCAN_KEY = process.env.RESCAN_KEY;
    process.env.STINGYROUTE_HOME = home;
    delete process.env.PROXY_API_KEY;
    process.env.RESCAN_KEY = "rescan-secret";
    setStatePath(path.join(home, "state.json"));
    setImageCachePath(path.join(home, "image-cache.json"));
    resetMemoryForTests();
    resetImageCacheForTests();
    writeProviders(providersPath, minimalProviders());
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    try { fs.unlinkSync(path.join(home, "state.json")); } catch { /* first */ }
    writeProviders(providersPath, minimalProviders());
  });

  after(() => {
    resetMemoryForTests();
    flushStateSync();
    if (savedEnv.STINGYROUTE_HOME === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = savedEnv.STINGYROUTE_HOME;
    if (savedEnv.PROXY_API_KEY === undefined) delete process.env.PROXY_API_KEY;
    else process.env.PROXY_API_KEY = savedEnv.PROXY_API_KEY;
    if (savedEnv.RESCAN_KEY === undefined) delete process.env.RESCAN_KEY;
    else process.env.RESCAN_KEY = savedEnv.RESCAN_KEY;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("M1 parseHostHeader rejects unbracketed hosts whose port suffix is not /^:\\d+$/", () => {
    assert.equal(parseHostHeader("localhost:8787"), "localhost");
    assert.equal(parseHostHeader("127.0.0.1:8787"), "127.0.0.1");
    assert.equal(parseHostHeader("[::1]:8787"), "::1");
    assert.equal(parseHostHeader("localhost"), "localhost");
    assert.equal(parseHostHeader("localhost:notaport"), "");
    assert.equal(parseHostHeader("localhost:8787.evil.com"), "");
    assert.equal(parseHostHeader("localhost:"), "");
    assert.equal(parseHostHeader("localhost:8787:extra"), "");
    assert.equal(hostIsLocal("localhost:notaport"), false);
    assert.equal(hostIsLocal("localhost:8787.evil.com"), false);
    assert.equal(hostIsLocal("localhost:8787"), true);
    assert.equal(hostIsLocal("127.0.0.1:8787"), true);
  });

  it("M1 POST /api/config with Host localhost:notaport must not succeed as a local write", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const denied = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", host: "localhost:notaport" },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.notEqual(denied.status, 200);
      assert.ok(denied.status === 403 || denied.status === 400);
      const evil = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", host: "localhost:8787.evil.com" },
        body: JSON.stringify({ settings: { loopThreshold: 5 } }),
      });
      assert.notEqual(evil.status, 200);
      const disk = readProviders(providersPath);
      assert.equal(disk.settings.loopThreshold, 3);
      const allowed = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json", host: `localhost:${port}` },
        body: JSON.stringify({ settings: { loopThreshold: 4 } }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(readProviders(providersPath).settings.loopThreshold, 4);
    } finally {
      await close(proxy);
    }
  });

  it("M2 tunnel requires PROXY_API_KEY for /dashboard.html and every STATIC_ASSETS path", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, {
      providersPath,
      tunnel: true,
      proxyApiKey: "sr_tunnel_key",
    }));
    const port = await listen(proxy);
    try {
      const paths = ["/", "/dashboard.html", ...STATIC_ASSET_PATHS];
      for (const reqPath of paths) {
        const denied = await rawRequest(port, { path: reqPath });
        assert.equal(denied.status, 401, reqPath);
        const allowed = await rawRequest(port, {
          path: reqPath,
          headers: { authorization: "Bearer sr_tunnel_key" },
        });
        assert.equal(allowed.status, 200, reqPath);
      }
    } finally {
      await close(proxy);
    }
  });

  it("M3 validateConfig rejects loopThreshold < 1 on file load and loop-guard stays safe", () => {
    const zero = minimalProviders({ settings: { loopThreshold: 0 } });
    assert.throws(() => validateConfig(structuredClone(zero)), /loopThreshold/);
    const negative = minimalProviders({ settings: { loopThreshold: -1 } });
    assert.throws(() => validateConfig(structuredClone(negative)), /loopThreshold/);
    writeProviders(providersPath, zero);
    assert.throws(() => loadConfig({ providersPath, cwd: home }), /loopThreshold/);
    writeProviders(providersPath, minimalProviders());
    const loaded = loadConfig({ providersPath, cwd: home });
    assert.equal(loaded.settings.loopThreshold, 3);

    const looped = [
      { role: "user", content: "go" },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
    ];
    assert.equal(checkHistoryLoop(looped, { loopThreshold: 0, loopAllowlist: [] }).blocked, true);
    assert.equal(checkHistoryLoop(looped, { loopThreshold: -1, loopAllowlist: [] }).blocked, true);
    assert.equal(checkResponseLoop(looped.slice(0, 3), {
      choices: [{ message: { tool_calls: [{ function: { name: "read", arguments: "{}" } }] } }],
    }, { loopThreshold: 0, loopAllowlist: [] }).blocked, true);
  });

  it("M4 validateConfig requires boolean enabled and isFree when present", () => {
    const enabledStr = minimalProviders();
    enabledStr.providers[0].enabled = "false";
    assert.throws(() => validateConfig(structuredClone(enabledStr)), /enabled/);
    writeProviders(providersPath, enabledStr);
    assert.throws(() => loadConfig({ providersPath, cwd: home }), /enabled/);

    const isFreeStr = minimalProviders();
    isFreeStr.providers[0].isFree = "true";
    isFreeStr.providers[0].inputCostPer1M = 1;
    isFreeStr.providers[0].outputCostPer1M = 1;
    assert.throws(() => validateConfig(structuredClone(isFreeStr)), /isFree/);
    writeProviders(providersPath, isFreeStr);
    assert.throws(() => loadConfig({ providersPath, cwd: home }), /isFree/);

    const isFreePaidShape = minimalProviders();
    isFreePaidShape.providers[0].isFree = "true";
    assert.throws(() => validateConfig(structuredClone(isFreePaidShape)), /isFree/);

    const ok = validateConfig(minimalProviders());
    assert.equal(ok.providers[0].enabled, true);
    assert.equal(ok.providers[0].isFree, true);
  });

  it("L1 POST /api/config rejects string reconcileOpenRouterCosts before coercion", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const denied = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { reconcileOpenRouterCosts: "false" } }),
      });
      assert.equal(denied.status, 400);
      const truthy = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { reconcileOpenRouterCosts: "true" } }),
      });
      assert.equal(truthy.status, 400);
      const disk = readProviders(providersPath);
      assert.equal(disk.settings.reconcileOpenRouterCosts, true);
      const live = makeConfig(blobDir, { providersPath });
      assert.throws(
        () => mergeEditableConfig(live, { settings: { reconcileOpenRouterCosts: "false" } }),
        /boolean/,
      );
    } finally {
      await close(proxy);
    }
  });

  it("L2 POST /api/config rejects __proto__, constructor, and prototype keys in settings", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const proto = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: '{"settings":{"__proto__":{"polluted":true},"loopThreshold":3}}',
      });
      assert.equal(proto.status, 400);
      const nested = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: '{"settings":{"loopThreshold":3,"extra":{"constructor":{"x":1}}}}',
      });
      assert.equal(nested.status, 400);
      const prototype = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: '{"settings":{"prototype":{"x":1},"loopThreshold":3}}',
      });
      assert.equal(prototype.status, 400);
      const diskText = fs.readFileSync(providersPath, "utf8");
      assert.equal(diskText.includes('"__proto__"'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(readProviders(providersPath).settings, "__proto__"), false);

      const loadedRaw = JSON.parse('{"settings":{"historyTruncation":"off","loopThreshold":3,"__proto__":{"polluted":true}},"profiles":{"auto":{"waterfall":["mock"]}},"providers":[{"id":"mock","dialect":"openai","baseUrl":"http://127.0.0.1:9/v1","model":"m","enabled":true,"isFree":true}]}');
      const stripped = validateConfig(loadedRaw);
      assert.equal(Object.prototype.hasOwnProperty.call(stripped.settings, "__proto__"), false);
      assert.equal(JSON.stringify(stripped.settings).includes("__proto__"), false);
    } finally {
      await close(proxy);
    }
  });

  it("L3 POST /api/config rejects profile ids __proto__, constructor, and prototype", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const auto = { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["mock"] };
      for (const id of ["constructor", "prototype"]) {
        const denied = await rawRequest(port, {
          method: "POST",
          path: "/api/config",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ profiles: { auto, [id]: { ...auto } } }),
        });
        assert.equal(denied.status, 400, id);
      }
      const proto = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: '{"profiles":{"auto":{"compression":"off","outputStyle":"off","dailyBudgetUsd":1,"waterfall":["mock"]},"__proto__":{"compression":"off","outputStyle":"off","dailyBudgetUsd":1,"waterfall":["mock"]}}}',
      });
      assert.equal(proto.status, 400);
      const disk = readProviders(providersPath);
      assert.equal(Object.hasOwn(disk.profiles, "constructor"), false);
      assert.equal(Object.hasOwn(disk.profiles, "prototype"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(disk.profiles, "__proto__"), false);
    } finally {
      await close(proxy);
    }
  });

  it("L4 POST /api/config rejects JSON array body [] with 400", async () => {
    const proxy = createProxyServer(makeConfig(blobDir, { providersPath }));
    const port = await listen(proxy);
    try {
      const denied = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: "[]",
      });
      assert.equal(denied.status, 400);
      const nested = await rawRequest(port, {
        method: "POST",
        path: "/api/config",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ settings: { loopThreshold: 9 } }]),
      });
      assert.equal(nested.status, 400);
      const disk = readProviders(providersPath);
      assert.equal(disk.settings.loopThreshold, 3);
      const live = makeConfig(blobDir, { providersPath });
      assert.throws(() => mergeEditableConfig(live, []), /object/);
    } finally {
      await close(proxy);
    }
  });
});
