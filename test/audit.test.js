import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseUsage } from "../src/adapters/openai.js";
import { billedUsageParts, computeCost, sseToOpenAIResponse } from "../src/router.js";
import { cacheHitRate } from "../src/state.js";
import { optimizeRequest, optimizeRequestAsync, applyLeadTransforms } from "../src/optimizer.js";
import { applyThoughtSignatures, captureThoughtSignatures, lookupThoughtSignature, resetThoughtSignatures } from "../src/adapters/openai.js";
import { anthropicSseToOpenAIChunks } from "../src/adapters/anthropic-up.js";
import { createProxyServer, hostIsLocal, parseHostHeader } from "../src/server.js";
import { atomicWriteFile, atomicWriteJson, loadConfig } from "../src/config.js";
import { pruneBlobs, writeBlob, BLOB_MAX_FILES } from "../src/blobs.js";
import {
  applyVisionOffload,
  imageCacheKey,
  resetImageCacheForTests,
  setImageCachePath,
} from "../src/image-cache.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function rawRequest(port, { method = "GET", path: reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("production audit regressions", () => {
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

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetImageCacheForTests();
    resetThoughtSignatures();
    fs.rmSync(path.join(home, "image-cache.json"), { force: true });
  });

  it("treats OpenAI cached_tokens as included and Anthropic cache tokens as separate", () => {
    const openai = parseUsage({
      prompt_tokens: 1000,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 400 },
    });
    assert.equal(openai.promptIncludesCached, true);
    assert.deepEqual(billedUsageParts(openai), { uncached: 600, cached: 400, cacheWrite: 0, completion: 10, promptTokens: 1000 });

    const anthropic = parseUsage({
      prompt_tokens: 200,
      input_tokens: 200,
      completion_tokens: 10,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 50,
      anthropic_usage: true,
    });
    assert.equal(anthropic.promptIncludesCached, false);
    assert.equal(billedUsageParts(anthropic).uncached, 200);
    const cost = computeCost(
      { inputCostPer1M: 1, cachedInputCostPer1M: 0.1, outputCostPer1M: 2, cacheWriteMultiplier: 1.25 },
      anthropic,
    );
    const expected = (200 * 1 + 800 * 0.1 + 50 * 1.25 + 10 * 2) / 1_000_000;
    assert.equal(Number(cost.toFixed(8)), Number(expected.toFixed(8)));
  });

  it("never returns NaN cacheHitRate and reads streamed usage from empty choices", () => {
    assert.equal(cacheHitRate(10, 0), null);
    assert.equal(cacheHitRate(0, 0), null);
    const assembled = sseToOpenAIResponse(
      { dialect: "openai" },
      [
        'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":30}}}',
        "data: [DONE]",
      ].join("\n\n"),
      "mock",
    );
    assert.equal(assembled.usage.prompt_tokens, 90);
    assert.equal(assembled.usage.prompt_tokens_details.cached_tokens, 30);
  });

  it("marks Anthropic stream deltas as anthropic_usage with separate cache writes", () => {
    const state = {};
    anthropicSseToOpenAIChunks(
      { type: "message_start", message: { id: "m1", usage: { input_tokens: 12, cache_read_input_tokens: 40, cache_creation_input_tokens: 8 } } },
      "claude",
      state,
    );
    const delta = anthropicSseToOpenAIChunks(
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5, cache_read_input_tokens: 40, cache_creation_input_tokens: 8 } },
      "claude",
      state,
    );
    assert.equal(delta.usage.anthropic_usage, true);
    assert.equal(delta.usage.cache_creation_input_tokens, 8);
    assert.equal(parseUsage(delta.usage).promptIncludesCached, false);
  });

  it("runs optimizer stages in the required safe order", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    const html = `<html><script>x</script>${"tool-body-".repeat(50)} ${secret}</html>`;
    const input = {
      tools: [
        { type: "function", function: { name: "zeta", parameters: { type: "object", properties: { b: { type: "string" } } } } },
        { type: "function", function: { name: "alpha", parameters: { required: ["b", "a"], properties: { b: { type: "string" }, a: { type: "number" } } } } },
      ],
      messages: [
        { role: "system", content: "Stay stable.\nCurrent time: 12:01" },
        { role: "user", content: `use ${secret}` },
        { role: "assistant", content: "<think>plan</think>ok" },
        { role: "assistant", content: null, tool_calls: [{ id: "w1", type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "w1", content: html },
        { role: "user", content: "continue" },
      ],
    };
    const provider = { isFree: true, mayLogOrTrain: true, explicitCacheControl: false };
    const profile = { compression: "aggressive", outputStyle: "terse" };
    const settings = {
      redactSecretsOnFreeTiers: true,
      historyTruncation: "off",
      keepRecentToolMessages: 2,
      olderToolMaxChars: 600,
      singleToolMaxChars: 12000,
    };
    const lead = applyLeadTransforms(input, provider, settings, profile);
    assert.match(lead.body.messages[0].content, /Be terse/);
    assert.equal(lead.body.tools[0].function.name, "alpha");
    assert.deepEqual(lead.body.tools[0].function.parameters.required, ["b", "a"]);
    assert.doesNotMatch(lead.body.messages[0].content, /Current time: 12:01/);
    assert.match(lead.body.messages[lead.body.messages.length - 1].content, /\[Runtime Context\]/);
    assert.match(JSON.stringify(lead.body), /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(JSON.stringify(lead.body), /sk-abcdefghijklmnop/);

    const optimized = optimizeRequest(input, provider, settings, profile, { blobSpilloverDir: blobDir });
    assert.doesNotMatch(optimized.body.messages[2].content, /<think>/);
    assert.doesNotMatch(optimized.body.messages[4].content, /<script/);
    assert.equal(optimized.forwardedTokens, Math.ceil(JSON.stringify({ messages: optimized.body.messages, tools: optimized.body.tools, system: optimized.body.system }).length / 3));

    const spilled = optimizeRequest(
      { messages: [{ role: "tool", content: `${secret} ${"word ".repeat(80)}` }, { role: "tool", content: "recent-a" }, { role: "tool", content: "recent-b" }] },
      provider,
      { ...settings, historyTruncation: "always", olderToolMaxChars: 40, keepRecentToolMessages: 2 },
      { compression: "off", outputStyle: "off" },
      { blobSpilloverDir: blobDir },
    );
    const blobId = /blob:([a-f0-9]+)/.exec(spilled.body.messages[0].content)?.[1];
    assert.equal(Boolean(blobId), true);
    const blobText = fs.readFileSync(path.join(blobDir, `${blobId}.txt`), "utf8");
    assert.match(blobText, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(blobText, /sk-abcdefghijklmnop/);

    let sidecarSawLead = false;
    await optimizeRequestAsync(
      {
        messages: [
          { role: "system", content: "Stay stable." },
          { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJDREVGR0g=" } }] },
        ],
      },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "off", outputStyle: "terse", visionOffload: "sidecar" },
      {
        blobSpilloverDir: blobDir,
        sidecarDescribe: async () => {
          sidecarSawLead = true;
          return { description: "login form" };
        },
      },
    );
    assert.equal(sidecarSawLead, true);
  });

  it("does not let thought signatures leak extra_content or clobber parallel siblings", () => {
    captureThoughtSignatures([
      { id: "call_a", extra_content: { google: { thought_signature: "sig-a" } } },
      { id: "call_b" },
    ]);
    assert.equal(lookupThoughtSignature("call_a"), "sig-a");
    assert.equal(lookupThoughtSignature("call_b"), null);
    const gemini = applyThoughtSignatures(
      { messages: [{ role: "assistant", tool_calls: [{ id: "call_a" }, { id: "call_b" }] }] },
      { dialect: "gemini", model: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    );
    assert.equal(gemini.messages[0].tool_calls[0].extra_content.google.thought_signature, "sig-a");
    assert.equal(gemini.messages[0].tool_calls[1].extra_content, undefined);
    const groq = applyThoughtSignatures(
      { messages: [{ role: "assistant", tool_calls: [{ id: "call_a", extra_content: { google: { thought_signature: "sig-a" } } }] }] },
      { dialect: "openai", model: "llama", baseUrl: "https://api.groq.com/openai/v1" },
    );
    assert.equal(groq.messages[0].tool_calls[0].extra_content, undefined);
  });

  it("parses loopback Host headers including IPv6 and mapped IPv4", () => {
    assert.equal(parseHostHeader("[::1]:8787"), "::1");
    assert.equal(hostIsLocal("127.0.0.1:8787"), true);
    assert.equal(hostIsLocal("localhost"), true);
    assert.equal(hostIsLocal("[::1]:8787"), true);
    assert.equal(hostIsLocal("::ffff:127.0.0.1"), true);
    assert.equal(hostIsLocal("evil.example:8787"), false);
    assert.equal(hostIsLocal(""), false);
  });

  it("blocks DNS-rebinding Host headers, CSRF origins, and unequal PROXY_API_KEY lengths", async () => {
    const proxy = createProxyServer({
      settings: { loopThreshold: 3, loopAllowlist: [], requestTimeoutMs: 2000, historyTruncation: "off" },
      profiles: { auto: { compression: "off", waterfall: ["first"], dailyBudgetUsd: 1 } },
      providers: [{ id: "first", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "MOCK_KEY", model: "m", enabled: true, isFree: true, supportsTools: true, supportsVision: true }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "short", tunnel: false, maxBodyBytes: 1024 * 1024, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    const rebound = await rawRequest(port, { path: "/health", headers: { host: "evil.example" } });
    assert.equal(rebound.status, 403);
    const ipv6 = await rawRequest(port, { path: "/health", headers: { host: "[::1]:" + port } });
    assert.equal(ipv6.status, 200);
    const csrf = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example", authorization: "Bearer short" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(csrf.status, 403);
    const reset = await fetch(`http://127.0.0.1:${port}/api/reset-cooldowns`, {
      method: "POST",
      headers: { origin: "https://evil.example", authorization: "Bearer short" },
    });
    assert.equal(reset.status, 403);
    const mismatch = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { authorization: "Bearer definitely-longer-than-short" },
    });
    assert.equal(mismatch.status, 401);
    const local = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(local.status, 200);
    await close(proxy);
  });

  it("refuses sidecar fetches of remote or LAN image URLs and coalesces identical hashes", async () => {
    let calls = 0;
    const remote = await applyVisionOffload(
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://127.0.0.1:9/secret.png" } }] }] },
      {
        provider: { isFree: false },
        profile: { visionOffload: "sidecar" },
        settings: {},
        headers: {},
        sidecar: async () => {
          calls += 1;
          return { description: "should not run" };
        },
      },
    );
    assert.equal(calls, 0);
    assert.equal(remote.body.messages[0].content[0].image_url.url, "http://127.0.0.1:9/secret.png");

    const image = "data:image/png;base64,QUJDREVGR0g=";
    const body = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }] };
    let started = 0;
    const sidecar = async () => {
      started += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { description: "coalesced panel", sidecarModel: "mock" };
    };
    const [a, b] = await Promise.all([
      applyVisionOffload(body, { provider: { isFree: false }, profile: { visionOffload: "sidecar" }, settings: {}, headers: {}, sidecar }),
      applyVisionOffload(body, { provider: { isFree: false }, profile: { visionOffload: "sidecar" }, settings: {}, headers: {}, sidecar }),
    ]);
    assert.equal(started, 1);
    assert.match(a.body.messages[0].content[0].text, /coalesced panel/);
    assert.match(b.body.messages[0].content[0].text, /coalesced panel/);
    assert.equal(imageCacheKey(image).length, 64);
  });

  it("writes unique same-directory temp files and prunes blob retention", () => {
    const file = path.join(home, "atomic.json");
    atomicWriteJson(file, { ok: true });
    atomicWriteFile(file, "{\"ok\":true}\n");
    assert.equal(fs.readdirSync(home).some((name) => name.endsWith(".tmp")), false);
    const dir = path.join(home, "prune-blobs");
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < BLOB_MAX_FILES + 5; i += 1) writeBlob(`blob-${i}-${"x".repeat(20)}`, dir);
    const left = fs.readdirSync(dir).filter((name) => name.endsWith(".txt"));
    assert.equal(left.length <= BLOB_MAX_FILES, true);
    const pruned = pruneBlobs(dir);
    assert.equal(pruned.files <= BLOB_MAX_FILES, true);
  });

  it("does not prune a user's old text file from the blob directory", () => {
    const dir = path.join(home, "user-docs");
    fs.mkdirSync(dir, { recursive: true });
    const notes = path.join(dir, "my-notes.txt");
    fs.writeFileSync(notes, "important");
    const old = new Date(Date.now() - 30 * 86400000);
    fs.utimesSync(notes, old, old);
    writeBlob("hello", dir);
    pruneBlobs(dir);
    assert.equal(fs.existsSync(notes), true);
    assert.equal(fs.readFileSync(notes, "utf8"), "important");
  });

  it("aborts the upstream request when the client disconnects", async () => {
    let upstreamClosed = false;
    const upstream = http.createServer((req, res) => {
      req.on("close", () => {
        upstreamClosed = true;
      });
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "late" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
        }
      }, 1500);
    });
    const upPort = await listen(upstream);
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, loopAllowlist: [], requestTimeoutMs: 5000, historyTruncation: "off", redactSecretsOnFreeTiers: false },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["first"], dailyBudgetUsd: 1 } },
      providers: [{
        id: "first",
        dialect: "openai",
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        apiKeyEnv: "MOCK_KEY",
        model: "mock",
        enabled: true,
        isFree: true,
        supportsTools: true,
        supportsVision: true,
        supportsSystemRole: true,
      }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1024 * 1024, blobSpilloverDir: blobDir, dailyBudgetDefault: 1 },
    });
    const port = await listen(proxy);
    const payload = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
    const client = http.request({
      hostname: "127.0.0.1",
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
    });
    client.on("error", () => {});
    client.end(payload);
    await new Promise((resolve) => setTimeout(resolve, 120));
    client.destroy();
    const deadline = Date.now() + 1500;
    while (!upstreamClosed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    try {
      assert.equal(upstreamClosed, true);
    } finally {
      await close(proxy);
      await close(upstream);
    }
  });

  it("loads home config by default and cwd config only with local", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cwd-"));
    const homeConfig = {
      profiles: { auto: { waterfall: ["home"], compression: "off" } },
      providers: [{ id: "home", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "home-model", inputCostPer1M: 1, outputCostPer1M: 1 }],
    };
    const cwdConfig = {
      profiles: { auto: { waterfall: ["cwd"], compression: "off" } },
      providers: [{ id: "cwd", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "cwd-model", inputCostPer1M: 1, outputCostPer1M: 1 }],
    };
    fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify(homeConfig));
    fs.writeFileSync(path.join(cwd, "providers.json"), JSON.stringify(cwdConfig));
    try {
      assert.equal(loadConfig({ cwd }).providers[0].id, "home");
      assert.equal(loadConfig({ cwd, local: true }).providers[0].id, "cwd");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(path.join(home, "providers.json"), { force: true });
    }
  });

  it("keeps the CLI entry on LF endings with a node shebang and dashboard free of innerHTML", () => {
    const bin = fs.readFileSync(path.join(ROOT, "bin", "stingyroute.js"));
    assert.equal(bin.includes(Buffer.from("\r\n")), false);
    assert.equal(bin.subarray(0, 19).toString(), "#!/usr/bin/env node");
    const dash = fs.readFileSync(path.join(ROOT, "src", "dashboard.html"), "utf8");
    assert.equal(dash.includes("innerHTML"), false);
    const server = fs.readFileSync(path.join(ROOT, "src", "server.js"), "utf8");
    assert.match(server, /x-content-type-options/);
    assert.match(server, /cache-control": "no-store"/);
    // The detailed docs live on the docs site, so the Shadow Bill wording is checked there.
    const docs = fs.readFileSync(path.join(ROOT, "docs", "docs.html"), "utf8");
    assert.match(docs, /SHADOW_BILL_INPUT_PER_1M/);
    assert.match(docs, /\$0\.50/);
  });
});
