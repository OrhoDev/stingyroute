import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  isForwardedModelFree,
  routeChat,
  selectCandidates,
} from "../src/router.js";
import { detectCapabilities } from "../src/optimizer.js";
import {
  applyVisionOffload,
  imageCachePath,
  loadImageCache,
  lookupCachedImage,
  resetImageCacheForTests,
  setImageCachePath,
  storeCachedImage,
} from "../src/image-cache.js";
import { sweepWorkingMemory } from "../src/memory-sweep.js";
import { trimOlderNarration } from "../src/prefix-diet.js";
import {
  loadState,
  paidSpendToday,
  resetMemoryForTests,
  setStatePath,
} from "../src/state.js";
import { openRouterModelsCachePath } from "../src/config.js";

const IMAGE = "data:image/png;base64,QUJDREVGR0g=";
const LARGE_IMAGE = `data:image/png;base64,${"A".repeat(8000)}`;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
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
  };
}

function runtime(blobDir, extras = {}) {
  return {
    host: "127.0.0.1",
    port: 0,
    proxyApiKey: "",
    tunnel: false,
    maxBodyBytes: 1e6,
    blobSpilloverDir: blobDir,
    dailyBudgetDefault: extras.dailyBudgetDefault ?? 1,
    openRouterModels: extras.openRouterModels,
  };
}

function writeFreeCatalog(ids) {
  fs.writeFileSync(openRouterModelsCachePath(), JSON.stringify({
    updatedAt: new Date().toISOString(),
    models: ids,
  }));
}

function call(id, name, args) {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}

function tool(id, content, extra = {}) {
  return { role: "tool", tool_call_id: id, content, ...extra };
}

describe("fix rescan routing", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-routing-"));
    blobDir = path.join(home, "blobs");
    fs.mkdirSync(blobDir, { recursive: true });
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
    try { fs.unlinkSync(imageCachePath()); } catch { /* first */ }
    try { fs.unlinkSync(`${imageCachePath()}.lock`); } catch { /* first */ }
    try { fs.unlinkSync(openRouterModelsCachePath()); } catch { /* first */ }
  });

  after(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("H2 treats catalog and listed :free slugs as free without allowing invented suffixes", async () => {
    const openrouter = {
      id: "openrouter-free",
      isFree: true,
      local: false,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openrouter/free",
    };
    const vaaya = {
      id: "vaaya-free",
      isFree: true,
      local: false,
      baseUrl: "https://vaaya.ai/api/llm/v1",
      model: "deepseek/deepseek-v4.1-flash:free",
    };
    writeFreeCatalog(["openrouter/free", "meta/llama:free", "openai/gpt-4o"]);
    const config = { runtime: runtime(blobDir) };

    assert.equal(isForwardedModelFree(openrouter, "openrouter/free", config), true);
    assert.equal(isForwardedModelFree(vaaya, "deepseek/deepseek-v4.1-flash:free", config), true);
    assert.equal(isForwardedModelFree({ ...openrouter, freeModels: ["listed/model:free"] }, "listed/model:free", config), true);
    assert.equal(isForwardedModelFree(openrouter, "meta/llama:free", config), true);
    assert.equal(isForwardedModelFree(openrouter, "anthropic/claude-opus-5-5:free", config), false);
    assert.equal(isForwardedModelFree(openrouter, "openai/gpt-4o", config), false);
    assert.equal(openrouter.allowArbitraryFreeSuffix === true, false);

    let hits = 0;
    const free = await startMock(async (req, res) => {
      hits += 1;
      await readBody(req);
      jsonOk(res, "free-llama");
    });
    const live = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, passthroughRouting: true, unknownModelBehavior: "error" },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-only", waterfall: ["openrouter-free"] } },
      providers: [provider("openrouter-free", free.port, {
        model: "openrouter/free",
        isFree: true,
        local: false,
        freeSuffix: true,
      })],
      runtime: runtime(blobDir),
    };
    try {
      const only = await routeChat({
        config: live,
        body: { model: "meta/llama:free", messages: [{ role: "user", content: "hi" }] },
        headers: {},
      });
      assert.equal(only.status, 200);
      assert.equal(hits, 1);

      live.profiles.auto.routingMode = "free-first";
      const billed = await routeChat({
        config: live,
        body: { model: "meta/llama:free", messages: [{ role: "user", content: "hi again" }] },
        headers: {},
      });
      assert.equal(billed.status, 200);
      assert.equal(billed.costUsd, 0);
      assert.equal(paidSpendToday(loadState(), "default", "auto"), 0);

      live.profiles.auto.routingMode = "free-only";
      const invented = await routeChat({
        config: live,
        body: { model: "anthropic/claude-opus-5-5:free", messages: [{ role: "user", content: "hi" }] },
        headers: {},
      });
      assert.equal(invented.status, 429);
    } finally {
      await close(free.server);
    }
  });

  it("H3 paid-only with a $0 free-only lock uses dailyBudgetDefault and header free-only still wins", async () => {
    let paidHits = 0;
    const paid = await startMock(async (req, res) => {
      paidHits += 1;
      await readBody(req);
      jsonOk(res, "paid-ok");
    });
    const config = {
      settings: {
        loopThreshold: 99,
        historyTruncation: "off",
        requestTimeoutMs: 3000,
        globalFreeTierMode: "paid-only",
      },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", waterfall: ["paid"] },
        free: { compression: "off", outputStyle: "off", dailyBudgetUsd: 0, routingMode: "free-only", waterfall: ["paid"] },
      },
      providers: [provider("paid", paid.port, { model: "mock-paid", isFree: false, local: false })],
      runtime: runtime(blobDir, { dailyBudgetDefault: 1 }),
    };
    try {
      const state = loadState();
      const selected = selectCandidates(config, { model: "free", messages: [{ role: "user", content: "hi" }] }, config.profiles.free, "free", "default", state, Date.now(), {});
      assert.equal(selected.skipped.some((item) => item.id === "paid" && item.reason === "budget"), false);
      assert.equal(selected.selected.some((item) => item.id === "paid"), true);

      const paidOnly = await routeChat({
        config,
        body: { model: "free", messages: [{ role: "user", content: "hi" }] },
        headers: {},
      });
      assert.equal(paidOnly.status, 200);
      assert.equal(paidHits, 1);

      const headerWins = await routeChat({
        config,
        body: { model: "free", messages: [{ role: "user", content: "hi" }] },
        headers: { "x-stingy-free-only": "1" },
      });
      assert.equal(headerWins.status, 429);
      assert.equal(headerWins.json.error.type, "free_only");
      assert.equal(paidHits, 1);
    } finally {
      await close(paid.server);
    }
  });

  it("H4 string and object image content count as vision and are offloaded or blocked", async () => {
    assert.equal(detectCapabilities({ messages: [{ role: "user", content: IMAGE }] }).hasImages, true);
    assert.equal(detectCapabilities({
      messages: [{ role: "user", content: { type: "image_url", image_url: { url: IMAGE } } }],
    }).hasImages, true);

    const paidOffload = await applyVisionOffload(
      { messages: [{ role: "user", content: IMAGE }] },
      {
        provider: { isFree: false },
        profile: { visionOffload: "sidecar" },
        settings: {},
        headers: {},
        sidecar: async () => ({ description: "string caption", sidecarModel: "mock-vision" }),
      },
    );
    assert.equal(typeof paidOffload.body.messages[0].content, "string");
    assert.match(paidOffload.body.messages[0].content, /string caption/);

    resetImageCacheForTests();
    try { fs.unlinkSync(imageCachePath()); } catch { /* fresh object offload */ }
    const OBJECT_IMAGE = "data:image/png;base64,QUJDREVGR0hJSks=";
    const objectOffload = await applyVisionOffload(
      { messages: [{ role: "user", content: { type: "image_url", image_url: { url: OBJECT_IMAGE } } }] },
      {
        provider: { isFree: false },
        profile: { visionOffload: "sidecar" },
        settings: {},
        headers: {},
        sidecar: async () => ({ description: "object caption", sidecarModel: "mock-vision" }),
      },
    );
    const objectText = typeof objectOffload.body.messages[0].content === "string"
      ? objectOffload.body.messages[0].content
      : objectOffload.body.messages[0].content?.text;
    assert.match(String(objectText || ""), /object caption/);

    let paidHits = 0;
    let paidSawImage = false;
    const paid = await startMock(async (req, res) => {
      paidHits += 1;
      const raw = await readBody(req);
      paidSawImage = /data:image\//i.test(raw) || /image_url/.test(raw);
      jsonOk(res, "paid");
    });
    const vision = await startMock(async (req, res) => {
      await readBody(req);
      jsonOk(res, "sidecar caption");
    });
    const base = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "paid-only", visionOffload: "off", waterfall: ["paid-text"] },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, requireVision: true, waterfall: ["vision"] },
      },
      providers: [
        provider("vision", vision.port, { model: "mock-vision", isFree: true, local: false, supportsVision: true }),
        provider("paid-text", paid.port, { model: "mock-paid-text", isFree: false, local: false, supportsVision: false }),
      ],
      runtime: runtime(blobDir),
    };

    const bodies = [
      { model: "auto", messages: [{ role: "user", content: IMAGE }] },
      { model: "auto", messages: [{ role: "user", content: { type: "image_url", image_url: { url: IMAGE } } }] },
    ];

    try {
      for (const body of bodies) {
        paidHits = 0;
        paidSawImage = false;
        const sidecarOff = await routeChat({ config: base, body, headers: {} });
        assert.equal(sidecarOff.status, 503);
        assert.equal(paidHits, 0);
        assert.equal(paidSawImage, false);
      }

      const sidecarFail = {
        ...base,
        profiles: {
          ...base.profiles,
          auto: { ...base.profiles.auto, visionOffload: "sidecar" },
        },
      };
      await close(vision.server);
      const failingVision = await startMock(async (req, res) => {
        await readBody(req);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "sidecar down" } }));
      });
      sidecarFail.providers = [
        provider("vision", failingVision.port, { model: "mock-vision", isFree: true, local: false, supportsVision: true }),
        provider("paid-text", paid.port, { model: "mock-paid-text", isFree: false, local: false, supportsVision: false }),
      ];
      try {
        for (const body of bodies) {
          paidHits = 0;
          const failed = await routeChat({ config: sidecarFail, body, headers: {} });
          assert.equal(failed.status, 503);
          assert.equal(paidHits, 0);
        }
        for (const body of bodies) {
          paidHits = 0;
          const raw = await routeChat({
            config: sidecarFail,
            body,
            headers: { "x-stingy-raw-vision": "1" },
          });
          assert.equal(raw.status, 503);
          assert.equal(paidHits, 0);
        }
      } finally {
        await close(failingVision.server);
      }
    } finally {
      await close(paid.server);
      try { await close(vision.server); } catch { /* already closed */ }
    }
  });

  it("H9 image cache lock waits do not freeze the event loop and keep the original image", async () => {
    storeCachedImage("keep-me", { description: "keep-me-entry", bytes: 4 });
    const file = imageCachePath();
    const before = fs.readFileSync(file, "utf8");
    resetImageCacheForTests();

    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const lockFile = `${file}.lock`;
    fs.writeFileSync(lockFile, String(child.pid));
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 20);
    const started = Date.now();
    try {
      const result = await applyVisionOffload(
        {
          messages: [{
            role: "user",
            content: [
              { type: "text", text: "what is on screen?" },
              { type: "image_url", image_url: { url: IMAGE } },
            ],
          }],
        },
        {
          provider: { isFree: false },
          profile: { visionOffload: "sidecar" },
          settings: {},
          headers: {},
          sidecar: async () => ({ description: "should not be required", sidecarModel: "mock-vision" }),
        },
      );
      const elapsed = Date.now() - started;
      assert.equal(elapsed < 1500, true);
      assert.equal(ticks > 0 || elapsed < 500, true);
      assert.equal(result.body.messages[0].content[1].image_url.url, IMAGE);
      const after = fs.readFileSync(file, "utf8");
      assert.equal(after, before);
      assert.match(after, /keep-me-entry/);
    } finally {
      clearInterval(timer);
      try { child.kill(); } catch { /* ignore */ }
      try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    }
  });

  it("M5 sidecar pending defers max-body for supportsVision true until after offload", async () => {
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
    const payload = {
      model: "auto",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: LARGE_IMAGE } },
        ],
      }],
    };
    assert.equal(Buffer.byteLength(JSON.stringify(payload)) >= 8000, true);
    const config = {
      settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, visionSidecarProfile: "cheap-vision" },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, routingMode: "free-first", visionOffload: "sidecar", waterfall: ["paid-vision"] },
        "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, requireVision: true, waterfall: ["vision"] },
      },
      providers: [
        provider("vision", vision.port, { model: "mock-vision", isFree: true, local: false, supportsVision: true }),
        provider("paid-vision", paid.port, { model: "mock-paid-vision", isFree: false, local: false, supportsVision: true, maxBodyBytes: 2000 }),
      ],
      runtime: runtime(blobDir),
    };
    try {
      const selected = selectCandidates(config, payload, config.profiles.auto, "auto", "default", loadState(), Date.now(), {});
      assert.equal(selected.skipped.some((item) => item.id === "paid-vision" && item.reason === "max-body"), false);
      const result = await routeChat({ config, body: payload, headers: {} });
      assert.equal(result.status, 200);
      assert.equal(paidHits, 1);
      assert.equal(paidBody.includes("image_url"), false);
      assert.equal(Buffer.byteLength(paidBody) <= 2000, true);
    } finally {
      await close(vision.server);
      await close(paid.server);
    }
  });

  it("M6 empty or whitespace later tool output does not collapse earlier failures", () => {
    for (const newer of ["", " \n", "\n\t  "]) {
      const messages = [
        call("c1", "run_cmd", { cmd: "npm test", attempt: 1 }),
        tool("c1", "Error: command failed", { is_error: true }),
        call("c2", "run_cmd", { cmd: "npm test", attempt: 2 }),
        tool("c2", '{"error":"still failing"}'),
        call("c3", "run_cmd", { cmd: "npm test", attempt: 3 }),
        tool("c3", newer),
        tool("keep1", "recent-a"),
        tool("keep2", "recent-b"),
      ];
      const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
      assert.equal(swept.messages[1].content, "Error: command failed");
      assert.equal(swept.messages[3].content, '{"error":"still failing"}');
      assert.equal(swept.memoryErrorsCollapsedCount, 0);
    }
  });

  it("M7 image-cache.json with entries null or array is damaged and is not overwritten", () => {
    storeCachedImage("keep-me", { description: "keep-me-entry", bytes: 4 });
    const file = imageCachePath();
    for (const damaged of [
      JSON.stringify({ version: 1, order: [], entries: null }),
      JSON.stringify({ version: 1, order: [], entries: [] }),
    ]) {
      resetImageCacheForTests();
      fs.writeFileSync(file, damaged);
      assert.throws(() => loadImageCache(), /damaged|JSON/i);
      try {
        storeCachedImage("after-damage", { description: "nope", bytes: 1 });
      } catch {
        // Fail-closed throw is required; disk must stay untouched.
      }
      try {
        lookupCachedImage("keep-me");
      } catch {
        // Lookup may throw the same damaged-cache error.
      }
      assert.equal(fs.readFileSync(file, "utf8"), damaged);
    }
  });

  it("L7 keepRecentToolMessages 0 protects no tool-call narration", () => {
    const prose = "I will inspect the repository carefully and then explain every finding in a long paragraph that is definitely more than two hundred and twenty characters long so the trimmer has something verbose to shorten. Extra sentence follows.";
    const messages = [
      { role: "assistant", content: prose, tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "old" },
      { role: "assistant", content: prose, tool_calls: [{ id: "2", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "2", content: "new" },
      { role: "assistant", content: prose },
    ];
    const trimmed = trimOlderNarration(messages, { isFree: true }, { keepRecentToolMessages: 0, memorySweep: "free-only" });
    assert.equal(trimmed.messages[0].content.length < prose.length, true);
    assert.equal(trimmed.messages[2].content.length < prose.length, true);
    assert.equal(trimmed.messages[4].content, prose);
  });
});
