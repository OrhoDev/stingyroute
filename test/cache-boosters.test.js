// Imported first on purpose: this module sits in an import cycle with config, optimizer and state.
import {
  boostForProvider, conversationKey, hasCacheControl, injectPassthroughCacheKey, promoteInstructions, promotePassthroughInstructions,
  resetCacheBoosterPins, trackCacheKeyRequest, sortTools, stabilizeToolOrder, wantsAutoCache,
} from "../src/cache-boosters.js";
import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, flushStateSync } from "../src/state.js";
import { DEFAULT_SETTINGS, DEFAULT_CACHE_BOOSTERS, mergeEditableConfig, normalizeCacheBoosters, validateConfig } from "../src/config.js";

const settings = (flags = {}) => ({ cacheBoosters: { ...DEFAULT_CACHE_BOOSTERS, ...flags } });
const tool = (name, extra = {}) => ({ type: "function", function: { name, parameters: { type: "object" } }, ...extra });
const names = (tools) => tools.map((item) => item.function?.name || item.name);
const mark = { type: "ephemeral" };
const long = "word ".repeat(1000);

beforeEach(() => resetCacheBoosterPins());

describe("cache booster settings", () => {
  const raw = (cacheBoosters) => ({ settings: { cacheBoosters }, profiles: { auto: { waterfall: ["a"] } }, providers: [{ id: "a", dialect: "openai", baseUrl: "http://127.0.0.1", model: "m", isFree: true }] });

  it("fills defaults, keeps passthrough off, and rejects wrong types", () => {
    assert.deepEqual(normalizeCacheBoosters(undefined), DEFAULT_CACHE_BOOSTERS);
    assert.equal(DEFAULT_CACHE_BOOSTERS.promoteGpt62InstructionsPassthrough, false);
    assert.equal(validateConfig(raw({ stabilizeToolOrder: false })).settings.cacheBoosters.anthropicAutoCache, true);
    assert.throws(() => normalizeCacheBoosters([]), /must be an object/);
    assert.throws(() => normalizeCacheBoosters({ anthropicAutoCache: "yes" }), /anthropicAutoCache must be a boolean/);
  });

  it("merges a partial live edit", () => {
    const live = { ...validateConfig(raw({ anthropicAutoCache: false })), runtime: { dailyBudgetDefault: 1 } };
    const next = mergeEditableConfig(live, { settings: { cacheBoosters: { openrouterSessionPin: false } } });
    assert.equal(next.settings.cacheBoosters.anthropicAutoCache, false);
    assert.equal(next.settings.cacheBoosters.openrouterSessionPin, false);
  });
});

describe("prompt_cache_key helpers", () => {
  const on = settings({ injectPromptCacheKeyPassthrough: true });
  const inject = (body, options = on) => injectPassthroughCacheKey(JSON.stringify(body), body, {}, options);

  it("guards passthrough injection", () => {
    const body = { model: "gpt-6.2", input: "hi" };
    assert.equal(inject(body, settings()), null);
    resetCacheBoosterPins();
    assert.equal(inject({ ...body, prompt_cache_key: "k" }), null);
    assert.equal(inject({ ...body, previous_response_id: "resp_1" }), null);
    assert.equal(inject({ ...body, conversation: "conv_1" }), null);
    assert.equal(inject({ model: "gpt-6.2", input: [] }), null);
    const text = `{"input":"hi","metadata":{"n":12345678901234567890}}`;
    assert.equal(injectPassthroughCacheKey(text, JSON.parse(text), {}, on), null);
    assert.match(inject(body).body.prompt_cache_key, /^sr-[0-9a-f]{32}$/);
  });

  it("counts only the last minute of requests for a key", () => {
    for (let i = 0; i < 20; i += 1) trackCacheKeyRequest("k", 1000 + i);
    assert.equal(trackCacheKeyRequest("other", 1020), 1);
    assert.equal(trackCacheKeyRequest("k", 1020), 21);
    assert.equal(trackCacheKeyRequest("k", 1000 + 2 * 60_000), 1);
  });
});

describe("GPT-6.2 instructions promotion", () => {
  const body = { model: "gpt-6.2-sol", instructions: "Be brief.", input: [{ role: "user", content: "hi" }] };

  it("moves instructions to the first developer message", () => {
    for (const model of ["gpt-6.2", "gpt-6.3-astra", "openai/gpt-6.2-mini"]) {
      const out = promoteInstructions({ ...body, model });
      assert.equal("instructions" in out, false);
      assert.deepEqual(out.input, [{ role: "developer", content: "Be brief." }, ...body.input]);
    }
  });

  it("leaves everything else alone", () => {
    const same = (value) => assert.equal(promoteInstructions(value), value);
    for (const model of ["gpt-6.1", "gpt-6", "gpt-6.20", "gpt-5.2", "claude-sonnet-5-6"]) same({ ...body, model });
    same({ ...body, input: "hi" });
    same({ ...body, instructions: "" });
    same({ ...body, previous_response_id: "resp_1" });
    same({ ...body, conversation: "conv_1" });
  });

  it("needs both switches on passthrough, and keeps the first decision for a conversation", () => {
    const text = JSON.stringify(body);
    assert.equal(promotePassthroughInstructions(text, body, {}, settings()), null);
    // Turned on mid-conversation: the cached prefix keeps its old shape.
    assert.equal(promotePassthroughInstructions(text, body, {}, settings({ promoteGpt62InstructionsPassthrough: true })), null);
    resetCacheBoosterPins();
    assert.equal(promotePassthroughInstructions(text, body, {}, settings({ promoteGpt62InstructionsPassthrough: true, promoteGpt62Instructions: false })), null);
    resetCacheBoosterPins();
    const out = promotePassthroughInstructions(text, body, {}, settings({ promoteGpt62InstructionsPassthrough: true }));
    assert.equal(out.body.input[0].role, "developer");
    assert.deepEqual(JSON.parse(out.payload), out.body);
  });

  it("does not rewrite a body with integers that would be rounded", () => {
    const text = `{"model":"gpt-6.2","instructions":"x","input":[],"metadata":{"n":12345678901234567890}}`;
    assert.equal(promotePassthroughInstructions(text, JSON.parse(text), {}, settings({ promoteGpt62InstructionsPassthrough: true })), null);
  });
});

describe("tool-order stabilizer", () => {
  it("sorts by name whatever order the client lists them in", () => {
    const a = sortTools([tool("zeta"), tool("alpha"), { name: "mid", input_schema: {} }]);
    const b = sortTools([{ name: "mid", input_schema: {} }, tool("zeta"), tool("alpha")]);
    assert.deepEqual(names(a), ["alpha", "mid", "zeta"]);
    assert.deepEqual(a, b);
    const sorted = [tool("a"), tool("b")];
    assert.equal(sortTools(sorted), sorted);
  });

  it("keeps cache markers at their positions", () => {
    const out = sortTools([tool("b"), tool("a", { cache_control: mark })]);
    assert.deepEqual(names(out), ["a", "b"]);
    assert.equal(out[0].cache_control, undefined);
    assert.deepEqual(out[1].cache_control, mark);
  });

  it("applies the first turn's choice to later turns", () => {
    const body = { tools: [tool("b"), tool("a")] };
    assert.equal(stabilizeToolOrder(body, "off-first", settings({ stabilizeToolOrder: false })), body);
    assert.equal(stabilizeToolOrder(body, "off-first", settings()), body);
    assert.deepEqual(names(stabilizeToolOrder(body, "on-first", settings()).tools), ["a", "b"]);
    assert.deepEqual(names(stabilizeToolOrder(body, "on-first", settings({ stabilizeToolOrder: false })).tools), ["a", "b"]);
  });
});

describe("conversation key", () => {
  const first = { role: "user", content: "fix the bug" };

  it("stays the same as a conversation grows and markers move", () => {
    const one = conversationKey({ system: "date: 1", messages: [first] });
    const two = conversationKey({ system: "date: 2", messages: [{ role: "user", content: [{ type: "text", text: "fix the bug", cache_control: mark }] }, { role: "assistant", content: "ok" }] });
    assert.equal(one, two);
    assert.match(one, /^[0-9a-f]{32}$/);
  });

  it("separates sessions and openings", () => {
    const body = { messages: [first] };
    assert.notEqual(conversationKey(body, { "x-claude-code-session-id": "1" }), conversationKey(body, { "x-claude-code-session-id": "2" }));
    assert.notEqual(conversationKey(body), conversationKey({ messages: [{ role: "user", content: "other" }] }));
    assert.equal(conversationKey({ input: "fix the bug" }), conversationKey(body));
  });
});

describe("Anthropic automatic caching", () => {
  const body = { messages: [{ role: "user", content: long }] };
  const wants = (value = body, headers = {}, key = "k", flags = {}, tokens = 2000) => wantsAutoCache(value, headers, key, settings(flags), tokens);

  it("wants it only for large, unmarked requests from other clients", () => {
    assert.equal(wants(), true);
    assert.equal(wants(body, {}, "small", {}, 1023), false);
    assert.equal(wants(body, {}, "off", { anthropicAutoCache: false }), false);
    for (const headers of [{ "user-agent": "claude-cli/2.1" }, { "x-app": "cli" }, { "x-claude-code-session-id": "s" }]) assert.equal(wants(body, headers, "cc"), false);
  });

  it("never adds to a conversation whose client places its own markers", () => {
    const marked = { messages: [{ role: "user", content: [{ type: "text", text: long, cache_control: { type: "ephemeral", ttl: "1h" } }] }] };
    assert.equal(hasCacheControl(marked), true);
    assert.equal(wants(marked), false);
    assert.equal(wants(), false);
    assert.equal(wants({ ...body, cache_control: mark }, {}, "top"), false);
  });

  it("only reaches providers that accept cache_control, and never joins existing breakpoints", () => {
    const boost = { key: "k", autoCache: true, settings: settings() };
    const out = (provider, value = body) => boostForProvider(value, provider, boost).body.cache_control;
    assert.deepEqual(out({ dialect: "anthropic", model: "claude-sonnet-5-6" }), mark);
    assert.deepEqual(out({ dialect: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-5.6" }), mark);
    assert.equal(out({ dialect: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }), undefined);
    assert.equal(out({ dialect: "anthropic", explicitCacheControl: false }), undefined);
    assert.equal(out({ dialect: "anthropic" }, { messages: [{ role: "user", content: [{ type: "text", text: "a", cache_control: mark }] }] }), undefined);
  });
});

describe("OpenRouter session pinning", () => {
  const router = { dialect: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-flash" };
  const boost = (key = "abc", flags = {}) => ({ key, autoCache: false, settings: settings(flags) });

  it("adds a session id and never a provider order", () => {
    const { body, applied } = boostForProvider({ messages: [] }, router, boost());
    assert.equal(body.session_id, "sr-abc");
    assert.equal("provider" in body, false);
    assert.deepEqual(applied, ["openrouterSessionPin"]);
  });

  it("respects the client, the provider config and the switch", () => {
    const skipped = (body, provider = router, options = boost()) => assert.deepEqual(boostForProvider(body, provider, options).applied, []);
    skipped({ session_id: "mine" });
    skipped({}, { ...router, extraBody: { session_id: "fixed" } });
    skipped({}, { ...router, stripFields: ["session_id"] });
    skipped({}, { ...router, baseUrl: "https://api.openai.com/v1" });
    skipped({}, router, boost("off", { openrouterSessionPin: false }));
  });
});

describe("cache boosters through the proxy", () => {
  let dir;
  let upstream;
  let upstreamPort;
  let proxy;
  const seen = [];
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  };

  before(async () => {
    process.env.BOOSTER_MOCK_KEY = "provider-key";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-boost-"));
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        const reply = req.url.includes("messages")
          ? { id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }
          : req.url.includes("responses")
            ? { id: "resp_1", usage: { input_tokens: 5, output_tokens: 1 } }
            : { id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
    upstreamPort = await listen(upstream);
  });

  after(async () => {
    await close(upstream);
    delete process.env.BOOSTER_MOCK_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    seen.length = 0;
    resetMemoryForTests();
    setStatePath(path.join(dir, `state-${Math.random().toString(36).slice(2)}.json`));
    mock.method(console, "log", () => {});
  });

  afterEach(async () => {
    mock.restoreAll();
    if (proxy) await close(proxy);
    proxy = null;
    flushStateSync();
  });

  async function start(provider = {}, extra = {}) {
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, requestTimeoutMs: 5000, ...extra },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["p"] } },
      providers: [{ id: "p", dialect: "openai", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "BOOSTER_MOCK_KEY", model: "mock-model", isFree: true, supportsTools: true, supportsSystemRole: true, enabled: true, inputCostPer1M: 0, outputCostPer1M: 0, resetUtcHour: 0, ...provider }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 1, codexPassthroughUrl: `http://127.0.0.1:${upstreamPort}` },
    });
    return listen(proxy);
  }

  async function call(port, url, body, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    assert.equal(res.status, 200, await res.clone().text());
    return res;
  }

  async function stats(port) {
    return (await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json()).cacheBoosters;
  }

  const user = { role: "user", content: long };

  it("sorts tools on every endpoint, streaming or not, and counts changed requests once", async () => {
    const port = await start();
    await call(port, "/v1/chat/completions", { model: "auto", messages: [user], tools: [tool("b"), tool("a")] });
    assert.deepEqual(names(seen[0].body.tools), ["a", "b"]);
    await call(port, "/v1/responses", { model: "auto", input: "hi", tools: [{ type: "function", name: "d" }, { type: "function", name: "c" }] });
    assert.deepEqual(names(seen[1].body.tools), ["c", "d"]);
    await call(port, "/v1/chat/completions", { model: "auto", messages: [user], tools: [tool("a"), tool("b")] });
    assert.equal((await stats(port)).stabilizeToolOrder, 2);
    // The mock answers with JSON, so only what was sent upstream matters here.
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "auto", stream: true, messages: [user], tools: [tool("z"), tool("y")] }) }).then((res) => res.text());
    assert.deepEqual(names(seen[3].body.tools), ["y", "z"]);
  });

  it("adds top-level cache_control for API-key /v1/messages only", async () => {
    const port = await start({ dialect: "anthropic", model: "claude-sonnet-5-6", isFree: false });
    const body = { model: "auto", max_tokens: 10, messages: [user] };
    await call(port, "/v1/messages", body);
    assert.deepEqual(seen[0].body.cache_control, mark);
    await call(port, "/v1/messages", body, { "user-agent": "claude-cli/2.1.0" });
    assert.equal(hasCacheControl(seen[1].body), false);
    await call(port, "/v1/messages", { ...body, messages: [{ role: "user", content: "hi" }] });
    assert.equal(hasCacheControl(seen[2].body), false);
    await call(port, "/v1/chat/completions", { model: "auto", messages: [{ role: "user", content: `${long} chat` }] });
    assert.equal(seen[3].body.cache_control, undefined);
    assert.equal((await stats(port)).anthropicAutoCache, 1);
  });

  it("leaves a client's own markers as they were", async () => {
    const port = await start({ dialect: "anthropic", model: "claude-sonnet-5-6", isFree: false });
    const ttl = { type: "ephemeral", ttl: "1h" };
    await call(port, "/v1/messages", { model: "auto", max_tokens: 10, messages: [{ role: "user", content: [{ type: "text", text: long, cache_control: ttl }] }] });
    assert.equal(seen[0].body.cache_control, undefined);
    assert.deepEqual(seen[0].body.messages[0].content[0].cache_control, ttl);
    assert.equal((await stats(port)).anthropicAutoCache, 0);
  });

  it("sends one session id for every turn of an OpenRouter conversation", async () => {
    const real = http.request;
    // OpenRouter is recognised by hostname, so its HTTPS calls are redirected to the mock here.
    mock.method(https, "request", (options, callback) => real({ ...options, protocol: "http:", hostname: "127.0.0.1", port: upstreamPort }, callback));
    const port = await start({ baseUrl: "https://openrouter.ai/api/v1" });
    await call(port, "/v1/chat/completions", { model: "auto", messages: [user] });
    await call(port, "/v1/chat/completions", { model: "auto", messages: [user, { role: "assistant", content: "ok" }, { role: "user", content: "more" }] });
    assert.match(seen[0].body.session_id, /^sr-[0-9a-f]{32}$/);
    assert.equal(seen[1].body.session_id, seen[0].body.session_id);
    assert.equal(seen[0].body.provider, undefined);
    assert.equal((await stats(port)).openrouterSessionPin, 2);
  });

  // OpenAI is recognised by hostname, so its HTTPS calls are redirected to the mock here.
  const redirectHttps = () => {
    const real = http.request;
    mock.method(https, "request", (options, callback) => real({ ...options, protocol: "http:", hostname: "127.0.0.1", port: upstreamPort }, callback));
  };
  const openai = { baseUrl: "https://api.openai.com/v1" };
  const codexHeaders = { authorization: "Bearer opaque-chatgpt-token", "chatgpt-account-id": "acct" };
  const codexSub = (extra) => ({ subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, codex: true }, ...extra });
  const full = async (port) => (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();

  it("adds one prompt_cache_key per conversation on API-key /v1/responses", async () => {
    redirectHttps();
    const port = await start(openai);
    await call(port, "/v1/responses", { model: "auto", input: [user] });
    await call(port, "/v1/responses", { model: "auto", input: [user, { role: "assistant", content: "ok" }, { role: "user", content: "more" }] });
    await call(port, "/v1/responses", { model: "auto", input: "another conversation" });
    await call(port, "/v1/responses", { model: "auto", input: "hi", prompt_cache_key: "mine" });
    await call(port, "/v1/chat/completions", { model: "auto", messages: [user] });
    const keys = seen.map((request) => request.body.prompt_cache_key);
    assert.match(keys[0], /^sr-[0-9a-f]{32}$/);
    assert.equal(keys[1], keys[0]);
    assert.notEqual(keys[2], keys[0]);
    assert.equal(keys[3], "mine");
    assert.equal(keys[4], undefined);
    assert.equal((await stats(port)).injectPromptCacheKey, 3);
  });

  it("adds no key for other providers or when switched off", async () => {
    let port = await start();
    await call(port, "/v1/responses", { model: "auto", input: "hi", prompt_cache_key: "mine" });
    assert.equal(seen[0].body.prompt_cache_key, undefined);
    await close(proxy);
    redirectHttps();
    port = await start(openai, settings({ injectPromptCacheKey: false }));
    await call(port, "/v1/responses", { model: "auto", input: "hi" });
    assert.equal(seen[1].body.prompt_cache_key, undefined);
  });

  it("leaves Codex passthrough byte-faithful unless key injection is opted in", async () => {
    const body = { model: "gpt-6.1", input: [{ role: "user", content: "hi" }] };
    let port = await start({}, codexSub());
    await call(port, "/v1/responses", body, codexHeaders);
    assert.deepEqual(seen[0].body, body);
    await close(proxy);
    resetCacheBoosterPins();
    port = await start({}, codexSub(settings({ injectPromptCacheKeyPassthrough: true })));
    await call(port, "/v1/responses", body, codexHeaders);
    assert.match(seen[1].body.prompt_cache_key, /^sr-[0-9a-f]{32}$/);
    await call(port, "/v1/responses", { ...body, prompt_cache_key: "codex-own" }, codexHeaders);
    assert.equal(seen[2].body.prompt_cache_key, "codex-own");
    assert.equal((await stats(port)).injectPromptCacheKey, 1);
  });

  it("warns once a key passes 15 requests a minute", async () => {
    const port = await start({}, codexSub());
    const body = { model: "gpt-6.1", input: "hi", prompt_cache_key: "busy" };
    for (let i = 0; i < 15; i += 1) await call(port, "/v1/responses", body, codexHeaders);
    assert.deepEqual((await full(port)).cacheKeyWarnings, []);
    await call(port, "/v1/responses", body, codexHeaders);
    await call(port, "/v1/responses", body, codexHeaders);
    await call(port, "/v1/responses", { ...body, prompt_cache_key: "quiet" }, codexHeaders);
    const warnings = (await full(port)).cacheKeyWarnings;
    assert.equal(warnings.length, 1);
    assert.deepEqual([warnings[0].key, warnings[0].rpm, warnings[0].peakRpm, warnings[0].limit], ["busy", 17, 17, 15]);
  });

  it("warns for injected keys on the API path too", async () => {
    redirectHttps();
    const port = await start(openai);
    for (let i = 0; i < 16; i += 1) await call(port, "/v1/responses", { model: "auto", input: "same opening" });
    const [warning] = (await full(port)).cacheKeyWarnings;
    assert.equal(warning.key, seen[0].body.prompt_cache_key);
    assert.equal(warning.rpm, 16);
  });

  it("promotes instructions on Codex passthrough only when opted in", async () => {
    const headers = { authorization: "Bearer opaque-chatgpt-token", "chatgpt-account-id": "acct" };
    const body = { model: "gpt-6.3-astra", instructions: "You are Codex.", input: [{ role: "user", content: "hi" }], tools: [{ type: "function", name: "b" }, { type: "function", name: "a" }] };
    const sub = (extra) => ({ subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, codex: true }, ...extra });
    let port = await start({}, sub());
    await call(port, "/v1/responses", body, headers);
    assert.deepEqual(seen[0].body, body);
    await close(proxy);
    resetCacheBoosterPins();
    port = await start({}, sub(settings({ promoteGpt62InstructionsPassthrough: true })));
    await call(port, "/v1/responses", body, headers);
    assert.equal(seen[1].body.instructions, undefined);
    assert.deepEqual(seen[1].body.input[0], { role: "developer", content: "You are Codex." });
    assert.deepEqual(seen[1].body.tools, body.tools);
    assert.equal((await stats(port)).promoteGpt62Instructions, 1);
  });
});
