import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests } from "../src/state.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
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
      auto: { compression: "off", dailyBudgetUsd: 1, waterfall: extras.waterfall || ["first", "second"] },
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
});
