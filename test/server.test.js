import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer, listenProxy } from "../src/server.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests, setCooldown } from "../src/state.js";
import { resetImageCacheForTests, setImageCachePath } from "../src/image-cache.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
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

async function readJson(res) {
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function makeConfig(portA, portB, extras = {}) {
  return {
    settings: {
      loopThreshold: 3,
      loopAllowlist: ["wait", "sleep"],
      defaultCooldownSeconds: 60,
      dailyQuotaCooldownSeconds: 3600,
      requestTimeoutMs: 5000,
      historyTruncation: "off",
      redactSecretsOnFreeTiers: false,
      keepRecentToolMessages: 2,
      olderToolMaxChars: 600,
      singleToolMaxChars: 12000,
    },
    profiles: {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: extras.waterfall || ["first", "second"] },
    },
    providers: [
      {
        id: "first",
        dialect: "openai",
        baseUrl: `http://127.0.0.1:${portA}/v1`,
        apiKeyEnv: "MOCK_KEY",
        model: "mock-a",
        isFree: true,
        mayLogOrTrain: false,
        supportsTools: true,
        supportsVision: true,
        supportsSystemRole: true,
        supportsStreamOptions: true,
        enabled: true,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        resetUtcHour: 0,
      },
      {
        id: "second",
        dialect: "openai",
        baseUrl: `http://127.0.0.1:${portB}/v1`,
        apiKeyEnv: "MOCK_KEY",
        model: "mock-b",
        isFree: true,
        mayLogOrTrain: false,
        supportsTools: true,
        supportsVision: true,
        supportsSystemRole: true,
        supportsStreamOptions: false,
        enabled: true,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        resetUtcHour: 0,
      },
    ],
    runtime: {
      host: "127.0.0.1",
      port: 0,
      proxyApiKey: extras.proxyApiKey || "",
      tunnel: Boolean(extras.tunnel),
      maxBodyBytes: 15 * 1024 * 1024,
      blobSpilloverDir: extras.blobDir,
      shadowBillInputPer1M: 0.5,
      shadowBillOutputPer1M: 2,
      dailyBudgetDefault: 1,
      providersPath: extras.providersPath,
    },
  };
}

describe("server", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-home-"));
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
    try {
      fs.unlinkSync(path.join(home, "providers.json"));
    } catch {
      // Config tests create this file on demand.
    }
    resetMemoryForTests();
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("fails over from HTTP 429 before flushing SSE headers", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    });
    const second = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: "hello" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "1", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir }));
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    assert.match(text, /hello/);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health.recent[0].route, ["first", "second"]);
    assert.equal(health.recent[0].failovers[0].id, "first");
    assert.equal(health.recent[0].failovers[0].reason, "http-429");
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("blocks the third identical tool call on history and response paths and respects the allowlist", async () => {
    const first = await startMock((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const chunk = {
            id: "1",
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: "c3", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          };
          res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "1",
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [{ id: "c3", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 2 },
          }),
        );
      });
    });
    const second = await startMock((req, res) => {
      res.writeHead(500);
      res.end("no");
    });
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first"] }));
    const port = await listen(proxy);

    const repeated = {
      model: "auto",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
        { role: "tool", tool_call_id: "c1", content: "a" },
        { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
        { role: "tool", tool_call_id: "c2", content: "b" },
        { role: "assistant", tool_calls: [{ id: "c3", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
        { role: "tool", tool_call_id: "c3", content: "c" },
      ],
    };
    const history = await readJson(
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(repeated),
      }),
    );
    assert.match(history.json.choices[0].message.content, /BLOCKED: Loop detected/);

    const twoPrior = {
      model: "auto",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
        { role: "tool", tool_call_id: "c1", content: "a" },
        { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
        { role: "tool", tool_call_id: "c2", content: "b" },
      ],
    };
    const responsePath = await readJson(
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(twoPrior),
      }),
    );
    assert.match(responsePath.json.choices[0].message.content, /BLOCKED: Loop detected/);

    const streamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...twoPrior, stream: true }),
    });
    const sse = await streamed.text();
    assert.match(sse, /BLOCKED: Loop detected/);
    assert.match(sse, /data: \[DONE\]/);

    const allowed = {
      model: "auto",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "wait", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "a" },
        { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "wait", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c2", content: "b" },
        { role: "assistant", tool_calls: [{ id: "c3", type: "function", function: { name: "wait", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c3", content: "c" },
      ],
    };
    const allowRes = await readJson(
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(allowed),
      }),
    );
    assert.equal(Boolean(allowRes.json.choices?.[0]?.message?.content?.includes("BLOCKED")), false);
    assert.equal(allowRes.json.choices[0].message.tool_calls[0].function.name, "lookup");

    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("normalizes Gemini-style streamed finish_reason stop to tool_calls", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "1",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup_sku", arguments: "{\"sku\":\"WIDGET-42\"}" } }],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const second = await startMock((req, res) => {
      res.writeHead(500);
      res.end("no");
    });
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first"] }));
    const port = await listen(proxy);
    const streamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "lookup" }],
        tools: [{ type: "function", function: { name: "lookup_sku", parameters: { type: "object", properties: {} } } }],
      }),
    });
    const sse = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(sse, /"finish_reason":"tool_calls"/);
    assert.doesNotMatch(sse, /"finish_reason":"stop"/);
    assert.match(sse, /data: \[DONE\]/);

    const anthropic = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        max_tokens: 32,
        messages: [{ role: "user", content: "lookup" }],
        tools: [{ name: "lookup_sku", input_schema: { type: "object", properties: {} } }],
      }),
    });
    const anthropicSse = await anthropic.text();
    assert.equal(anthropic.status, 200);
    assert.match(anthropicSse, /"stop_reason":"tool_use"/);
    assert.doesNotMatch(anthropicSse, /"stop_reason":"end_turn"/);

    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("serves the StingyRoute favicon and icon assets", async () => {
    const proxy = createProxyServer(makeConfig(1, 2, { blobDir, proxyApiKey: "sr_test_key_value_123456" }));
    const port = await listen(proxy);
    const dash = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(dash.status, 200);
    const html = await dash.text();
    assert.match(html, /rel="icon"/);
    assert.match(html, /data:image\/svg\+xml/);
    assert.match(html, /width="20" height="20"/);
    assert.match(html, /r="12\.5"/);
    const svg = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get("content-type"), /image\/svg\+xml/);
    assert.match(await svg.text(), /viewBox="0 0 32 32"/);
    const ico = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
    assert.equal(ico.status, 200);
    assert.match(ico.headers.get("content-type"), /image\/x-icon/);
    const icoBuf = Buffer.from(await ico.arrayBuffer());
    assert.equal(icoBuf.readUInt16LE(2), 1);
    assert.ok(icoBuf.readUInt16LE(4) >= 3);
    const png = await fetch(`http://127.0.0.1:${port}/icon.png`);
    assert.equal(png.status, 200);
    assert.match(png.headers.get("content-type"), /image\/png/);
    const pngBuf = Buffer.from(await png.arrayBuffer());
    assert.equal(pngBuf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const apple = await fetch(`http://127.0.0.1:${port}/apple-touch-icon.png`);
    assert.equal(apple.status, 200);
    await close(proxy);
  });

  it("rejects cross-origin browser requests", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir }));
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("enforces PROXY_API_KEY with timing-safe comparison on OpenAI and Anthropic routes", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const second = await startMock((req, res) => res.end("{}"));
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, proxyApiKey: "sr_test_key_value_123456", waterfall: ["first"] }));
    const port = await listen(proxy);

    const denied = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(denied.status, 401);

    const allowed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sr_test_key_value_123456" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(allowed.status, 200);

    const anthropicDenied = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(anthropicDenied.status, 401);

    const anthropicAllowed = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sr_test_key_value_123456" },
      body: JSON.stringify({ model: "auto", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(anthropicAllowed.status, 200);
    const anthropicJson = await anthropicAllowed.json();
    assert.equal(anthropicJson.type, "message");

    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("records a budget cap without adding spend", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const second = await startMock((req, res) => res.end("{}"));
    const config = makeConfig(first.port, second.port, { blobDir, waterfall: ["first"] });
    config.providers[0].isFree = false;
    config.providers[0].inputCostPer1M = 1;
    config.providers[0].outputCostPer1M = 1;
    config.profiles.auto.dailyBudgetUsd = 0;
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stingy-agent": "browser-agent" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chat.status, 429);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.totals.paidSpendUsd, 0);
    assert.equal(health.totals.requests, 0);
    assert.equal(health.recent[0].status, "budget_capped");
    assert.equal(health.recent[0].agent, "browser-agent");
    assert.equal(health.freeOnly, true);
    assert.equal(health.budgetCaps.some((cap) => cap.scope === "agent" && cap.id === "browser-agent"), false);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("records a request in the health feed and clears cooldowns", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
    });
    const second = await startMock((req, res) => res.end("{}"));
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first"] }));
    const port = await listen(proxy);
    const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chat.status, 200);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.recent.length >= 1, true);
    assert.equal(health.recent[0].provider, "first");
    const reset = await fetch(`http://127.0.0.1:${port}/dashboard/cooldowns/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(reset.status, 200);
    const blocked = await fetch(`http://127.0.0.1:${port}/dashboard/cooldowns/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    assert.equal(blocked.status, 403);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("persists state.json atomically across reload", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
    });
    const second = await startMock((req, res) => res.end("{}"));
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first"] }));
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    flushStateSync();
    const file = path.join(home, "state.json");
    assert.equal(fs.existsSync(file), true);
    resetMemoryForTests();
    const reloaded = loadState({ reload: true });
    assert.equal(reloaded.totals.requests >= 1, true);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("GET /api/config never leaks secret key values", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir }));
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/api/config`);
    const body = await res.json();
    const text = JSON.stringify(body);
    assert.equal(res.status, 200);
    assert.equal(body.providers[0].apiKeyEnv, "MOCK_KEY");
    assert.equal(body.providers[0].hasKey, true);
    assert.equal(Object.prototype.hasOwnProperty.call(body.providers[0], "apiKey"), false);
    assert.doesNotMatch(text, /mock-secret/);
    assert.doesNotMatch(text, /PROXY_API_KEY/);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("POST /api/config hot-reloads routing without wiping spend or cooldowns", async () => {
    const first = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "first" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    });
    const second = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "2", choices: [{ message: { role: "assistant", content: "second" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    });
    const providersPath = path.join(home, "providers.json");
    const config = makeConfig(first.port, second.port, { blobDir, providersPath, waterfall: ["first", "second"] });
    const proxy = createProxyServer(config);
    const port = await listen(proxy);

    const initial = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(initial.status, 200);
    const until = Date.now() + 60_000;
    setCooldown(loadState(), "first", until, 0);
    const before = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(before.recent.length >= 1, true);
    assert.equal(before.quotas.first.cooldownUntil >= until - 5, true);
    const rpmBefore = before.quotas.first.rpm;

    const payload = {
      settings: config.settings,
      profiles: {
        auto: {
          compression: "aggressive",
          outputStyle: "terse",
          dailyBudgetUsd: 0.25,
          waterfall: ["second", "first"],
        },
      },
      providers: [
        { id: "first", model: "mock-a", enabled: true },
        { id: "second", model: "mock-b", enabled: true },
      ],
    };
    const saved = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const savedBody = await saved.json();
    assert.equal(saved.status, 200);
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.config.profiles.auto.compression, "aggressive");
    assert.equal(savedBody.config.profiles.auto.outputStyle, "terse");
    assert.deepEqual(savedBody.config.profiles.auto.waterfall, ["second", "first"]);
    assert.equal(fs.existsSync(providersPath), true);
    const disk = JSON.parse(fs.readFileSync(providersPath, "utf8"));
    assert.equal(disk.profiles.auto.compression, "aggressive");
    assert.equal(disk.profiles.auto.outputStyle, "terse");
    assert.deepEqual(disk.profiles.auto.waterfall, ["second", "first"]);
    assert.equal(fs.readdirSync(home).some((name) => name.endsWith(".tmp")), false);
    assert.equal(config.profiles.auto.waterfall[0], "second");

    const routed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "again" }] }),
    });
    const routedJson = await routed.json();
    assert.equal(routed.status, 200);
    assert.equal(routedJson.choices[0].message.content, "second");

    const after = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(after.recent.length >= 2, true);
    assert.equal(after.quotas.first.cooldownUntil >= until - 5, true);
    assert.equal(after.quotas.first.rpm, rpmBefore);
    assert.equal(after.recent.some((row) => row.provider === "first"), true);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("POST /api/config keeps a provider added to providers.json while the server runs", async () => {
    const upstream = await startMock((req, res) => res.end("{}"));
    const providersPath = path.join(home, "providers.json");
    const config = makeConfig(upstream.port, upstream.port, { blobDir, providersPath });
    fs.writeFileSync(providersPath, JSON.stringify({ settings: config.settings, profiles: config.profiles, providers: config.providers }));
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const seen = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
      const disk = JSON.parse(fs.readFileSync(providersPath, "utf8"));
      disk.providers.push({ ...config.providers[0], id: "added", model: "mock-added" });
      disk.profiles.auto.waterfall.push("added");
      fs.writeFileSync(providersPath, JSON.stringify(disk));
      const saved = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings: { loopThreshold: 4 }, profiles: seen.profiles, providers: seen.providers }),
      });
      assert.equal(saved.status, 200);
      const after = JSON.parse(fs.readFileSync(providersPath, "utf8"));
      assert.equal(after.providers.some((provider) => provider.id === "added"), true);
      assert.deepEqual(after.profiles.auto.waterfall, ["first", "second", "added"]);
      assert.equal(after.settings.loopThreshold, 4);
      assert.equal(config.providers.some((provider) => provider.id === "added"), true);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("POST /api/config still lets the dashboard remove a known provider from a waterfall", async () => {
    const upstream = await startMock((req, res) => res.end("{}"));
    const providersPath = path.join(home, "providers.json");
    const config = makeConfig(upstream.port, upstream.port, { blobDir, providersPath });
    fs.writeFileSync(providersPath, JSON.stringify({ settings: config.settings, profiles: config.profiles, providers: config.providers }));
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const saved = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profiles: { auto: { ...config.profiles.auto, waterfall: ["first"] } } }),
      });
      assert.equal(saved.status, 200);
      assert.deepEqual(JSON.parse(fs.readFileSync(providersPath, "utf8")).profiles.auto.waterfall, ["first"]);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("POST /api/config turns a null profile budget into the default, not zero", async () => {
    const upstream = await startMock((req, res) => res.end("{}"));
    const config = makeConfig(upstream.port, upstream.port, { blobDir });
    delete config.profiles.auto.dailyBudgetUsd;
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profiles: { auto: { ...config.profiles.auto, dailyBudgetUsd: null } } }),
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.config.profiles.auto.dailyBudgetUsd, config.runtime.dailyBudgetDefault);
      const zero = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profiles: { auto: { ...config.profiles.auto, dailyBudgetUsd: 0 } } }),
      });
      assert.equal((await zero.json()).config.profiles.auto.dailyBudgetUsd, 0);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("records an in-flight paid request when the proxy shuts down", async () => {
    const { spawn } = await import("node:child_process");
    const stopHome = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-stop-"));
    const upstream = await startMock((req, res) => {
      req.resume();
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 10 } }));
      }, 3000);
    });
    fs.writeFileSync(path.join(stopHome, "providers.json"), JSON.stringify({
      settings: { historyTruncation: "off" },
      profiles: { auto: { waterfall: ["paid"], dailyBudgetUsd: 5 } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: `http://127.0.0.1:${upstream.port}/v1`, apiKeyEnv: "MOCK_KEY", model: "m", isFree: false, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1 }],
    }));
    const probe = http.createServer();
    const port = await listen(probe);
    await close(probe);
    const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stingyroute.js"), "start", "--port", String(port)], {
      env: { ...process.env, STINGYROUTE_HOME: stopHome, MOCK_KEY: "mock-secret" },
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    try {
      await new Promise((resolve) => child.stdout.on("data", (chunk) => { if (String(chunk).includes("listening")) resolve(); }));
      const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      }).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 500));
      child.send("stingyroute:shutdown");
      await new Promise((resolve) => child.on("exit", resolve));
      await pending;
      const state = JSON.parse(fs.readFileSync(path.join(stopHome, "state.json"), "utf8"));
      assert.equal(state.totals.paidSpendUsd > 0, true);
      assert.equal(state.recent[0].status, "failed");
    } finally {
      if (child.exitCode == null) child.kill();
      await close(upstream.server);
      fs.rmSync(stopHome, { recursive: true, force: true });
    }
  });

  it("rejects PDF documents on /v1/messages with an Anthropic 400 error", async () => {
    let hits = 0;
    const upstream = await startMock((req, res) => {
      hits += 1;
      res.end("{}");
    });
    const proxy = createProxyServer(makeConfig(upstream.port, upstream.port, { blobDir }));
    const port = await listen(proxy);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "auto",
          max_tokens: 16,
          messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }, { type: "text", text: "summarize" }] }],
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 400);
      assert.equal(body.type, "error");
      assert.equal(body.error.type, "invalid_request_error");
      assert.match(body.error.message, /plain-text documents/);
      assert.equal(hits, 0);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("POST /api/config rejects invalid input and non-local writes", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const config = makeConfig(first.port, second.port, { blobDir, providersPath: path.join(home, "providers.json") });
    const proxy = createProxyServer(config);
    const port = await listen(proxy);

    const invalid = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profiles: { auto: { compression: "wild", outputStyle: "off", waterfall: ["first"] } },
      }),
    });
    assert.equal(invalid.status, 400);

    const unknown = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["missing"] } },
      }),
    });
    assert.equal(unknown.status, 400);

    const secret = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["first"] } },
        apiKey: "should-not-be-accepted",
      }),
    });
    assert.equal(secret.status, 400);

    const forwarded = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "8.8.8.8" },
      body: JSON.stringify({ profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["first"] } } }),
    });
    assert.equal(forwarded.status, 403);

    const origin = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["first"] } } }),
    });
    assert.equal(origin.status, 403);

    await close(proxy);
    await close(first.server);
    await close(second.server);

    const tunneled = createProxyServer(makeConfig(1, 2, { blobDir, tunnel: true, providersPath: path.join(home, "providers.json") }));
    const tunnelPort = await listen(tunneled);
    const blocked = await fetch(`http://127.0.0.1:${tunnelPort}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["first"] } } }),
    });
    assert.equal(blocked.status, 403);
    await close(tunneled);
  });

  it("keeps serving after a prototype model name, a null body, and a dropped upstream stream", async () => {
    const first = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "1", choices: [{ delta: { content: "partial" }, finish_reason: null }] })}\n\n`);
        setTimeout(() => res.socket.destroy(), 40);
      });
    });
    const second = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "2", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first", "second"] }));
    const port = await listen(proxy);

    const timed = { signal: AbortSignal.timeout(4000) };
    const proto = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "toString", messages: [{ role: "user", content: "hi" }] }),
      ...timed,
    });
    assert.equal(proto.status, 404);
    assert.equal((await proto.json()).error.code, "model_not_found");

    const header = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stingy-profile": "constructor" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      ...timed,
    });
    assert.equal(header.status, 200);

    const empty = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
      ...timed,
    });
    assert.equal(empty.status, 400);

    const dropped = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }),
      ...timed,
    });
    assert.equal(dropped.status, 502);

    const again = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "still up" }] }),
      ...timed,
    });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).choices[0].message.content, "ok");

    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("fails over a streamed 404 the same way as a non-streamed 404", async () => {
    const first = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found" } }));
      });
    });
    const second = await startMock((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ id: "2", choices: [{ delta: { content: "second" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "2", choices: [{ message: { role: "assistant", content: "second" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    const proxy = createProxyServer(makeConfig(first.port, second.port, { blobDir, waterfall: ["first", "second"] }));
    const port = await listen(proxy);
    const plain = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).choices[0].message.content, "second");
    const streamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /second/);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("requires PROXY_API_KEY on a non-loopback bind and accepts a non-local Host", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const open = makeConfig(first.port, second.port, { blobDir });
    open.runtime.host = "0.0.0.0";
    await assert.rejects(() => listenProxy(open), /PROXY_API_KEY/);

    const locked = makeConfig(first.port, second.port, { blobDir, proxyApiKey: "sr_test_key_value_123456" });
    locked.runtime.host = "0.0.0.0";
    const proxy = createProxyServer(locked);
    const port = await listen(proxy);
    const denied = await rawRequest(port, { path: "/health", headers: { host: "example.test" } });
    assert.equal(denied.status, 401);
    const allowed = await rawRequest(port, { path: "/health", headers: { host: "example.test", authorization: "Bearer sr_test_key_value_123456" } });
    assert.equal(allowed.status, 200);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });

  it("POST /api/keys writes a provider key, hot-reloads hasKey, and never echoes the secret", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const envFile = path.join(home, ".env");
    fs.writeFileSync(envFile, "# keep-me\nOTHER_SETTING=1\nSETTER_KEY=old-value\n");
    delete process.env.SETTER_KEY;
    const config = makeConfig(first.port, second.port, { blobDir, envFile });
    config.runtime.envFile = envFile;
    config.providers[0].apiKeyEnv = "SETTER_KEY";
    config.providers[0].baseUrl = "https://example.invalid/v1";
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const secret = "setter-secret-value-do-not-echo";
    const logs = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    console.error = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const before = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(before.quotas.first.hasKey, false);

      const saved = await fetch(`http://127.0.0.1:${port}/api/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ envVar: "SETTER_KEY", value: secret }),
      });
      const savedText = await saved.text();
      const savedBody = JSON.parse(savedText);
      assert.equal(saved.status, 200);
      assert.deepEqual(savedBody, { ok: true, envVar: "SETTER_KEY", hasKey: true });
      assert.equal(savedText.includes(secret), false);
      assert.equal(savedText.includes("setter-secret"), false);

      const disk = fs.readFileSync(envFile, "utf8");
      assert.match(disk, /# keep-me/);
      assert.match(disk, /OTHER_SETTING=1/);
      assert.match(disk, /^SETTER_KEY=setter-secret-value-do-not-echo$/m);
      assert.equal(disk.includes("\r"), false);
      assert.equal(fs.readdirSync(home).some((name) => name.endsWith(".tmp")), false);

      const after = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(after.quotas.first.hasKey, true);
      const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
      assert.equal(cfg.providers[0].hasKey, true);
      assert.equal(JSON.stringify(cfg).includes(secret), false);
      assert.equal(logs.join("\n").includes(secret), false);
    } finally {
      console.log = origLog;
      console.error = origError;
      delete process.env.SETTER_KEY;
      await close(proxy);
      await close(first.server);
      await close(second.server);
    }
  });

  it("POST /api/keys rejects injection, arbitrary env vars, and non-local writes", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const envFile = path.join(home, ".env");
    fs.writeFileSync(envFile, "SETTER_KEY=\n");
    delete process.env.SETTER_KEY;
    const config = makeConfig(first.port, second.port, { blobDir });
    config.runtime.envFile = envFile;
    config.providers[0].apiKeyEnv = "SETTER_KEY";
    config.providers[0].baseUrl = "https://example.invalid/v1";
    const proxy = createProxyServer(config);
    const port = await listen(proxy);

    const post = (body, headers = {}) =>
      fetch(`http://127.0.0.1:${port}/api/keys`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    const newline = await post({ envVar: "SETTER_KEY", value: "abc\nPATH=hacked" });
    assert.equal(newline.status, 400);
    const cr = await post({ envVar: "SETTER_KEY", value: "abc\rHOST=evil" });
    assert.equal(cr.status, 400);
    assert.equal(fs.readFileSync(envFile, "utf8").includes("PATH=hacked"), false);
    assert.equal(fs.readFileSync(envFile, "utf8").includes("HOST=evil"), false);

    for (const envVar of ["PATH", "NODE_OPTIONS", "PROXY_API_KEY", "UNKNOWN_KEY"]) {
      const denied = await post({ envVar, value: "nope" });
      assert.equal(denied.status, 400);
    }

    const plain = await fetch(`http://127.0.0.1:${port}/api/keys`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ envVar: "SETTER_KEY", value: "x" }),
    });
    assert.equal(plain.status, 400);

    const arrayBody = await post("[1,2]");
    assert.equal(arrayBody.status, 400);

    const forwarded = await post({ envVar: "SETTER_KEY", value: "x" }, { "x-forwarded-for": "8.8.8.8" });
    assert.equal(forwarded.status, 403);
    const cf = await post({ envVar: "SETTER_KEY", value: "x" }, { "cf-connecting-ip": "1.1.1.1" });
    assert.equal(cf.status, 403);
    const fwd = await post({ envVar: "SETTER_KEY", value: "x" }, { forwarded: "for=8.8.8.8" });
    assert.equal(fwd.status, 403);

    const origin = await post({ envVar: "SETTER_KEY", value: "x" }, { origin: "https://evil.example" });
    assert.equal(origin.status, 403);

    const host = await rawRequest(port, {
      path: "/api/keys",
      headers: { host: "evil.example", "content-type": "application/json" },
    });
    assert.equal(host.status, 403);

    await close(proxy);

    const locked = makeConfig(first.port, second.port, { blobDir, proxyApiKey: "sr_test_key_value_123456" });
    locked.runtime.envFile = envFile;
    locked.providers[0].apiKeyEnv = "SETTER_KEY";
    const lockedProxy = createProxyServer(locked);
    const lockedPort = await listen(lockedProxy);
    const unauthorized = await fetch(`http://127.0.0.1:${lockedPort}/api/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envVar: "SETTER_KEY", value: "x" }),
    });
    assert.equal(unauthorized.status, 401);
    await close(lockedProxy);
    await close(first.server);
    await close(second.server);

    const tunnelConfig = makeConfig(1, 2, { blobDir, tunnel: true });
    tunnelConfig.runtime.envFile = envFile;
    tunnelConfig.providers[0].apiKeyEnv = "SETTER_KEY";
    const tunnelServer = createProxyServer(tunnelConfig);
    const tunnelPort = await listen(tunnelServer);
    const blocked = await fetch(`http://127.0.0.1:${tunnelPort}/api/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envVar: "SETTER_KEY", value: "x" }),
    });
    assert.equal(blocked.status, 403);
    await close(tunnelServer);
    delete process.env.SETTER_KEY;
  });

  it("POST /api/keys clears a provider key and hot-reloads hasKey false", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const envFile = path.join(home, ".env");
    fs.writeFileSync(envFile, "# keep-me\nSETTER_KEY=present-secret\nOTHER_SETTING=1\n");
    process.env.SETTER_KEY = "present-secret";
    const config = makeConfig(first.port, second.port, { blobDir });
    config.runtime.envFile = envFile;
    config.providers[0].apiKeyEnv = "SETTER_KEY";
    config.providers[0].baseUrl = "https://example.invalid/v1";
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const before = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(before.quotas.first.hasKey, true);
      const cleared = await fetch(`http://127.0.0.1:${port}/api/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ envVar: "SETTER_KEY", action: "clear" }),
      });
      const body = await cleared.json();
      assert.equal(cleared.status, 200);
      assert.deepEqual(body, { ok: true, envVar: "SETTER_KEY", hasKey: false });
      const disk = fs.readFileSync(envFile, "utf8");
      assert.equal(disk.includes("SETTER_KEY="), false);
      assert.match(disk, /# keep-me/);
      assert.match(disk, /OTHER_SETTING=1/);
      assert.equal(process.env.SETTER_KEY, undefined);
      const after = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(after.quotas.first.hasKey, false);
    } finally {
      delete process.env.SETTER_KEY;
      await close(proxy);
      await close(first.server);
      await close(second.server);
    }
  });

  it("lets sidecar offload serve a text-only paid provider and never forwards raw images to it", async () => {
    const image = "data:image/png;base64,SIDECARBENCHIMAGE01";
    let sidecarCalls = 0;
    let sidecarFail = false;
    const paidBodies = [];
    const vision = await startMock((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        sidecarCalls += 1;
        if (sidecarFail) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "sidecar down" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "sidecar",
          choices: [{ message: { role: "assistant", content: "a small blue square" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        }));
      });
    });
    const paid = await startMock((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        paidBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "paid",
          choices: [{ message: { role: "assistant", content: "paid saw text" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        }));
      });
    });
    setImageCachePath(path.join(home, "image-cache.json"));
    resetImageCacheForTests();
    const config = makeConfig(vision.port, paid.port, { blobDir, waterfall: ["paid-text"] });
    config.settings.visionSidecarProfile = "cheap-vision";
    config.providers = [
      {
        ...config.providers[0],
        id: "vision",
        model: "mock-vision",
        supportsVision: true,
        isFree: true,
      },
      {
        ...config.providers[1],
        id: "paid-text",
        model: "mock-paid-text",
        supportsVision: false,
        isFree: false,
        inputCostPer1M: 0.1,
        outputCostPer1M: 0.1,
      },
    ];
    config.profiles = {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid-text"] },
      "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["vision"] },
      "sidecar-bench": {
        compression: "off",
        outputStyle: "off",
        dailyBudgetUsd: 1,
        waterfall: ["paid-text"],
        visionOffload: "sidecar",
      },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const payload = {
      model: "sidecar-bench",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: image } },
        ],
      }],
    };
    try {
      const miss = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const missJson = await miss.json();
      assert.equal(miss.status, 200);
      assert.equal(missJson.choices[0].message.content, "paid saw text");
      assert.equal(sidecarCalls, 1);
      assert.equal(paidBodies.length, 1);
      assert.equal(paidBodies[0].includes("image_url"), false);
      assert.match(paidBodies[0], /a small blue square/);
      const afterMiss = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(afterMiss.totals.imageCacheMisses >= 1, true);

      const hit = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(hit.status, 200);
      assert.equal(sidecarCalls, 1);
      assert.equal(paidBodies.length, 2);
      assert.equal(paidBodies[1].includes("image_url"), false);
      const afterHit = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(afterHit.totals.imageCacheHits >= 1, true);

      const raw = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-raw-vision": "1" },
        body: JSON.stringify(payload),
      });
      assert.equal(raw.status, 503);
      assert.equal(paidBodies.length, 2);
      assert.equal(sidecarCalls, 1);

      sidecarFail = true;
      resetImageCacheForTests();
      fs.rmSync(path.join(home, "image-cache.json"), { force: true });
      const failed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const failedJson = await failed.json();
      assert.equal(failed.status, 503);
      assert.equal(paidBodies.length, 2);
      assert.equal(paidBodies.some((body) => body.includes("image_url") || body.includes(image)), false);
      const skipped = failedJson.error?.skipped || [];
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      const recent = (health.recent || [])[0];
      assert.equal(
        skipped.some((item) => item.reason === "vision_sidecar_fallback")
          || (recent?.failovers || []).some((item) => item.reason === "vision_sidecar_fallback"),
        true,
      );
    } finally {
      resetImageCacheForTests();
      await close(proxy);
      await close(vision.server);
      await close(paid.server);
    }
  });

  it("books paid sidecar spend against the calling agent budget", async () => {
    const image = "data:image/png;base64,SIDECARBUDGETIMAGE01";
    const vision = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "sidecar",
          choices: [{ message: { role: "assistant", content: "a small blue square" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000000, completion_tokens: 0 },
        }));
      });
    });
    const paid = await startMock((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "paid",
          choices: [{ message: { role: "assistant", content: "paid saw text" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 2 },
        }));
      });
    });
    setImageCachePath(path.join(home, "image-cache.json"));
    resetImageCacheForTests();
    const config = makeConfig(vision.port, paid.port, { blobDir, waterfall: ["paid-text"] });
    config.settings.visionSidecarProfile = "cheap-vision";
    config.providers = [
      {
        ...config.providers[0],
        id: "vision",
        model: "mock-vision",
        supportsVision: true,
        isFree: false,
        inputCostPer1M: 1,
        outputCostPer1M: 1,
      },
      {
        ...config.providers[1],
        id: "paid-text",
        model: "mock-paid-text",
        supportsVision: false,
        isFree: false,
        inputCostPer1M: 1,
        outputCostPer1M: 1,
      },
    ];
    config.profiles = {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["paid-text"] },
      "cheap-vision": { compression: "off", outputStyle: "off", dailyBudgetUsd: 10, waterfall: ["vision"] },
      "sidecar-bench": {
        compression: "off",
        outputStyle: "off",
        dailyBudgetUsd: 0.5,
        waterfall: ["paid-text"],
        visionOffload: "sidecar",
      },
    };
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    try {
      const first = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-agent": "alice" },
        body: JSON.stringify({
          model: "sidecar-bench",
          messages: [{ role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: image } }] }],
        }),
      });
      // The paid sidecar spends $1 against alice, which already exceeds the $0.50 parent budget.
      assert.equal(first.status, 429);
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal((health.today?.byAgent?.alice || 0) >= 1, true);
      assert.equal(health.today?.byAgent?.sidecar || 0, 0);
      const second = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-stingy-agent": "alice" },
        body: JSON.stringify({ model: "sidecar-bench", messages: [{ role: "user", content: "again" }] }),
      });
      assert.equal(second.status, 429);
    } finally {
      resetImageCacheForTests();
      await close(proxy);
      await close(vision.server);
      await close(paid.server);
    }
  });

  it("returns HTTP 413 before closing an oversized request", async () => {
    const first = await startMock((req, res) => res.end("{}"));
    const second = await startMock((req, res) => res.end("{}"));
    const config = makeConfig(first.port, second.port, { blobDir });
    config.runtime.maxBodyBytes = 32;
    const proxy = createProxyServer(config);
    const port = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(200) }] }),
    });
    assert.equal(res.status, 413);
    await close(proxy);
    await close(first.server);
    await close(second.server);
  });
});
