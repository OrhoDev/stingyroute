import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { validateConfig, mergeEditableConfig, DEFAULT_SETTINGS } from "../src/config.js";
import { claudeSubRoute, isClaudeSubRequest, offloadTarget, confirmedLoop, upstreamOrigin } from "../src/passthrough-claude.js";
import { redactLogText } from "../src/redact.js";

const TOKEN = "sk-ant-oat01-SUBSCRIPTION-SECRET-TOKEN-abc123";
const BETA = "oauth-2025-04-20,totally-unknown-beta-2027-01-01";

let dir;
let upstream;
let provider;
let proxy;
let port;
let logs;
const originalLog = console.log;

const seen = [];
const offloaded = [];
let reply;
let providerStatus;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function mock(store, respond) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      store.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      respond(req, res);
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

function claudeHeaders(extra = {}) {
  return {
    authorization: `Bearer ${TOKEN}`,
    "anthropic-beta": BETA,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    "user-agent": "claude-cli/2.1.300 (external, cli)",
    ...extra,
  };
}

// Deliberately odd spacing: an untrimmed request must arrive byte for byte.
const RAW_BODY = `{ "model": "claude-sonnet-5-6",  "max_tokens": 1.0,
  "system": [{"type":"text","text":"x-anthropic-billing-header: cc_version=1"},{"type":"text","text":"You are Claude Code.","cache_control":{"type":"ephemeral"}}],
  "metadata": {"user_id":"{\\"session_id\\":\\"s1\\"}"}, "output_config": {"effort":"high"},
  "messages": [{"role":"user","content":"hello"}] }`;

function makeConfig({ sub = {}, settings = {}, runtime = {}, profiles } = {}) {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      loopThreshold: 3,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: {
        claude: true,
        codex: false,
        cacheSafeOnly: true,
        offloadHints: { enabled: false, classes: ["auxiliary", "compaction"], agentTypes: [], targetModel: "auto" },
        ...sub,
      },
      ...settings,
    },
    profiles: profiles || { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cheap"] } },
    providers: [{
      id: "cheap",
      dialect: "openai",
      baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      apiKeyEnv: "SUB_MOCK_KEY",
      model: "mock-cheap",
      isFree: true,
      supportsTools: true,
      supportsVision: true,
      supportsSystemRole: true,
      enabled: true,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      resetUtcHour: 0,
    }],
    runtime: {
      host: "127.0.0.1",
      port: 0,
      proxyApiKey: "",
      tunnel: false,
      maxBodyBytes: 1e6,
      blobSpilloverDir: path.join(dir, "blobs"),
      dailyBudgetDefault: 1,
      anthropicPassthroughUrl: `http://127.0.0.1:${upstream.port}`,
      ...runtime,
    },
  };
}

async function start(options) {
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

describe("Claude Code subscription passthrough", () => {
  before(async () => {
    process.env.SUB_MOCK_KEY = "provider-own-key";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-sub-"));
    setStatePath(path.join(dir, "state.json"));
    const a = mock(seen, (req, res) => reply(req, res));
    const b = mock(offloaded, (req, res) => {
      if (providerStatus !== 200) return send(res, providerStatus, { error: { message: "nope" } });
      send(res, 200, {
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "mock-cheap",
        choices: [{ index: 0, message: { role: "assistant", content: "cheap title" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      });
    });
    upstream = { server: a, port: await listen(a) };
    provider = { server: b, port: await listen(b) };
  });

  after(async () => {
    delete process.env.SUB_MOCK_KEY;
    await close(upstream.server);
    await close(provider.server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    seen.length = 0;
    offloaded.length = 0;
    providerStatus = 200;
    logs = [];
    console.log = (...args) => logs.push(args.join(" "));
    reply = (req, res) => send(res, 200, { id: "msg_1", type: "message", content: [], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 } });
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
  });

  it("forwards headers, query string and an untrimmed body verbatim", async () => {
    await start();
    const res = await request({ headers: claudeHeaders({ "anthropic-workspace-id": "ws_1", "x-app": "cli", "x-stingy-agent": "me", cookie: "a=b" }), body: RAW_BODY });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    const [call] = seen;
    assert.equal(call.url, "/v1/messages?beta=true");
    assert.equal(call.body, RAW_BODY);
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers["anthropic-beta"], BETA);
    assert.equal(call.headers["anthropic-version"], "2023-06-01");
    assert.equal(call.headers["anthropic-workspace-id"], "ws_1");
    assert.equal(call.headers["user-agent"], "claude-cli/2.1.300 (external, cli)");
    assert.equal(call.headers["x-app"], "cli");
    assert.equal(call.headers["x-stingy-agent"], undefined);
    assert.equal(call.headers.cookie, undefined);
  });

  it("maps /messages to /v1/messages", async () => {
    await start();
    await request({ url: "/messages", headers: claudeHeaders(), body: RAW_BODY });
    assert.equal(seen[0].url, "/v1/messages");
  });

  it("trims only tool output, deterministically, and leaves system and tools alone", async () => {
    await start();
    const noisy = `\u001b[31m${"2026-12-25T10:00:00Z INFO same line\n".repeat(50)}\u001b[0m`;
    const body = {
      model: "claude-sonnet-5-6",
      system: [{ type: "text", text: "attribution" }, { type: "text", text: "prompt" }],
      tools: [{ name: "Bash", input_schema: { type: "object" } }],
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "sig" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "x" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: noisy, cache_control: { type: "ephemeral" } }] },
      ],
    };
    await request({ headers: claudeHeaders(), body: JSON.stringify(body) });
    await request({ headers: claudeHeaders(), body: JSON.stringify(body) });
    assert.equal(seen[0].body, seen[1].body);
    const sent = JSON.parse(seen[0].body);
    assert.deepEqual(sent.system, body.system);
    assert.deepEqual(sent.tools, body.tools);
    assert.deepEqual(sent.messages[0], body.messages[0]);
    const result = sent.messages[1].content[0];
    assert.equal(result.tool_use_id, "toolu_1");
    assert.deepEqual(result.cache_control, { type: "ephemeral" });
    assert.ok(result.content.length < noisy.length / 5);
    assert.ok(loadState().totals.claudeSubTokensStripped > 0);
  });

  it("keeps a 40k file read whole when the client has no read_blob tool", async () => {
    await start();
    const big = "const x = 1;\n".repeat(3200);
    const body = {
      model: "claude-sonnet-5-6",
      tools: [{ name: "Read" }],
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: big }] },
      ],
    };
    const raw = JSON.stringify(body);
    await request({ headers: claudeHeaders(), body: raw });
    assert.equal(seen[0].body, raw);
    await request({ headers: claudeHeaders(), body: JSON.stringify({ ...body, tools: [{ name: "Read" }, { name: "mcp__stingyroute__read_blob" }] }) });
    assert.match(seen[1].body, /full raw output saved: blob:/);
  });

  it("streams SSE as it arrives, forwards limit headers and counts usage", async () => {
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    reply = async (req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "request-id": "req_1",
        "anthropic-ratelimit-unified-5h-utilization": "0.42",
        "anthropic-ratelimit-unified-status": "allowed",
        "set-cookie": "no=1",
      });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3, cache_read_input_tokens: 97, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
      await gate;
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 25 }, safeguard_results: { a: 1 } })}\n\n`);
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    };
    await start();
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: claudeHeaders(),
      body: JSON.stringify({ model: "claude-opus-5-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const reader = response.body.getReader();
    const first = Buffer.from((await reader.read()).value).toString("utf8");
    assert.match(first, /message_start/);
    assert.doesNotMatch(first, /message_stop/);
    finish();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += Buffer.from(value).toString("utf8");
    }
    assert.match(rest, /safeguard_results/);
    assert.match(rest, /message_stop/);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("request-id"), "req_1");
    assert.equal(response.headers.get("anthropic-ratelimit-unified-5h-utilization"), "0.42");
    assert.equal(response.headers.get("anthropic-ratelimit-unified-status"), "allowed");
    assert.equal(response.headers.get("set-cookie"), null);

    const state = loadState();
    assert.equal(state.totals.claudeSubRequests, 1);
    assert.equal(state.totals.claudeSubCacheReadTokens, 97);
    assert.equal(state.totals.claudeSubOutputTokens, 25);
    assert.equal(state.totals.requests, 0);
    assert.equal(state.totals.paidSpendUsd, 0);
    assert.equal(state.recent[0].mode, "claude-sub");
    assert.equal(state.recent[0].costUsd, 0);
    assert.equal(state.recent[0].cacheHitRate, 0.97);
  });

  it("returns upstream errors and retry headers unmodified", async () => {
    await start();
    for (const status of [400, 401, 422, 429, 529]) {
      const errorBody = `{"type":"error","error":{"type":"x","message":"thinking.type: Input tag 'advisor_20260301' ${status}"}}`;
      reply = (req, res) => send(res, status, errorBody, { "retry-after": "17", "x-should-retry": "false" });
      const res = await request({ headers: claudeHeaders(), body: RAW_BODY });
      assert.equal(res.status, status);
      assert.equal(res.text, errorBody);
      assert.equal(res.headers["retry-after"], "17");
      assert.equal(res.headers["x-should-retry"], "false");
    }
    assert.equal(loadState().totals.claudeSubRequests || 0, 0);
  });

  it("forwards count_tokens and model discovery, and answers the HEAD probe", async () => {
    await start();
    reply = (req, res) => send(res, 200, { input_tokens: 12 });
    const count = await request({ url: "/v1/messages/count_tokens?beta=true", headers: claudeHeaders(), body: RAW_BODY });
    assert.equal(count.text, '{"input_tokens":12}');
    assert.equal(seen[0].url, "/v1/messages/count_tokens?beta=true");
    assert.equal(seen[0].body, RAW_BODY);

    reply = (req, res) => send(res, 200, { data: [] });
    const models = await request({ method: "GET", url: "/v1/models?limit=1000", headers: claudeHeaders() });
    assert.equal(models.text, '{"data":[]}');
    assert.equal(seen[1].url, "/v1/models?limit=1000");

    const probe = await request({ method: "HEAD", url: "/api/hello" });
    assert.equal(probe.status, 204);

    // Without an Anthropic header this is another client, which gets StingyRoute's own list.
    const local = await request({ method: "GET", url: "/v1/models", headers: { authorization: "Bearer eyJ.codex.token" } });
    assert.match(local.text, /mock-cheap/);
    assert.equal(seen.length, 2);
  });

  it("is off by default", async () => {
    await start({ sub: { claude: false } });
    assert.equal((await request({ method: "HEAD", url: "/api/hello" })).status, 404);
    await request({ headers: claudeHeaders(), body: RAW_BODY });
    assert.equal(seen.length, 0);
    assert.equal(DEFAULT_SETTINGS.subscriptionPassthrough.claude, false);
  });

  it("skips PROXY_API_KEY only for subscription endpoints", async () => {
    await start({ runtime: { proxyApiKey: "local-proxy-key" } });
    assert.equal((await request({ headers: claudeHeaders(), body: RAW_BODY })).status, 200);
    assert.equal(seen.length, 1);
    for (const [method, url] of [["POST", "/v1/chat/completions"], ["POST", "/v1/responses"], ["GET", "/api/config"], ["POST", "/p/auto/v1/messages"]]) {
      const res = await request({ method, url, headers: claudeHeaders(), body: method === "POST" ? RAW_BODY : undefined });
      assert.equal(res.status, 401, `${method} ${url}`);
    }
    // The proxy key still selects the routed API path, in either header.
    await request({ headers: claudeHeaders({ authorization: "Bearer local-proxy-key" }), body: RAW_BODY });
    await request({ headers: claudeHeaders({ "x-api-key": "local-proxy-key" }), body: RAW_BODY });
    assert.equal(seen.length, 1);
    assert.equal((await request({ headers: { authorization: `Bearer ${TOKEN}` }, body: RAW_BODY })).status, 401);
  });

  it("answers 403 to forwarded, tunneled and non-loopback requests", async () => {
    await start();
    for (const header of ["x-forwarded-for", "forwarded", "cf-connecting-ip"]) {
      const res = await request({ headers: claudeHeaders({ [header]: "1.2.3.4" }), body: RAW_BODY });
      assert.equal(res.status, 403, header);
    }
    assert.equal((await request({ headers: claudeHeaders({ host: "evil.example" }), body: RAW_BODY })).status, 403);
    await close(proxy);
    await start({ runtime: { tunnel: true, proxyApiKey: "k" } });
    assert.equal((await request({ headers: claudeHeaders(), body: RAW_BODY })).status, 403);
    await close(proxy);
    await start({ runtime: { host: "0.0.0.0", proxyApiKey: "k" } });
    assert.equal((await request({ headers: claudeHeaders(), body: RAW_BODY })).status, 403);
    assert.equal(seen.length, 0);

    const remote = { method: "POST", headers: { ...claudeHeaders(), host: "127.0.0.1" }, socket: { remoteAddress: "192.168.1.20" } };
    assert.equal(claudeSubRoute(remote, "/v1/messages", makeConfig()), "messages");
    assert.equal(isClaudeSubRequest(remote, "/v1/messages", makeConfig()), false);
  });

  it("never writes the token to logs, state or error responses", async () => {
    await start();
    await request({ headers: claudeHeaders(), body: JSON.stringify({ model: `claude Bearer ${TOKEN}`, messages: [] }) });
    await close(proxy);
    await start({ runtime: { anthropicPassthroughUrl: "http://127.0.0.1:1" } });
    const res = await request({ headers: claudeHeaders(), body: RAW_BODY });
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(res.text).error.type, "api_error");
    flushStateSync();
    const everything = [res.text, ...logs, fs.readFileSync(path.join(dir, "state.json"), "utf8")].join("\n");
    assert.doesNotMatch(everything, /SUBSCRIPTION-SECRET/);
    assert.equal(redactLogText("Authorization: Bearer abc.def"), "Authorization: Bearer [REDACTED_SECRET]");
  });

  it("never sends the token anywhere but Anthropic or this machine", () => {
    const origin = (url) => upstreamOrigin({ runtime: { anthropicPassthroughUrl: url } });
    assert.equal(upstreamOrigin({ runtime: {} }), "https://api.anthropic.com");
    assert.equal(origin("https://evil.example"), "https://api.anthropic.com");
    assert.equal(origin("http://127.0.0.1.evil.example"), "https://api.anthropic.com");
    assert.equal(origin("http://127.0.0.1:9"), "http://127.0.0.1:9");
  });

  describe("hint-header offloading", () => {
    const offload = { offloadHints: { enabled: true, classes: ["auxiliary", "compaction"], agentTypes: ["Explore"], targetModel: "auto" } };
    const body = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 64, messages: [{ role: "user", content: "title this" }] });
    const hinted = (requestClass, extra = {}) => claudeHeaders({ "x-claude-code-request-class": requestClass, ...extra });

    it("sends auxiliary turns to the configured provider without the subscription credential", async () => {
      await start({ sub: offload });
      const res = await request({ headers: hinted("auxiliary", { "x-api-key": "client-key" }), body });
      assert.equal(res.status, 200);
      const json = JSON.parse(res.text);
      assert.equal(json.content[0].text, "cheap title");
      assert.equal(json.model, "claude-haiku-5-5");
      assert.equal(seen.length, 0);
      assert.equal(offloaded.length, 1);
      assert.equal(offloaded[0].headers.authorization, "Bearer provider-own-key");
      assert.equal(offloaded[0].headers["anthropic-beta"], undefined);
      assert.equal(offloaded[0].headers["x-api-key"], undefined);
      assert.doesNotMatch(JSON.stringify(offloaded), /SUBSCRIPTION-SECRET|client-key/);
      assert.equal(loadState().totals.subOffloadedCount, 1);
      assert.ok(loadState().totals.subOffloadedTokens > 0);
    });

    it("streams an offloaded turn and offloads listed subagent types", async () => {
      await start({ sub: offload });
      reply = (req, res) => send(res, 200, {});
      const res = await request({ headers: hinted("subagent", { "x-claude-code-agent-type": "Explore" }), body });
      assert.match(res.text, /cheap title/);
      assert.equal(seen.length, 0);
      await request({ headers: hinted("subagent", { "x-claude-code-agent-type": "Plan" }), body });
      assert.equal(seen.length, 1);
    });

    it("keeps main turns and unhinted turns on the subscription", async () => {
      await start({ sub: offload });
      await request({ headers: hinted("main"), body });
      await request({ headers: claudeHeaders(), body });
      assert.equal(seen.length, 2);
      assert.equal(offloaded.length, 0);
      const req = { headers: { "x-claude-code-request-class": "main" } };
      const config = makeConfig({ sub: { offloadHints: { enabled: true, classes: ["main"], targetModel: "auto" } } });
      assert.equal(offloadTarget(req, config), "");
    });

    it("falls back to the subscription when the provider fails or has no key", async () => {
      await start({ sub: offload });
      providerStatus = 500;
      const failed = await request({ headers: hinted("compaction"), body });
      assert.equal(failed.status, 200);
      assert.equal(JSON.parse(failed.text).id, "msg_1");
      assert.equal(seen[0].headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(seen[0].body, body);

      const key = process.env.SUB_MOCK_KEY;
      delete process.env.SUB_MOCK_KEY;
      try {
        const res = await request({ headers: hinted("auxiliary"), body });
        assert.equal(JSON.parse(res.text).id, "msg_1");
      } finally {
        process.env.SUB_MOCK_KEY = key;
      }
      assert.equal(seen.length, 2);
      assert.equal(loadState().totals.subOffloadedCount || 0, 0);
    });

    it("falls back when the request cannot be translated", async () => {
      await start({ sub: offload });
      const pdf = JSON.stringify({ model: "claude-haiku-5-5", messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", data: "AAAA" } }] }] });
      await request({ headers: hinted("auxiliary"), body: pdf });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].body, pdf);
    });
  });

  describe("loop guard", () => {
    const turn = (id, output) => [
      { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "make" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }, { type: "text", text: "<system-reminder>r</system-reminder>" }] },
    ];
    const history = (outputs) => [{ role: "user", content: "go" }, ...outputs.flatMap((output, i) => turn(`t${i}`, output))];

    it("blocks identical calls with identical results", async () => {
      await start();
      const res = await request({ headers: claudeHeaders(), body: JSON.stringify({ model: "claude-sonnet-5-6", stream: true, messages: history(["err", "err", "err"]) }) });
      assert.equal(res.status, 200);
      assert.match(res.text, /Loop detected/);
      assert.equal(seen.length, 0);
    });

    it("lets a repeated command with changing output through", () => {
      assert.equal(confirmedLoop(history(["1/3", "2/3", "3/3"]), { loopThreshold: 3 }).blocked, false);
      assert.equal(confirmedLoop(history(["err", "err"]), { loopThreshold: 3 }).blocked, false);
    });
  });

  describe("compaction livelock guard", () => {
    const history = (n) => [
      { role: "user", content: `This session is being continued from a previous conversation that ran out of context. Summary ${n}.` },
      { role: "assistant", content: [{ type: "tool_use", id: `r${n}`, name: "Read", input: { file_path: "a.js" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `r${n}`, content: "const a = 1;" }] },
    ];

    it("answers a re-read loop without calling Anthropic", async () => {
      resetCompactionGuard();
      await start({ settings: { compactionGuard: "hint" } });
      let res;
      for (let n = 1; n <= 3; n += 1) {
        for (const messages of [[{ role: "user", content: "x".repeat(60000) }], history(n)]) {
          res = await request({ headers: claudeHeaders(), body: JSON.stringify({ model: "claude-sonnet-5-6", messages }) });
        }
      }
      assert.match(res.text, /Compaction loop detected/);
      assert.equal(seen.length, 5);
    });
  });

  describe("settings", () => {
    const raw = (subscriptionPassthrough) => ({
      settings: { subscriptionPassthrough },
      profiles: { auto: { waterfall: ["p"], dailyBudgetUsd: 1 } },
      providers: [{ id: "p", dialect: "openai", baseUrl: "http://x", model: "m", isFree: true }],
    });

    it("fills defaults and forces cacheSafeOnly", () => {
      const sub = validateConfig(raw({ claude: true, cacheSafeOnly: false })).settings.subscriptionPassthrough;
      assert.equal(sub.claude, true);
      assert.equal(sub.codex, false);
      assert.equal(sub.cacheSafeOnly, true);
      assert.deepEqual(sub.offloadHints.classes, ["auxiliary"]);
      assert.deepEqual(sub.offloadHints.agentTypes, ["Explore"]);
    });

    it("rejects wrong types and offloading main turns", () => {
      assert.throws(() => validateConfig(raw({ claude: "yes" })), /claude must be a boolean/);
      assert.throws(() => validateConfig(raw({ offloadHints: { classes: ["main"] } })), /classes may only list/);
    });

    it("keeps other switches when the config editor sends a partial object", () => {
      const live = validateConfig(raw({ claude: true, offloadHints: { enabled: true } }));
      const next = mergeEditableConfig({ ...live, runtime: {} }, { settings: { subscriptionPassthrough: { offloadHints: { targetModel: "free" } } } });
      assert.equal(next.settings.subscriptionPassthrough.claude, true);
      assert.equal(next.settings.subscriptionPassthrough.offloadHints.enabled, true);
      assert.equal(next.settings.subscriptionPassthrough.offloadHints.targetModel, "free");
    });
  });
});
