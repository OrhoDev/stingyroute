import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createProxyServer } from "../src/server.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { codexSubRoute, isCodexSubRequest, codexUpstreamBase, confirmedCodexLoop } from "../src/passthrough-codex.js";

const jwt = (payload, signature = "sig") => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;
const TOKEN = jwt({ iss: "https://auth.openai.com" }, "CHATGPT-SECRET-SIGNATURE");

let dir;
let upstream;
let provider;
let proxy;
let port;
let logs;
let reply;
const originalLog = console.log;
const seen = [];
const routed = [];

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
      const bytes = Buffer.concat(chunks);
      store.push({ method: req.method, url: req.url, headers: req.headers, bytes, body: bytes.toString("utf8") });
      respond(req, res);
    });
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function completed(usage) {
  return `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", usage } })}\n\n`;
}

function request({ method = "POST", url = "/v1/responses", headers = {}, body } = {}) {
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

function codexHeaders(extra = {}) {
  return {
    authorization: `Bearer ${TOKEN}`,
    "chatgpt-account-id": "acct_1",
    "openai-beta": "responses=experimental",
    "content-type": "application/json",
    accept: "text/event-stream",
    ...extra,
  };
}

// Deliberately odd spacing: an untrimmed request must arrive byte for byte.
const RAW_BODY = `{ "model": "gpt-6.3-astra",  "stream": true, "store": false, "instructions": "You are Codex.",
  "previous_response_id": "resp_0", "prompt_cache_key": "s1", "prompt_cache_options": {"mode":"explicit","ttl":"30m"},
  "input": [{"type":"item_reference","id":"msg_0"},{"role":"user","content":"hello"}] }`;

function makeConfig({ sub = {}, settings = {}, runtime = {} } = {}) {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      loopThreshold: 3,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, codex: true, ...sub },
      ...settings,
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cheap"] } },
    providers: [{
      id: "cheap",
      dialect: "openai",
      baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      apiKeyEnv: "CODEX_MOCK_KEY",
      model: "mock-cheap",
      isFree: true,
      supportsTools: true,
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
      codexPassthroughUrl: `http://127.0.0.1:${upstream.port}`,
      ...runtime,
    },
  };
}

async function start(options) {
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

describe("Codex CLI subscription passthrough", () => {
  before(async () => {
    process.env.CODEX_MOCK_KEY = "provider-own-key";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-codex-"));
    setStatePath(path.join(dir, "state.json"));
    const a = mock(seen, (req, res) => reply(req, res));
    const b = mock(routed, (req, res) => send(res, 200, {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "mock-cheap",
      choices: [{ index: 0, message: { role: "assistant", content: "routed reply" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
    upstream = { server: a, port: await listen(a) };
    provider = { server: b, port: await listen(b) };
  });

  after(async () => {
    delete process.env.CODEX_MOCK_KEY;
    await close(upstream.server);
    await close(provider.server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    seen.length = 0;
    routed.length = 0;
    logs = [];
    console.log = (...args) => logs.push(args.join(" "));
    reply = (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(completed({ input_tokens: 100, input_tokens_details: { cached_tokens: 90 }, output_tokens: 4 }));
    };
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
  });

  it("forwards to /backend-api/codex with the token, client headers and an untouched body", async () => {
    await start();
    const res = await request({ url: "/v1/responses?x=1", headers: codexHeaders({ originator: "codex_cli_rs", "x-stingy-agent": "me", cookie: "a=b" }), body: RAW_BODY });
    assert.equal(res.status, 200);
    const [call] = seen;
    assert.equal(call.url, "/backend-api/codex/responses?x=1");
    assert.equal(call.body, RAW_BODY);
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers["chatgpt-account-id"], "acct_1");
    assert.equal(call.headers["openai-beta"], "responses=experimental");
    assert.equal(call.headers.originator, "codex_cli_rs");
    assert.equal(call.headers["x-stingy-agent"], undefined);
    assert.equal(call.headers.cookie, undefined);
    assert.equal(routed.length, 0);
  });

  it("forwards model discovery", async () => {
    await start();
    reply = (req, res) => send(res, 200, { models: [] }, { etag: "v1" });
    const res = await request({ method: "GET", url: "/v1/models?client_version=1.0", headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.text, '{"models":[]}');
    assert.equal(res.headers.etag, "v1");
    assert.equal(seen[0].url, "/backend-api/codex/models?client_version=1.0");

    // Claude Code asks for the same path; Codex passthrough must not take it.
    const local = await request({ method: "GET", url: "/v1/models", headers: { authorization: `Bearer ${TOKEN}`, "anthropic-version": "2023-06-01" } });
    assert.match(local.text, /mock-cheap/);
    assert.equal(seen.length, 1);
  });

  it("uses X-Inference-Authorization in dual-header mode and never sends the gateway key", async () => {
    await start({ runtime: { proxyApiKey: "local-proxy-key" } });
    const res = await request({ headers: codexHeaders({ authorization: "Bearer local-proxy-key", "x-inference-authorization": `Bearer ${TOKEN}` }), body: RAW_BODY });
    assert.equal(res.status, 200);
    assert.equal(seen[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(seen[0].headers["x-inference-authorization"], undefined);
    assert.doesNotMatch(JSON.stringify(seen[0].headers), /local-proxy-key/);
  });

  it("keeps sk- API keys and the proxy key on the routed API path", async () => {
    await start();
    const body = JSON.stringify({ model: "auto", input: "hi" });
    for (const key of ["sk-proj-abcdefghij", "sk-abcdefghij"]) {
      const res = await request({ headers: codexHeaders({ authorization: `Bearer ${key}` }), body });
      assert.match(res.text, /routed reply/);
    }
    assert.equal(seen.length, 0);
    assert.equal(routed.length, 2);
    await close(proxy);
    await start({ runtime: { proxyApiKey: "local-proxy-key" } });
    assert.match((await request({ headers: codexHeaders({ authorization: "Bearer local-proxy-key" }), body })).text, /routed reply/);
    assert.equal(seen.length, 0);
  });

  it("takes a bearer token only with a ChatGPT marker or a JWT shape", () => {
    const route = (headers) => codexSubRoute({ method: "POST", headers }, "/v1/responses", makeConfig());
    for (const token of ["opaque-token", "ollama", "eyJonly", "eyJa.b", "eyJa.b.c.d", "eyJa.b+/.c", "abc.def.ghi"]) {
      assert.equal(route({ authorization: `Bearer ${token}` }), "", token);
    }
    assert.equal(route({ authorization: `Bearer ${TOKEN}` }), "responses");
    assert.equal(route({ authorization: "Bearer opaque-token", "chatgpt-account-id": "acct_1" }), "responses");
    assert.equal(route({ "x-inference-authorization": "Bearer opaque-token" }), "responses");
    assert.equal(route({ authorization: "Bearer sk-abc", "chatgpt-account-id": "acct_1" }), "");
  });

  it("is off by default", async () => {
    await start({ sub: { codex: false } });
    const res = await request({ headers: codexHeaders(), body: JSON.stringify({ model: "auto", input: "hi" }) });
    assert.match(res.text, /routed reply/);
    assert.equal(seen.length, 0);
    assert.equal(DEFAULT_SETTINGS.subscriptionPassthrough.codex, false);
  });

  it("skips PROXY_API_KEY only for subscription endpoints", async () => {
    await start({ runtime: { proxyApiKey: "local-proxy-key" } });
    assert.equal((await request({ headers: codexHeaders(), body: RAW_BODY })).status, 200);
    for (const [method, url] of [["POST", "/v1/chat/completions"], ["POST", "/v1/messages"], ["GET", "/api/config"], ["POST", "/p/auto/v1/responses"]]) {
      const res = await request({ method, url, headers: codexHeaders(), body: method === "POST" ? RAW_BODY : undefined });
      assert.equal(res.status, 401, `${method} ${url}`);
    }
    assert.equal(seen.length, 1);
  });

  it("answers 403 to forwarded, tunneled and non-loopback requests", async () => {
    await start();
    for (const header of ["x-forwarded-for", "forwarded", "cf-connecting-ip"]) {
      assert.equal((await request({ headers: codexHeaders({ [header]: "1.2.3.4" }), body: RAW_BODY })).status, 403, header);
    }
    assert.equal((await request({ headers: codexHeaders({ host: "evil.example" }), body: RAW_BODY })).status, 403);
    await close(proxy);
    await start({ runtime: { tunnel: true, proxyApiKey: "k" } });
    assert.equal((await request({ headers: codexHeaders(), body: RAW_BODY })).status, 403);
    await close(proxy);
    await start({ runtime: { host: "0.0.0.0", proxyApiKey: "k" } });
    assert.equal((await request({ headers: codexHeaders(), body: RAW_BODY })).status, 403);
    assert.equal(seen.length, 0);

    const remote = { method: "POST", headers: { ...codexHeaders(), host: "127.0.0.1" }, socket: { remoteAddress: "192.168.1.20" } };
    assert.equal(codexSubRoute(remote, "/v1/responses", makeConfig()), "responses");
    assert.equal(isCodexSubRequest(remote, "/v1/responses", makeConfig()), false);
  });

  it("streams SSE as it arrives, keeps error events and records cached tokens", async () => {
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    reply = async (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "12", "set-cookie": "no=1" });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"usage":null}}\n\n');
      await gate;
      res.write('event: error\ndata: {"type":"error","message":"soft"}\n\n');
      res.end(completed({ input_tokens: 1000, input_tokens_details: { cached_tokens: 900, cache_write_tokens: 40 }, output_tokens: 25 }));
    };
    await start();
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", headers: codexHeaders(), body: RAW_BODY });
    const reader = response.body.getReader();
    const first = Buffer.from((await reader.read()).value).toString("utf8");
    assert.match(first, /response\.created/);
    assert.doesNotMatch(first, /response\.completed/);
    finish();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += Buffer.from(value).toString("utf8");
    }
    assert.match(rest, /event: error/);
    assert.match(rest, /response\.completed/);
    assert.equal(response.headers.get("x-codex-primary-used-percent"), "12");
    assert.equal(response.headers.get("set-cookie"), null);

    const state = loadState();
    assert.equal(state.totals.codexSubRequests, 1);
    assert.equal(state.totals.codexSubInputTokens, 60);
    assert.equal(state.totals.codexSubCacheReadTokens, 900);
    assert.equal(state.totals.codexSubCacheWriteTokens, 40);
    assert.equal(state.totals.codexSubOutputTokens, 25);
    assert.equal(state.totals.claudeSubRequests, 0);
    assert.equal(state.totals.requests, 0);
    assert.equal(state.totals.paidSpendUsd, 0);
    assert.equal(state.recent[0].mode, "codex-sub");
    assert.equal(state.recent[0].prompt, 1000);
    assert.equal(state.recent[0].cacheHitRate, 0.9);
  });

  it("trims only tool output, identically on every turn", async () => {
    await start();
    const noisy = `\u001b[31m${"2026-12-25T10:00:00Z INFO same line\n".repeat(50)}\u001b[0m`;
    const body = {
      model: "gpt-6.3-astra",
      instructions: "be brief",
      tools: [{ type: "function", name: "shell" }],
      reasoning: { effort: "high" },
      input: [
        { role: "user", content: "go", prompt_cache_breakpoint: { mode: "explicit" } },
        { type: "reasoning", encrypted_content: "opaque" },
        { type: "function_call", call_id: "call_1", name: "shell", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: noisy },
      ],
    };
    await request({ headers: codexHeaders(), body: JSON.stringify(body) });
    await request({ headers: codexHeaders(), body: JSON.stringify({ ...body, input: [...body.input, { role: "user", content: "next" }] }) });
    const [one, two] = seen.map((call) => JSON.parse(call.body));
    assert.deepEqual(two.input.slice(0, 4), one.input);
    assert.deepEqual(one.input.slice(0, 3), body.input.slice(0, 3));
    assert.deepEqual(one.tools, body.tools);
    assert.equal(one.instructions, "be brief");
    assert.equal(one.input[3].call_id, "call_1");
    assert.ok(one.input[3].output.length < noisy.length / 5);
    assert.ok(loadState().totals.codexSubTokensStripped > 0);
  });

  it("keeps a 40k file read whole when the client has no read_blob tool", async () => {
    await start();
    const body = {
      model: "gpt-6.3-astra",
      tools: [{ type: "function", name: "read_file" }],
      input: [
        { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "const x = 1;\n".repeat(3200) },
      ],
    };
    const raw = JSON.stringify(body);
    await request({ headers: codexHeaders(), body: raw });
    assert.equal(seen[0].body, raw);
    const tools = [...body.tools, { type: "namespace", name: "mcp__stingyroute", tools: [{ type: "function", name: "read_blob" }] }];
    await request({ headers: codexHeaders(), body: JSON.stringify({ ...body, tools }) });
    assert.match(seen[1].body, /full raw output saved: blob:/);
  });

  it("forwards a compressed body as raw bytes", async () => {
    await start();
    const packed = zlib.gzipSync(RAW_BODY);
    await request({ headers: codexHeaders({ "content-encoding": "gzip" }), body: packed });
    assert.equal(seen[0].headers["content-encoding"], "gzip");
    assert.deepEqual(seen[0].bytes, packed);
  });

  it("returns upstream errors unmodified", async () => {
    await start();
    for (const status of [400, 401, 429, 500]) {
      const errorBody = `{"error":{"type":"usage_limit_reached","message":"limit ${status}"}}`;
      reply = (req, res) => send(res, status, errorBody, { "retry-after": "17" });
      const res = await request({ headers: codexHeaders(), body: RAW_BODY });
      assert.equal(res.status, status);
      assert.equal(res.text, errorBody);
      assert.equal(res.headers["retry-after"], "17");
    }
    assert.equal(loadState().totals.codexSubRequests || 0, 0);
  });

  it("counts a visual-loop stop in loopsBlocked", async () => {
    await start({ settings: { computerUse: { frameLoopThreshold: 3 } } });
    const input = [{ role: "user", content: "go" }, ...[0, 1, 2].flatMap((i) => [
      { type: "computer_call", call_id: `c${i}`, actions: [{ type: "screenshot" }] },
      { type: "computer_call_output", call_id: `c${i}`, output: { type: "computer_screenshot", image_url: "data:image/png;base64,AAAA" } },
    ])];
    const res = await request({ headers: codexHeaders(), body: JSON.stringify({ model: "gpt-6.3-astra", input }) });
    assert.equal(res.status, 429);
    assert.equal(seen.length, 0);
    assert.equal(loadState().totals.loopsBlocked, 1);
  });

  it("never writes the token to logs, state or error responses", async () => {
    await start();
    await request({ headers: codexHeaders(), body: JSON.stringify({ model: `gpt Bearer ${TOKEN}`, stream: true, input: [] }) });
    await close(proxy);
    await start({ runtime: { codexPassthroughUrl: "http://127.0.0.1:1" } });
    const res = await request({ headers: codexHeaders(), body: RAW_BODY });
    assert.equal(res.status, 502);
    flushStateSync();
    const everything = [res.text, ...logs, fs.readFileSync(path.join(dir, "state.json"), "utf8")].join("\n");
    assert.doesNotMatch(everything, /CHATGPT-SECRET/);
  });

  it("never sends the token anywhere but ChatGPT or this machine", () => {
    const base = (url) => codexUpstreamBase({ runtime: { codexPassthroughUrl: url } });
    assert.equal(codexUpstreamBase({ runtime: {} }), "https://chatgpt.com/backend-api/codex");
    assert.equal(base("https://evil.example"), "https://chatgpt.com/backend-api/codex");
    assert.equal(base("http://127.0.0.1.evil.example"), "https://chatgpt.com/backend-api/codex");
    assert.equal(base("http://127.0.0.1:9"), "http://127.0.0.1:9/backend-api/codex");
  });

  it("blocks identical calls with identical results, but not changing output", async () => {
    const history = (outputs) => [
      { role: "user", content: "go" },
      ...outputs.flatMap((output, i) => [
        { type: "function_call", call_id: `c${i}`, name: "shell", arguments: '{"command":"make"}' },
        { type: "function_call_output", call_id: `c${i}`, output },
      ]),
    ];
    assert.equal(confirmedCodexLoop(history(["1/3", "2/3", "3/3"]), { loopThreshold: 3 }).blocked, false);
    await start();
    const res = await request({ headers: codexHeaders(), body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: history(["err", "err", "err"]) }) });
    assert.match(res.text, /Loop detected/);
    assert.match(res.text, /response\.completed/);
    assert.equal(seen.length, 0);
  });

  // Codex stamps every result with a new id and run time. The shapes below come from Codex 0.180.
  const stamped = (results, input = 'text(await tools.exec_command({cmd:"npm test"}));') => [
    { role: "user", content: "go" },
    ...results.flatMap((output, i) => [
      { type: "custom_tool_call", call_id: `c${i}`, name: "exec", input },
      { type: "custom_tool_call_output", call_id: `c${i}`, output },
    ]),
  ];
  const script = (i, output, state = "completed") => [
    { type: "input_text", text: `Script ${state}\nWall time 0.${i} seconds\nOutput:\n` },
    { type: "input_text", text: JSON.stringify({ chunk_id: `ab12f${i}`, wall_time_seconds: i / 7, exit_code: 1, original_token_count: 2, output }) },
  ];
  const looped = (input) => confirmedCodexLoop(input, { loopThreshold: 3 }).blocked;

  it("sees a loop although Codex gives each result a new id and run time", () => {
    assert.equal(looped(stamped([1, 2, 3].map((i) => script(i, "1 failed")))), true);
    assert.equal(looped(stamped([1, 2, 3].map((i) => script(i, `${i} failed`)))), false);
    const plain = (text) => [1, 2, 3].map((i) => `Chunk ID: ab12f${i}\nWall time: 0.${i} seconds\nProcess exited with code 1\nOutput:\n${text(i)}`);
    assert.equal(looped(stamped(plain(() => "1 failed"))), true);
    assert.equal(looped(stamped(plain((i) => `${i} failed`))), false);
    const wrapped = [1, 2, 3].map((i) => JSON.stringify({ output: "1 failed", metadata: { exit_code: 1, duration_seconds: i / 10 } }));
    assert.equal(looped(stamped(wrapped)), true);
  });

  it("never counts waiting as a loop, even when every answer is the same", () => {
    const same = (text) => [1, 2, 3].map(() => text);
    assert.equal(looped(stamped(same("Script running with cell ID 4\nWall time 10.0 seconds\nOutput:\n"))), false);
    assert.equal(looped(stamped(same("Wall time: 10.0 seconds\nProcess running with session ID 7\nOutput:\n"))), false);
    assert.equal(looped(stamped(same(JSON.stringify({ wall_time_seconds: 10, session_id: 7, output: "" })))), false);
    for (const input of ['text(await tools.write_stdin({session_id:7,chars:""}));', 'text(await tools.exec_command({cmd:"sleep 30; gh pr checks 5"}));', 'text(await tools.wait_agent({ids:["a"]}));']) {
      assert.equal(looped(stamped(same("pending"), input)), false, input);
    }
  });
});

describe("Codex CLI passthrough compaction livelock guard", () => {
  const history = (n) => [
    { type: "compaction", encrypted_content: `summary-${n}` },
    { type: "function_call", call_id: `r${n}`, name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "cat a.js"] }) },
    { type: "function_call_output", call_id: `r${n}`, output: `Wall time: 0.${n} seconds\nOutput:\nconst a = 1;` },
  ];
  let server;
  const originalLog = console.log;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-codex-guard-"));
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    resetCompactionGuard();
    server = mock(seen, (req, res) => send(res, 200, { id: "resp_1", output: [], usage: {} }));
    upstream = { server, port: await listen(server) };
    provider = { port: upstream.port };
  });

  after(async () => {
    console.log = originalLog;
    await close(proxy);
    proxy = null;
    await close(server);
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("answers a re-read loop without calling ChatGPT", async () => {
    console.log = () => {};
    seen.length = 0;
    await start({ settings: { compactionGuard: "hint" } });
    let res;
    for (let n = 1; n <= 3; n += 1) {
      for (const input of [[{ role: "user", content: "x".repeat(60000) }], history(n)]) {
        res = await request({ headers: codexHeaders(), body: JSON.stringify({ model: "gpt-6.3-astra", input }) });
      }
    }
    assert.match(res.text, /Compaction loop detected/);
    assert.equal(seen.length, 5);
  });
});
