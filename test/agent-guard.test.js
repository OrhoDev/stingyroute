// Per-agent and per-session caps, breakers, upstream limit passthrough and OpenRouter session pinning.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { setStatePath, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, validateConfig } from "../src/config.js";
import { DEFAULT_AGENT_GUARD, LANE_MAX, SESSION_MAX, admitAgent, agentGuardSizes, laneFor, normalizeAgentGuard, resetAgentGuard } from "../src/agent-guard.js";
import { boostForProvider, conversationKey, sessionPinFor } from "../src/cache-boosters.js";
import { anthropicRequestToOpenAI } from "../src/adapters/anthropic-front.js";

const TOKEN = "sk-ant-oat01-SUBSCRIPTION-TOKEN";

let dir;
let upstream;
let paid;
let proxy;
let port;
let reply;
let paidReply;
const seen = [];
const paidSeen = [];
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
      store.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      respond(req, res);
    });
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function request({ method = "POST", url = "/v1/messages", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: url, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(typeof body === "string" || body === undefined ? body : JSON.stringify(body));
  });
}

const claude = (session = "s1", agent = "", extra = {}) => ({
  "x-claude-code-session-id": session,
  ...(agent ? { "x-claude-code-agent-id": agent } : {}),
  ...extra,
});
const sub = (session, agent, extra) => ({ authorization: `Bearer ${TOKEN}`, "anthropic-beta": "oauth-2025-04-20", ...claude(session, agent, extra) });
const turn = (messages = [{ role: "user", content: "hello" }]) => ({ model: "claude-sonnet-5-6", max_tokens: 64, messages });

// A history whose last `count` tool calls all failed.
function failing(count) {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < count; i += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `try ${i}` } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error: true, content: "boom" }] });
  }
  return messages;
}

function looping() {
  const messages = [{ role: "user", content: "go" }];
  for (let i = 0; i < 3; i += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "ls" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "same" }] });
  }
  return messages;
}

function makeConfig({ settings = {}, subscription = {}, runtime = {}, budget = 100 } = {}) {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: {
        claude: true,
        codex: false,
        cacheSafeOnly: true,
        offloadHints: { enabled: false, classes: ["auxiliary"], agentTypes: [], targetModel: "auto" },
        ...subscription,
      },
      ...settings,
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: budget, waterfall: ["paid"] } },
    // One dollar per request: 1,000 prompt tokens at $1,000 per 1M.
    providers: [{
      id: "paid", dialect: "openai", baseUrl: `http://127.0.0.1:${paid.port}/v1`, apiKeyEnv: "AG_PAID_KEY", model: "mock-paid",
      isFree: false, supportsTools: true, supportsVision: true, supportsSystemRole: true, enabled: true,
      inputCostPer1M: 1000, outputCostPer1M: 0, resetUtcHour: 0,
    }],
    runtime: {
      host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6,
      blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 100,
      anthropicPassthroughUrl: `http://127.0.0.1:${upstream.port}`,
      codexPassthroughUrl: `http://127.0.0.1:${upstream.port}`,
      ...runtime,
    },
  };
}

async function start(options) {
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

const health = async () => JSON.parse((await request({ method: "GET", url: "/health" })).text);

function assertStop(res, pattern) {
  assert.equal(res.status, 429);
  assert.equal(res.headers["x-should-retry"], "false");
  assert.equal(res.headers["retry-after"], undefined);
  assert.match(JSON.parse(res.text).error.message, pattern);
}

describe("agent guard", () => {
  before(async () => {
    process.env.AG_PAID_KEY = "paid-key";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-guard-"));
    setStatePath(path.join(dir, "state.json"));
    const a = mock(seen, (req, res) => reply(req, res));
    const b = mock(paidSeen, (req, res) => paidReply(req, res));
    upstream = { server: a, port: await listen(a) };
    paid = { server: b, port: await listen(b) };
  });

  after(async () => {
    await close(upstream.server);
    await close(paid.server);
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.AG_PAID_KEY;
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetCompactionGuard();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    seen.length = 0;
    paidSeen.length = 0;
    console.log = () => {};
    reply = (req, res) => send(res, 200, { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } });
    paidReply = (req, res) => send(res, 200, {
      id: "chatcmpl-1", object: "chat.completion", model: "mock-paid",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 },
    });
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
    flushStateSync();
  });

  const api = (session, agent) => request({ headers: claude(session, agent), body: { ...turn(), model: "auto" } });

  it("stops only the agent that reached its spend cap", async () => {
    await start({ settings: { agentGuard: { agentBudgetUsd: 1.5 } } });
    assert.equal((await api("s1", "a")).status, 200);
    assert.equal((await api("s1", "a")).status, 200);
    assertStop(await api("s1", "a"), /this agent.*\$1\.50/);
    assert.equal((await api("s1", "b")).status, 200);
    assert.equal((await api("s1")).status, 200);
    const [stop] = (await health()).agentGuard.stops;
    assert.deepEqual([stop.kind, stop.agent, stop.active, stop.count], ["agent_budget", "a", true, 1]);
  });

  it("limits what each subagent may spend, by type when it is known, and never the main agent", async () => {
    await start({ settings: { subagentLimits: { maxUsd: 1.5, types: { Explore: { maxUsd: 0.5 } } } } });
    const explore = () => request({ headers: claude("s1", "x", { "x-claude-code-agent-type": "Explore" }), body: { ...turn(), model: "auto" } });
    for (let i = 0; i < 4; i += 1) assert.equal((await api("s1")).status, 200);
    assert.equal((await explore()).status, 200);
    assertStop(await explore(), /this subagent.*\$0\.50/);
    assert.equal((await api("s1", "a")).status, 200);
    assert.equal((await api("s1", "a")).status, 200);
    assertStop(await api("s1", "a"), /this subagent.*\$1\.50/);
    assert.equal((await api("s1", "b")).status, 200);
    const { agentGuard, subagentLimits } = await health();
    assert.deepEqual(agentGuard.stops.map((stop) => [stop.kind, stop.agent]), [["subagent_budget", "a"], ["subagent_budget", "x"]]);
    assert.equal(subagentLimits.limits.maxUsd, 1.5);
  });

  it("stops every agent of a session that reached its spend cap, and no other session", async () => {
    await start({ settings: { agentGuard: { sessionBudgetUsd: 1.5 } } });
    await api("s1", "a");
    await api("s1", "b");
    assertStop(await api("s1", "c"), /this session/);
    assert.equal((await api("s2")).status, 200);
  });

  it("keeps the daily cap underneath, now marked as not retryable", async () => {
    await start({ budget: 0.5, settings: { agentGuard: { agentBudgetUsd: 100 } } });
    assert.equal((await api("s1")).status, 200);
    for (const res of [await api("s2"), await request({ url: "/v1/chat/completions", body: { model: "auto", messages: [{ role: "user", content: "hi" }] } })]) {
      assert.equal(res.status, 429);
      assert.equal(res.headers["x-should-retry"], "false");
    }
  });

  it("runs next to a request still in flight while the cap has room", async () => {
    let release;
    const answer = paidReply;
    const arrived = new Promise((resolve) => {
      paidReply = (req, res) => {
        release = () => answer(req, res);
        resolve();
      };
    });
    await start();
    const first = api("s1");
    await arrived;
    paidReply = answer;
    assert.equal((await api("s2")).status, 200);
    release();
    assert.equal((await first).status, 200);
  });

  it("marks a stop as lifted once the lane is let through again", async () => {
    await start({ settings: { agentGuard: { agentBudgetUsd: 0.5 } } });
    await api("s1");
    await api("s1");
    assert.equal((await health()).agentGuard.stops[0].active, true);
    await close(proxy);
    await start({ settings: { agentGuard: { agentBudgetUsd: 50 } } });
    assert.equal((await api("s1")).status, 200);
    assert.equal((await health()).agentGuard.stops[0].active, false);
  });

  it("keeps an over-budget offload on the subscription", async () => {
    await start({ settings: { agentGuard: { agentBudgetUsd: 0.5 } }, subscription: { offloadHints: { enabled: true, classes: ["auxiliary"], agentTypes: [], targetModel: "auto" } } });
    const headers = sub("s1", "", { "x-claude-code-request-class": "auxiliary" });
    assert.equal((await request({ headers, body: turn() })).status, 200);
    assert.equal((await request({ headers, body: turn([{ role: "user", content: "another title" }]) })).status, 200);
    assert.deepEqual([paidSeen.length, seen.length], [1, 1]);
  });

  it("trips a lane that sends too fast, on the subscription too", async () => {
    await start({ settings: { agentGuard: { maxRequestsPerMinute: 2 } } });
    const go = (agent) => request({ headers: sub("s1", agent), body: turn() });
    assert.equal((await go("a")).status, 200);
    assert.equal((await go("a")).status, 200);
    assertStop(await go("a"), /more than 2 requests in a minute/);
    assertStop(await go("a"), /allowed again in 10 minutes/);
    assert.equal((await go("b")).status, 200);
    assert.equal(seen.length, 3);
  });

  it("turns repeated loop guard answers into a hard stop", async () => {
    await start();
    const go = (agent) => request({ headers: sub("s1", agent), body: turn(looping()) });
    for (let i = 0; i < 3; i += 1) assert.match((await go("a")).text, /BLOCKED: Loop detected/);
    assertStop(await go("a"), /loop guard had to answer it 3 times/);
    assert.equal((await request({ headers: sub("s1", "b"), body: turn() })).status, 200);
  });

  it("stops after consecutive failed tool calls until the user speaks again", async () => {
    await start({ settings: { agentGuard: { maxConsecutiveErrors: 4 } } });
    const go = (messages) => request({ headers: sub("s1"), body: turn(messages) });
    assert.equal((await go(failing(3))).status, 200);
    assertStop(await go(failing(4)), /last 4 tool calls all failed/);
    assert.equal((await go([...failing(4), { role: "user", content: "try something else" }])).status, 200);
  });

  it("stops after consecutive rejected requests", async () => {
    reply = (req, res) => send(res, 400, { type: "error", error: { type: "invalid_request_error", message: "bad" } });
    await start({ settings: { agentGuard: { maxConsecutiveErrors: 3 } } });
    const go = () => request({ headers: sub("s1"), body: turn() });
    for (let i = 0; i < 3; i += 1) assert.equal((await go()).status, 400);
    assertStop(await go(), /3 requests in a row were rejected/);
  });

  it("separates Codex lanes by thread and parent thread, and answers in OpenAI shape", async () => {
    await start({ settings: { agentGuard: { agentBudgetUsd: 0.5 } } });
    const go = (headers) => request({ url: "/v1/responses", headers, body: { model: "auto", input: [{ role: "user", content: "hi" }] } });
    const child = { "x-codex-parent-thread-id": "root", "thread-id": "child-1", "x-openai-subagent": "review" };
    assert.equal((await go(child)).status, 200);
    const stopped = await go(child);
    assertStop(stopped, /spend cap/);
    assert.equal(JSON.parse(stopped.text).error.code, "stingyroute_agent_budget");
    assert.equal((await go({ ...child, "thread-id": "child-2" })).status, 200);
    assert.equal((await go({ "session-id": "root", "thread-id": "root" })).status, 200);
  });

  it("guards the Codex subscription passthrough per session", async () => {
    reply = (req, res) => send(res, 200, { id: "resp_1", output: [] });
    await start({ settings: { agentGuard: { maxRequestsPerMinute: 1 } }, subscription: { codex: true } });
    const go = (thread) => request({
      url: "/v1/responses",
      headers: { authorization: "Bearer opaque", "chatgpt-account-id": "acct" },
      body: { model: "gpt-6.2", prompt_cache_key: thread, input: [{ role: "user", content: "hi" }] },
    });
    assert.equal((await go("t1")).status, 200);
    assertStop(await go("t1"), /requests in a minute/);
    assert.equal((await go("t2")).status, 200);
  });

  for (const status of [429, 529]) {
    it(`passes an upstream ${status} through the routed API with its body and retry headers`, async () => {
      const error = `{"error":{"type":"overloaded",  "message":"slow down"}}`;
      paidReply = (req, res) => send(res, status, error, { "retry-after": "7", "x-should-retry": "true" });
      for (const [url, body] of [
        ["/v1/chat/completions", { model: "auto", messages: [{ role: "user", content: "hi" }] }],
        ["/v1/messages", { ...turn(), model: "auto", stream: true }],
        ["/v1/responses", { model: "auto", input: [{ role: "user", content: "hi" }] }],
      ]) {
        resetMemoryForTests();
        fs.rmSync(path.join(dir, "state.json"), { force: true });
        await start();
        const res = await request({ url, body });
        assert.deepEqual([res.status, res.text, res.headers["retry-after"], res.headers["x-should-retry"]], [status, error, "7", "true"]);
        await close(proxy);
        proxy = null;
      }
    });
  }

  it("holds a bounded number of lanes, sessions and stops", () => {
    for (let i = 0; i < LANE_MAX + 100; i += 1) {
      const lane = laneFor(claude(`s${i}`, `a${i}`), {});
      admitAgent(lane, { settings: { agentGuard: { sessionBudgetUsd: 0 } }, paid: true });
    }
    const sizes = agentGuardSizes();
    assert.deepEqual([sizes.lanes, sizes.sessions, sizes.stops], [LANE_MAX, SESSION_MAX, 50]);
    resetAgentGuard();
  });

  it("identifies lanes from headers or metadata, and none for anonymous clients", () => {
    assert.equal(laneFor({}, { messages: [] }), null);
    assert.equal(laneFor(claude("s1"), {}).agent, "main");
    assert.equal(laneFor({}, { metadata: { user_id: '{"session_id":"m1"}' } }).session, "m1");
    assert.equal(laneFor({ "x-codex-turn-metadata": '{"session_id":"c1","thread_id":"c1"}' }, {}).session, "c1");
  });

  it("validates and merges the settings", () => {
    assert.deepEqual(normalizeAgentGuard(undefined), { ...DEFAULT_AGENT_GUARD });
    assert.throws(() => normalizeAgentGuard({ agentBudgetUsd: -1 }), /agentBudgetUsd/);
    assert.throws(() => normalizeAgentGuard({ maxLoopBlocks: 1.5 }), /maxLoopBlocks/);
    const raw = { settings: { agentGuard: { sessionBudgetUsd: 2 } }, profiles: { auto: { waterfall: ["a"] } }, providers: [{ id: "a", dialect: "openai", model: "m", baseUrl: "http://127.0.0.1/v1", isFree: true }] };
    const live = validateConfig(raw);
    live.runtime = { dailyBudgetDefault: 1 };
    assert.equal(live.settings.agentGuard.maxRequestsPerMinute, 120);
    const next = mergeEditableConfig(live, { settings: { agentGuard: { maxLoopBlocks: 0 } } });
    assert.deepEqual([next.settings.agentGuard.sessionBudgetUsd, next.settings.agentGuard.maxLoopBlocks], [2, 0]);
  });
});

describe("OpenRouter session_id", () => {
  const router = { id: "or", dialect: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-5.6" };

  beforeEach(() => resetMemoryForTests());

  // What the router does with a converted Anthropic request.
  function sessionSent(clientBody, headers) {
    const boost = { key: conversationKey(clientBody, headers), session: sessionPinFor(clientBody, headers), settings: {} };
    return boostForProvider(anthropicRequestToOpenAI(clientBody), router, boost).body.session_id;
  }

  it("stays the same for one agent session, across later turns and compaction", () => {
    const first = sessionSent(turn(), claude("s1"));
    assert.match(first, /^sr-[0-9a-f]{32}$/);
    assert.equal(sessionSent(turn([...failing(1), { role: "user", content: "next" }]), claude("s1")), first);
    assert.equal(sessionSent(turn([{ role: "user", content: "summary after compaction" }]), claude("s1")), first);
    assert.notEqual(sessionSent(turn(), claude("s1", "sub-1")), first);
    assert.notEqual(sessionSent(turn(), claude("s2")), first);
  });

  it("never replaces a client's session_id or x-session-id", () => {
    assert.equal(sessionSent({ ...turn(), session_id: "mine" }, claude("s1")), "mine");
    assert.equal(sessionSent(turn(), { ...claude("s1"), "x-session-id": "header-id" }), "header-id");
    assert.equal(sessionSent({ ...turn(), session_id: "body-id" }, { "x-session-id": "header-id" }), "body-id");
  });

  it("falls back to the conversation key for a client that names no session", () => {
    assert.equal(sessionSent(turn(), {}), `sr-${conversationKey(turn(), {})}`);
  });
});
