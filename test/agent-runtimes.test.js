// Agent runtime detection, per-client stops, the native Gemini routes, setup checks and scheduled wakes.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, validateConfig } from "../src/config.js";
import { laneFor, resetAgentGuard } from "../src/agent-guard.js";
import { fleetIdentity } from "../src/fleet.js";
import { boostForProvider, sessionPinFor } from "../src/cache-boosters.js";
import { ROOT_MAX, resetRuntimes, runtimeIdentity, runtimeLane, runtimeSessionId } from "../src/runtimes.js";
import { shapeStop } from "../src/stop-shape.js";
import { noteWake, normalizeRuntimes, resetWakes, wakeSnapshot, WAKE_KEY_MAX } from "../src/wake.js";
import { checkRuntimeConfigs, parseJson5, runtimeSnippets } from "../src/runtime-setup.js";
import { geminiRoute, nativeBase } from "../src/gemini-native.js";

const originalLog = console.log;
beforeEach(() => {
  resetRuntimes();
  resetWakes();
  resetAgentGuard();
});

describe("runtime detection", () => {
  const openCode = { "x-opencode-session-id": "ses_child", "x-opencode-parent-session-id": "ses_root", "x-opencode-session": "affinity", "x-session-id": "affinity" };

  it("reads each runtime's session headers", () => {
    assert.deepEqual(runtimeIdentity(openCode), { client: "opencode", session: "ses_child", parent: "ses_root", affinity: "affinity" });
    assert.equal(runtimeIdentity({ "agent-session-id": "g1" }).client, "goose");
    assert.equal(runtimeIdentity({ "session-id": "p1", "x-client-request-id": "p1" }).client, "pi");
    assert.equal(runtimeIdentity({ "x-session-id": "p2" }).session, "p2");
    assert.equal(runtimeIdentity({ "user-agent": "Cline/3.1", "x-opencode-session": "c1" }).client, "cline");
    assert.equal(runtimeIdentity({ "user-agent": "GeminiCLI/0.9 (win32)" }).client, "gemini-cli");
    assert.equal(runtimeIdentity({ "x-opencode-session": "o1", "x-stingyroute-client": "openclaw" }).client, "openclaw");
  });

  it("leaves Claude Code and Codex to their own signals", () => {
    const claude = { "user-agent": "claude-cli/2.1", "x-claude-code-session-id": "c1", "x-opencode-session-id": "no" };
    const codex = { originator: "codex_cli_rs", "session-id": "x1", "x-client-request-id": "x1" };
    assert.equal(runtimeIdentity(claude), null);
    assert.equal(runtimeIdentity(codex), null);
    assert.equal(laneFor(claude, {}).client, "claude");
    assert.equal(laneFor(codex, {}).client, "codex");
    assert.equal(laneFor({ "x-stingyroute-session": "s", "x-stingyroute-agent": "a" }, {}).agent, "a");
  });

  it("rolls child lanes up to the root session, within a bound", () => {
    assert.deepEqual(runtimeLane(openCode), { client: "opencode", session: "ses_root", agent: "ses_child", parent: "ses_root" });
    assert.equal(runtimeLane({ "x-opencode-session-id": "deep", "x-opencode-parent-session-id": "ses_child" }).session, "ses_root");
    assert.equal(fleetIdentity(openCode, {}).agentId, "ses_child");
    assert.equal(laneFor(openCode, {}).session, "ses_root");
    for (let i = 0; i <= ROOT_MAX; i += 1) runtimeLane({ "x-opencode-session-id": `n${i}`, "x-opencode-parent-session-id": "p" });
    assert.equal(runtimeLane({ "x-opencode-session-id": "late", "x-opencode-parent-session-id": "ses_child" }).session, "ses_child");
  });

  it("maps a session to OpenRouter session_id from the first turn only, never over the client's", () => {
    const first = { messages: [{ role: "user", content: "hi" }] };
    const later = { messages: [...first.messages, { role: "assistant", content: "yo" }, { role: "user", content: "more" }] };
    assert.equal(runtimeSessionId({ "agent-session-id": "g1" }, first), "g1");
    assert.equal(runtimeSessionId({ "agent-session-id": "g1" }, later), "g1");
    assert.equal(runtimeSessionId({ "agent-session-id": "g2" }, later), "");

    const provider = { id: "or", dialect: "openai", baseUrl: "https://openrouter.ai/api/v1" };
    const headers = { "agent-session-id": "g1" };
    const boost = { key: "k", settings: DEFAULT_SETTINGS, session: sessionPinFor(first, headers) };
    assert.equal(boostForProvider(first, provider, boost).body.session_id, "g1");
    const own = { ...first, session_id: "mine", prompt_cache_key: "key" };
    const sent = boostForProvider(own, provider, { ...boost, session: sessionPinFor(own, headers) }).body;
    assert.equal(sent.session_id, "mine");
    assert.equal(sent.prompt_cache_key, "key");
  });
});

describe("stop shaping", () => {
  const stop = { kind: "session_budget", message: "cap spent" };

  it("keeps the default for Claude Code, Codex, OpenCode and unknown clients", () => {
    for (const headers of [{}, { "user-agent": "claude-cli/2" }, { "x-opencode-session-id": "s" }]) {
      assert.equal(shapeStop(headers, stop, "openai"), null);
    }
  });

  it("uses a non-retryable 402 for Cline, OpenClaw and OpenHands", () => {
    for (const client of ["cline", "openclaw", "openhands"]) {
      assert.equal(shapeStop({ "x-stingyroute-client": client }, stop, "openai").status, 402);
    }
    assert.equal(shapeStop({ "user-agent": "Cline/3" }, stop, "anthropic").payload.error.type, "billing_error");
  });

  it("words Gemini stops in Google's shape with limit: 0", () => {
    const shaped = shapeStop({ "user-agent": "GeminiCLI/1" }, stop, "gemini");
    assert.equal(shaped.status, 429);
    assert.equal(shaped.payload.error.status, "RESOURCE_EXHAUSTED");
    assert.match(shaped.payload.error.message, /limit: 0/);
  });
});

describe("scheduled wakes", () => {
  const headers = { "x-stingyroute-client": "openclaw", authorization: "Bearer k" };
  const body = { model: "auto", messages: [{ role: "user", content: "heartbeat" }] };
  const minute = 60_000;

  it("labels a new prompt after an idle gap, per client, model and credential", () => {
    assert.equal(noteWake(headers, body, {}, { now: 0 }), false);
    assert.equal(noteWake(headers, body, {}, { now: 5 * minute }), false);
    assert.equal(noteWake({ ...headers, authorization: "Bearer other" }, body, {}, { now: 40 * minute }), false);
    assert.equal(noteWake(headers, body, {}, { now: 40 * minute }), true);
    assert.equal(wakeSnapshot().recent[0].idleMinutes, 35);
    assert.ok(!JSON.stringify(wakeSnapshot()).includes("Bearer"));
  });

  it("ignores tool results, sessions, other clients and a zero setting", () => {
    const tool = { model: "auto", messages: [{ role: "tool", content: "done" }] };
    noteWake(headers, body, {}, { now: 0 });
    assert.equal(noteWake(headers, tool, {}, { now: 90 * minute }), false);
    noteWake({ "agent-session-id": "g" }, body, {}, { now: 0 });
    assert.equal(noteWake({ "agent-session-id": "g" }, body, {}, { now: 90 * minute }), false);
    assert.equal(noteWake(headers, body, { runtimes: { wakeIdleMinutes: 0 } }, { now: 500 * minute }), false);
    for (let i = 0; i <= WAKE_KEY_MAX; i += 1) noteWake(headers, body, {}, { model: `m${i}`, now: 600 * minute });
    assert.equal(noteWake(headers, body, {}, { model: "m0", now: 900 * minute }), false);
  });

  it("validates settings.runtimes, also through a dashboard edit", () => {
    assert.deepEqual(normalizeRuntimes(undefined), { wakeIdleMinutes: 20 });
    assert.throws(() => normalizeRuntimes({ wakeIdleMinutes: -1 }), /wakeIdleMinutes/);
    const live = validateConfig({ settings: { runtimes: { wakeIdleMinutes: 45 } }, profiles: { auto: { waterfall: ["a"] } }, providers: [{ id: "a", dialect: "openai", model: "m", baseUrl: "http://127.0.0.1/v1", isFree: true }] });
    live.runtime = { dailyBudgetDefault: 1 };
    assert.equal(mergeEditableConfig(live, { settings: {} }).settings.runtimes.wakeIdleMinutes, 45);
    assert.equal(mergeEditableConfig(live, { settings: { runtimes: { wakeIdleMinutes: 0 } } }).settings.runtimes.wakeIdleMinutes, 0);
  });
});

describe("setup snippets and doctor checks", () => {
  let home;
  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-runtimes-"));
  });
  after(() => fs.rmSync(home, { recursive: true, force: true }));

  const put = (parts, text) => {
    const file = path.join(home, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  it("has a snippet per runtime with the right suffixes", () => {
    const snippets = runtimeSnippets("http://127.0.0.1:8787");
    for (const name of ["opencode", "opencode-v1", "gemini-cli", "cline", "openclaw", "openhands", "goose", "pi", "aider"]) assert.ok(snippets[name].length, name);
    assert.ok(snippets["gemini-cli"].includes("GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8787"));
    assert.ok(!JSON.stringify(snippets).includes("\u2014"));
  });

  it("reads JSON5 without touching strings", () => {
    assert.deepEqual(parseJson5("// c\n{a: 'x', \"u\": \"http://h/v1\", /* b */ list: [1,],}"), { a: "x", u: "http://h/v1", list: [1] });
  });

  it("warns about suffixes, the WebSocket transport and a missing prompt cache key flag", () => {
    put([".config", "opencode", "opencode.json"], JSON.stringify({ providers: { openai: { settings: { baseURL: "http://127.0.0.1:8787", transport: "websocket" } } } }));
    put([".openclaw", "openclaw.json"], "{ models: { providers: { sr: { baseUrl: 'http://localhost:8787/v1', api: 'openai-responses', models: [{ id: 'auto' }] } } } }");
    const found = checkRuntimeConfigs({ port: 8787, home, cwd: home, env: { GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:8787/v1beta", OPENAI_API_BASE: "http://127.0.0.1:8787/v1" } });
    const warnings = found.filter((item) => item.level === "warn").map((item) => item.message).join("\n");
    assert.match(warnings, /should end in \/v1/);
    assert.match(warnings, /WebSocket/);
    assert.match(warnings, /supportsPromptCacheKey/);
    assert.match(warnings, /GOOGLE_GEMINI_BASE_URL.*should not end/);
    assert.ok(found.some((item) => item.level === "ok" && /OPENAI_API_BASE/.test(item.message)));
  });
});

describe("other runtime settings files", () => {
  it("checks Cline, OpenHands, Goose and Aider", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-files-"));
    const put = (parts, text) => {
      fs.mkdirSync(path.dirname(path.join(home, ...parts)), { recursive: true });
      fs.writeFileSync(path.join(home, ...parts), text);
    };
    put([".cline", "data", "settings", "providers.json"], JSON.stringify({ providers: { anthropic: { settings: { baseUrl: "http://127.0.0.1:8787" } } } }));
    put([".openhands", "agent_settings.json"], JSON.stringify({ llm: { model: "openai/auto", base_url: "http://127.0.0.1:8787" } }));
    put([".config", "goose", "config.yaml"], "OPENAI_HOST: http://127.0.0.1:8787/v1\n");
    put([".aider.conf.yml"], "openai-api-base: 'http://127.0.0.1:8787'\n");
    const warnings = checkRuntimeConfigs({ port: 8787, home, cwd: home, env: {} }).filter((item) => item.level === "warn").map((item) => item.message.split(" (")[0]);
    assert.deepEqual(warnings.sort(), ["Aider", "Cline", "Goose", "OpenHands"]);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("native Gemini routes", () => {
  let dir;
  let upstream;
  let proxy;
  let port;
  let respond;
  const seen = [];

  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => {
    if (!server) return Promise.resolve();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  };

  function request(url, { headers = {}, body, onData } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", "x-goog-api-key": "gateway-key", ...headers }, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          chunks.push(chunk);
          onData?.(String(chunk));
        });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  const turn = { contents: [{ role: "user", parts: [{ text: "hi" }] }, { role: "model", parts: [{ functionCall: { name: "f", args: {} }, thoughtSignature: "SIG-IN" }] }, { role: "user", parts: [{ functionResponse: { name: "f", response: {} } }] }] };
  const reply = { candidates: [{ content: { role: "model", parts: [{ text: "ok", thoughtSignature: "SIG-OUT" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } };

  async function start(extra = {}) {
    process.env.RT_GEMINI_KEY = "UPSTREAM-KEY";
    const config = {
      runtime: { proxyApiKey: "gateway-key", host: "127.0.0.1", port: 0, maxBodyBytes: 1_000_000, blobSpilloverDir: path.join(dir, "blobs") },
      settings: { ...DEFAULT_SETTINGS },
      providers: [{ id: "gem", dialect: "gemini", baseUrl: `http://127.0.0.1:${upstream.address().port}/v1beta`, model: "gemini-x", apiKeyEnv: "RT_GEMINI_KEY", local: false, isFree: true, supportsTools: true }],
      profiles: { auto: { waterfall: ["gem"], dailyBudgetUsd: 0, ...extra } },
    };
    proxy = createProxyServer(config);
    port = await listen(proxy);
    return config;
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-gemini-"));
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    console.log = () => {};
    seen.length = 0;
    proxy = null;
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    };
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        respond(res);
      });
    });
    await listen(upstream);
  });

  afterEach(async () => {
    await close(proxy);
    await close(upstream);
    flushStateSync();
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("parses the route and finds native bases", () => {
    assert.deepEqual(geminiRoute("/v1beta/models/gemini-x:countTokens"), { model: "gemini-x", method: "countTokens" });
    assert.equal(geminiRoute("/v1beta/models/..%2Fx:generateContent"), null);
    assert.equal(geminiRoute("/v1beta/models/x:delete"), null);
    assert.equal(nativeBase({ dialect: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" }), "https://generativelanguage.googleapis.com/v1beta");
    assert.equal(nativeBase({ dialect: "openai", baseUrl: "https://openrouter.ai/api/v1" }), "");
  });

  it("passes the body and reply through, with the provider's key only", async () => {
    await start();
    const res = await request("/v1beta/models/gemini-x:generateContent", { body: turn });
    assert.equal(res.status, 200);
    assert.equal(res.text, JSON.stringify(reply));
    assert.equal(seen[0].body, JSON.stringify(turn));
    assert.equal(seen[0].url, "/v1beta/models/gemini-x:generateContent");
    assert.equal(seen[0].headers["x-goog-api-key"], "UPSTREAM-KEY");
    assert.ok(!JSON.stringify(seen[0].headers).includes("gateway-key"));
  });

  it("accepts Authorization and profile paths, and refuses a wrong key or a Google login token", async () => {
    await start();
    const bearer = await request("/p/auto/v1beta/models/auto:generateContent", { headers: { "x-goog-api-key": "", authorization: "Bearer gateway-key" }, body: turn });
    assert.equal(bearer.status, 200);
    assert.equal(seen[0].url, "/v1beta/models/gemini-x:generateContent");
    assert.equal((await request("/v1beta/models/gemini-x:generateContent", { headers: { "x-goog-api-key": "nope" }, body: turn })).status, 401);
  });

  it("delivers streamed events as they arrive", async () => {
    await start();
    let finish;
    respond = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(reply)}\r\n\r\n`);
      finish = () => res.end();
    };
    let early = "";
    const res = await request("/v1beta/models/gemini-x:streamGenerateContent?alt=sse", {
      body: turn,
      // The upstream only ends once the client has the first event, so buffering would time out here.
      onData: (chunk) => {
        early += chunk;
        finish();
      },
    });
    assert.match(early, /SIG-OUT/);
    assert.equal(res.headers["content-type"], "text/event-stream");
    assert.equal(seen[0].url, "/v1beta/models/gemini-x:streamGenerateContent?alt=sse");
  });

  it("counts tokens upstream", async () => {
    await start();
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"totalTokens":7}');
    };
    const res = await request("/v1beta/models/gemini-x:countTokens", { body: turn });
    assert.equal(res.text, '{"totalTokens":7}');
  });

  const call = { role: "model", parts: [{ functionCall: { name: "run_shell_command", args: { command: "ls" } } }] };
  const result = (response) => ({ role: "user", parts: [{ functionResponse: { name: "run_shell_command", response } }] });
  const history = (count, response) => ({ contents: [{ role: "user", parts: [{ text: "go" }] }, ...Array.from({ length: count }, () => [call, result(response)]).flat()] });
  const url = "/v1beta/models/gemini-x:generateContent";

  it("answers a repeated tool call itself, without calling upstream", async () => {
    await start();
    const res = await request(url, { body: history(3, { output: "same" }) });
    assert.equal(res.status, 200);
    assert.match(JSON.parse(res.text).candidates[0].content.parts[0].text, /BLOCKED/);
    assert.equal(seen.length, 0);
  });

  it("applies agent limits to a conversation with no session header", async () => {
    const config = await start();
    config.settings.agentGuard = { maxConsecutiveErrors: 2, maxRequestsPerMinute: 2 };
    const failed = await request(url, { headers: { "user-agent": "GeminiCLI/1" }, body: history(2, { error: "boom" }) });
    assert.equal(failed.status, 429);
    assert.match(JSON.parse(failed.text).error.message, /all failed.*limit: 0/);
    for (let i = 0; i < 2; i += 1) assert.equal((await request(url, { body: turn })).status, 200);
    assert.match((await request(url, { body: turn })).text, /requests in a minute/);
  });

  it("trims long tool output and leaves thought signatures as sent", async () => {
    await start();
    const long = Array.from({ length: 4000 }, (_, i) => `\u001b[32mline ${i} of the build output\u001b[0m`).join("\n");
    const body = { contents: [...turn.contents, call, result({ output: long })] };
    assert.equal((await request(url, { body })).status, 200);
    assert.ok(seen[0].body.length < JSON.stringify(body).length);
    assert.match(seen[0].body, /SIG-IN/);
  });

  it("fails over to the next Gemini provider", async () => {
    const config = await start({ waterfall: ["gem", "gem2"] });
    config.providers.push({ ...config.providers[0], id: "gem2" });
    respond = (res) => {
      res.writeHead(seen.length === 1 ? 503 : 200, { "content-type": "application/json" });
      res.end(seen.length === 1 ? "{}" : JSON.stringify(reply));
    };
    const res = await request(url, { body: turn });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
  });

  it("keeps session grouping and wake timing across a restart", async () => {
    await start();
    runtimeLane({ "x-opencode-session-id": "kid", "x-opencode-parent-session-id": "root" });
    const prompt = { contents: [{ role: "user", parts: [{ text: "heartbeat" }] }] };
    noteWake({ "x-stingyroute-client": "openclaw" }, prompt, {}, { model: "auto", now: 0 });
    flushStateSync();
    resetRuntimes();
    resetWakes();
    resetMemoryForTests();
    assert.equal(runtimeLane({ "x-opencode-session-id": "grandkid", "x-opencode-parent-session-id": "kid" }).session, "root");
    assert.equal(noteWake({ "x-stingyroute-client": "openclaw" }, prompt, {}, { model: "auto", now: 3_600_000 }), true);
  });

  it("stops a spent daily budget in Google's shape without calling upstream", async () => {
    const config = await start();
    config.providers[0].isFree = false;
    const res = await request("/v1beta/models/gemini-x:generateContent", { headers: { "user-agent": "GeminiCLI/1" }, body: turn });
    assert.equal(res.status, 429);
    assert.equal(res.headers["x-should-retry"], "false");
    assert.match(JSON.parse(res.text).error.message, /limit: 0/);
    assert.equal(seen.length, 0);
  });

  it("answers a Cline daily budget stop on the chat route with 402", async () => {
    const config = await start();
    config.providers[0].isFree = false;
    const res = await request("/v1/chat/completions", { headers: { authorization: "Bearer gateway-key", "user-agent": "Cline/3.0" }, body: { model: "auto", messages: [{ role: "user", content: "hi" }] } });
    assert.equal(res.status, 402);
    assert.equal(res.headers["x-should-retry"], "false");
  });
});
