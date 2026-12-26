// Claude Code auto mode conformance and the strict offload guard.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { routeChat } from "../src/router.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { canOffload } from "../src/passthrough-claude.js";
import { carriesSafeguards, isFallbackCheck, guardedReason } from "../src/auto-mode.js";

const TOKEN = "sk-ant-oat01-SUBSCRIPTION-TOKEN";
const BETA = "oauth-2025-04-20,dangerous-tool-use-2026-09-03";
// Odd spacing, key order and number formats, so any reserialization shows.
const SAFEGUARDS = `"safeguards": [ {"type":"dangerous_tool_use" , "limit":1.50, "big":12345678901234567890} ]`;
const TOOL_ID = "toolu_01AbCdEf-XyZ_9";
const PING = `event: ping\ndata: {"type": "ping"}\n\n`;
const RESULTS = `{"tool_use":{"${TOOL_ID}":{"flagged":false}}}`;

const SSE = [
  `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n`,
  PING,
  `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"${TOOL_ID}","name":"Bash","input":{}}}\n\n`,
  `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
  PING,
  // No "usage" here: the review must be seen without it.
  `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","safeguard_results":${RESULTS}}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
].join("");

const JSON_REPLY = `{"id":"msg_2","type":"message","role":"assistant","content":[{"type":"tool_use","id":"${TOOL_ID}","name":"Bash","input":{}}],  "stop_reason":"TOOL_USE","usage":{"input_tokens":1000,"output_tokens":1000},"safeguard_results":${RESULTS}}`;

let dir;
let upstream;
let cheap;
let proxy;
let port;
let reply;
const seen = [];
const cheapSeen = [];
const originalLog = console.log;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
};

function mock(store, respond) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      store.push(entry);
      respond(entry, res);
    });
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function request({ method = "POST", url = "/v1/messages?beta=true", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

const subHeaders = (extra = {}) => ({
  authorization: `Bearer ${TOKEN}`,
  "anthropic-beta": BETA,
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
  "x-claude-code-session-id": "session-1",
  ...extra,
});

// The API-key route: the client presents no subscription token.
const apiHeaders = (extra = {}) => ({ "anthropic-beta": BETA, "content-type": "application/json", "x-claude-code-session-id": "session-1", ...extra });

const fallbackUserId = JSON.stringify(JSON.stringify({ session_id: "session-1", fallback_check: 1 }));

function rawBody({ messages = `[{"role":"user","content":"hello"}]`, extra = SAFEGUARDS, stream = false, model = "claude-sonnet-5-6" } = {}) {
  return `{ "model":"${model}",  "max_tokens": 64.0, "stream": ${stream},${extra ? ` ${extra},` : ""}\n  "messages": ${messages} }`;
}

function makeConfig({ settings = {}, sub = {}, runtime = {}, anthropic = true, budget = 5 } = {}) {
  const base = { supportsTools: true, supportsVision: true, supportsSystemRole: true, enabled: true, resetUtcHour: 0 };
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: {
        claude: true,
        codex: false,
        cacheSafeOnly: true,
        offloadHints: { enabled: false, classes: ["auxiliary", "subagent"], agentTypes: [], targetModel: "auto" },
        ...sub,
      },
      ...settings,
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: budget, waterfall: ["cheap"] } },
    providers: [
      { ...base, id: "cheap", dialect: "openai", baseUrl: `http://127.0.0.1:${cheap.port}/v1`, apiKeyEnv: "AM_CHEAP_KEY", model: "mock-cheap", isFree: true },
      ...(anthropic ? [{ ...base, id: "claude-api", dialect: "anthropic", baseUrl: "https://api.anthropic.com", apiKeyEnv: "AM_ANTHROPIC_KEY", model: "claude-sonnet-5-6", isFree: false }] : []),
    ],
    runtime: {
      host: "127.0.0.1",
      port: 0,
      proxyApiKey: "",
      tunnel: false,
      maxBodyBytes: 1e6,
      blobSpilloverDir: path.join(dir, "blobs"),
      dailyBudgetDefault: 5,
      anthropicPassthroughUrl: `http://127.0.0.1:${upstream.port}`,
      ...runtime,
    },
  };
}

async function start(options) {
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

const health = async () => JSON.parse((await request({ method: "GET", url: "/health" })).text);

describe("auto mode conformance and offload guard", () => {
  before(async () => {
    process.env.AM_CHEAP_KEY = "cheap-key";
    process.env.AM_ANTHROPIC_KEY = "sk-ant-api03-configured";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-auto-"));
    setStatePath(path.join(dir, "state.json"));
    const a = mock(seen, (entry, res) => reply(entry, res));
    const b = mock(cheapSeen, (entry, res) => send(res, 200, {
      id: "chatcmpl-1", object: "chat.completion", model: "mock-cheap",
      choices: [{ index: 0, message: { role: "assistant", content: "cheap" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
    upstream = { server: a, port: await listen(a) };
    cheap = { server: b, port: await listen(b) };
  });

  after(async () => {
    await close(upstream.server);
    await close(cheap.server);
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.AM_CHEAP_KEY;
    delete process.env.AM_ANTHROPIC_KEY;
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetCompactionGuard();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    seen.length = 0;
    cheapSeen.length = 0;
    console.log = () => {};
    reply = (entry, res) => {
      if (/"stream": ?true/.test(entry.body)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const piece of SSE.split(/(?<=\n\n)/)) res.write(piece);
        res.end();
        return;
      }
      send(res, 200, JSON_REPLY);
    };
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
    flushStateSync();
  });

  const history = (result) => JSON.stringify([
    { role: "user", content: "run the tests" },
    { role: "assistant", content: [{ type: "tool_use", id: TOOL_ID, name: "Bash", input: { command: "npm test" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: TOOL_ID, content: result }] },
  ]);
  const noisy = "waiting for the server\n".repeat(3000);

  for (const passthroughCompression of ["light", "off"]) {
    it(`forwards a safeguards request byte for byte with trimming ${passthroughCompression}`, async () => {
      await start({ settings: { passthroughCompression } });
      const body = rawBody({ messages: history(noisy) });
      const res = await request({ headers: subHeaders(), body });
      assert.equal(res.status, 200);
      assert.equal(seen[0].headers["anthropic-beta"], BETA);
      assert.ok(seen[0].body.includes(SAFEGUARDS));
      assert.ok(seen[0].body.includes(TOOL_ID));
      assert.equal(seen[0].body, body);
    });
  }

  it("leaves later turns of a conversation that sent safeguards untrimmed", async () => {
    await start({ settings: { passthroughCompression: "light" } });
    const plain = (text) => rawBody({ messages: history(noisy).replace("run the tests", text), extra: `"temperature": 1` });
    await request({ headers: subHeaders(), body: plain("another task") });
    assert.ok(seen[0].body.length < plain("another task").length, "ordinary conversations are still trimmed");
    await request({ headers: subHeaders(), body: rawBody({ messages: history(noisy) }) });
    await request({ headers: subHeaders(), body: plain("run the tests") });
    assert.equal(seen[2].body, plain("run the tests"));
  });

  it("never adds the cold-turn ledger to a safeguards request", async () => {
    await start({ settings: { sessionLedgerInject: true, sessionLedgerColdAfterMs: 1 } });
    const messages = JSON.parse(history("ok"));
    messages[1].content[0] = { type: "tool_use", id: TOOL_ID, name: "Read", input: { file_path: "/repo/app.js" } };
    await request({ headers: subHeaders(), body: rawBody({ messages: JSON.stringify(messages) }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    messages.push({ role: "assistant", content: "done" }, { role: "user", content: "continue" });
    const body = rawBody({ messages: JSON.stringify(messages) });
    await request({ headers: subHeaders(), body });
    assert.equal(seen[1].body, body);
    assert.equal(seen[1].headers["anthropic-beta"], BETA);
  });

  for (const [name, stream, expected] of [["streamed", true, SSE], ["non-streamed", false, JSON_REPLY]]) {
    it(`returns a ${name} response with safeguard_results, ids and casing unchanged`, async () => {
      await start();
      const res = await request({ headers: subHeaders(), body: rawBody({ stream }) });
      assert.equal(res.status, 200);
      assert.equal(res.text, expected);
    });
  }

  it("counts safeguards requests and safeguard_results responses", async () => {
    await start();
    await request({ headers: subHeaders(), body: rawBody({ stream: true }) });
    await request({ headers: subHeaders(), body: rawBody({ stream: false }) });
    await request({ headers: subHeaders(), body: rawBody({ extra: "" }) });
    const { totals } = await health();
    assert.equal(totals.safeguardRequests, 2);
    assert.equal(totals.safeguardResponses, 3);
  });

  it("forwards a fallback classifier request as sent, even where a guard would answer", async () => {
    await start({ settings: { loopThreshold: 1, sessionLedgerInject: true, sessionLedgerColdAfterMs: 1, agentGuard: { maxRequestsPerMinute: 1 } } });
    const body = rawBody({ messages: history(noisy), extra: `"metadata":{"user_id":${fallbackUserId}}` });
    for (let i = 0; i < 3; i += 1) {
      const res = await request({ headers: subHeaders(), body });
      assert.equal(res.status, 200);
      assert.equal(res.text, JSON_REPLY);
    }
    assert.equal(seen.length, 3);
    assert.ok(seen.every((entry) => entry.body === body));
    assert.equal((await health()).totals.fallbackCheckRequests, 3);
  });

  it("passes the retired-check 400 through with status and code", async () => {
    const error = `{"type":"error","error":{"type":"invalid_request_error","message":"retired","details":{"error_code":"auto_mode_gateway_check_retired"}}}`;
    reply = (entry, res) => send(res, 400, error);
    await start();
    const res = await request({ headers: subHeaders(), body: rawBody({ extra: `"metadata":{"user_id":${fallbackUserId}}` }) });
    assert.equal(res.status, 400);
    assert.equal(res.text, error);
  });

  for (const status of [429, 529]) {
    it(`passes an upstream ${status} through on the subscription`, async () => {
      const error = `{"type":"error","error":{"type":"x","message":"slow down"}}`;
      reply = (entry, res) => send(res, status, error, { "retry-after": "7", "x-should-retry": "true" });
      await start();
      const res = await request({ headers: subHeaders(), body: rawBody() });
      assert.deepEqual([res.status, res.text, res.headers["retry-after"], res.headers["x-should-retry"]], [status, error, "7", "true"]);
    });
  }

  const large = `"safeguards": {"policy":"${"p".repeat(1_200_000)}"}`;

  it("accepts a request made larger by safeguards on both routes", async () => {
    await start({ runtime: { maxBodyBytes: 200_000 } });
    for (const headers of [subHeaders(), apiHeaders()]) {
      const body = rawBody({ extra: large });
      const res = await request({ headers, body });
      assert.equal(res.status, 200);
      assert.equal(seen.at(-1).body, body);
    }
  });

  it("keeps the normal body limit for requests without safeguards", async () => {
    await start({ runtime: { maxBodyBytes: 200_000 } });
    const res = await request({ headers: apiHeaders(), body: rawBody({ extra: `"system":"${"s".repeat(300_000)}"` }) });
    assert.equal(res.status, 413);
    assert.equal(seen.length + cheapSeen.length, 0);
  });

  const guardedBodies = [["safeguards", SAFEGUARDS], ["fallback_check", `"metadata":{"user_id":${fallbackUserId}}`]];

  for (const [name, extra] of guardedBodies) {
    it(`never offloads a subscription turn with ${name}, by hint or by plan utilization`, async () => {
      for (const sub of [{ offloadHints: { enabled: true, classes: ["auxiliary"], agentTypes: [], targetModel: "auto" } }, { autoOffloadAtUtilization: 0.5 }]) {
        await start({ sub, runtime: { claudeRateLimit: { at: Date.now(), headers: { "5h-utilization": "0.9" } } } });
        const headers = subHeaders({ "x-claude-code-request-class": "auxiliary" });
        assert.equal((await request({ headers, body: rawBody({ extra }) })).status, 200);
        await close(proxy);
        proxy = null;
      }
      assert.equal(seen.length, 2);
      assert.equal(cheapSeen.length, 0);
    });

    it(`keeps ${name} on the subscription even mid-turn after an offload`, async () => {
      await start({ sub: { offloadHints: { enabled: true, classes: ["subagent"], agentTypes: [], targetModel: "auto" } } });
      const headers = subHeaders({ "x-claude-code-request-class": "subagent" });
      await request({ headers, body: rawBody({ extra: "" }) });
      assert.equal(cheapSeen.length, 1);
      const messages = history("ok").replace("run the tests", "hello");
      await request({ headers, body: rawBody({ messages, extra }) });
      assert.equal(cheapSeen.length, 1);
      assert.equal(seen.length, 1);
    });

    it(`sends an API-key request with ${name} natively to Anthropic only`, async () => {
      await start();
      for (const stream of [false, true]) {
        const body = rawBody({ extra, stream, messages: history(noisy) });
        const res = await request({ headers: apiHeaders(), body });
        assert.equal(res.status, 200);
        assert.equal(res.text, stream ? SSE : JSON_REPLY);
        assert.equal(seen.at(-1).body, body);
        assert.equal(seen.at(-1).headers["anthropic-beta"], BETA);
        assert.equal(seen.at(-1).headers["x-api-key"], "sk-ant-api03-configured");
        assert.equal(seen.at(-1).url, "/v1/messages?beta=true");
      }
      assert.equal(cheapSeen.length, 0);
      assert.ok((await health()).today.paidSpendUsd > 0, "the spend counts toward the daily cap");
    });

    it(`refuses an API-key request with ${name} rather than use another provider or model`, async () => {
      for (const [options, model] of [[{ anthropic: false }, "claude-sonnet-5-6"], [{}, "auto"], [{}, "mock-cheap"]]) {
        await start(options);
        const res = await request({ headers: apiHeaders(), body: rawBody({ extra, model }) });
        assert.equal(res.status, 400);
        assert.ok(res.text.includes(name));
        await close(proxy);
        proxy = null;
      }
      assert.equal(seen.length + cheapSeen.length, 0);
    });

    it(`refuses ${name} on the OpenAI-format routes`, async () => {
      await start();
      for (const [url, field] of [["/v1/chat/completions", "messages"], ["/v1/responses", "input"]]) {
        const res = await request({ url, headers: { "content-type": "application/json" }, body: `{"model":"auto",${extra},"${field}":[{"role":"user","content":"hi"}]}` });
        assert.equal(res.status, 400);
      }
      assert.equal(seen.length + cheapSeen.length, 0);
    });

    it(`never sends ${name} to ChatGPT through the Codex passthrough`, async () => {
      await start({ sub: { codex: true }, runtime: { codexPassthroughUrl: `http://127.0.0.1:${upstream.port}` } });
      const res = await request({
        url: "/v1/responses",
        headers: { authorization: "Bearer opaque-chatgpt-token", "chatgpt-account-id": "acct", "content-type": "application/json" },
        body: `{"model":"gpt-6.2",${extra},"input":[{"role":"user","content":"hi"}]}`,
      });
      assert.equal(res.status, 400);
      assert.equal(seen.length, 0);
    });

    it(`has the routing pipeline itself refuse ${name}`, async () => {
      const clientBody = JSON.parse(rawBody({ extra }));
      const result = await routeChat({ config: makeConfig(), body: { model: "auto", messages: clientBody.messages }, clientBody, headers: {} });
      assert.equal(result.status, 400);
      assert.equal(canOffload(clientBody), false);
      assert.equal(cheapSeen.length, 0);
    });
  }

  it("applies the daily cap to the native API route without inviting a retry", async () => {
    await start({ budget: 0.001 });
    assert.equal((await request({ headers: apiHeaders(), body: rawBody() })).status, 200);
    const res = await request({ headers: apiHeaders(), body: rawBody() });
    assert.equal(res.status, 429);
    assert.equal(res.headers["x-should-retry"], "false");
    assert.equal(seen.length, 1);
  });

  it("reads the two markers", () => {
    assert.equal(carriesSafeguards({ safeguards: null }), true);
    assert.equal(isFallbackCheck({ metadata: { user_id: '{"fallback_check":1}' } }), true);
    assert.equal(isFallbackCheck({ metadata: { user_id: 'user_x "fallback_check": 1' } }), true);
    assert.equal(isFallbackCheck({ metadata: { user_id: '{"fallback_check":0}' } }), false);
    assert.equal(guardedReason({ messages: [] }), "");
    assert.equal(loadState().totals.safeguardRequests, undefined);
  });
});
