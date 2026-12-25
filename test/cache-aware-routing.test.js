import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, normalizeCacheAwareRouting } from "../src/config.js";
import {
  WARM_TTL_MS, laneKey, noteCacheRead, noteServed, noteStall, planRoute, resetAffinity, stallReason, turnOf, warmCacheWins,
} from "../src/affinity.js";

const user = (content) => ({ role: "user", content });
const call = (id, name = "read", args = { path: "a.js" }) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const result = (id, extra = {}) => ({ role: "tool", tool_call_id: id, content: "out", ...extra });

const PRICES = { small: { input: 1, cacheRead: 0.1 }, big: { input: 3, cacheRead: 0.3 }, huge: { input: 9, cacheRead: 0.9 }, free: { input: 0, cacheRead: 0 }, free2: { input: 0, cacheRead: 0 } };
const P = (...ids) => ids.map((id) => ({ id }));

function plan(messages, candidates, extra = {}) {
  return planRoute({
    lane: "lane",
    scope: "auto",
    messages,
    candidates,
    settings: {},
    price: (provider) => PRICES[provider.id],
    promptTokens: () => 1000,
    findProvider: (id) => ({ id }),
    ...extra,
  });
}

const ids = (planned) => planned.selected.map((provider) => provider.id);

describe("cache break-even math", () => {
  const base = { warmReadPer1M: 0.3, cacheReadTokens: 100_000, cheapInputPer1M: 1, promptTokens: 120_000 };

  it("keeps the warm model when the cheap rewrite costs more", () => {
    // 1 * 120000 = 120000 against 0.3 * 100000 = 30000
    assert.equal(warmCacheWins(base), true);
  });

  it("offloads when the cheap rewrite costs less or the same", () => {
    assert.equal(warmCacheWins({ ...base, cheapInputPer1M: 0.1 }), false);
    assert.equal(warmCacheWins({ ...base, cheapInputPer1M: 0.25 }), false);
    assert.equal(warmCacheWins({ ...base, cheapInputPer1M: 0.2501 }), true);
  });

  it("never keeps a cold cache or blocks a free model", () => {
    assert.equal(warmCacheWins({ ...base, cacheReadTokens: 0 }), false);
    assert.equal(warmCacheWins({ ...base, cheapInputPer1M: 0 }), false);
  });
});

describe("turn detection", () => {
  it("holds one anchor across tool rounds and text sent next to results", () => {
    const first = [user("fix it")];
    const later = [...first, call("1"), result("1"), user("<system-reminder>x</system-reminder>"), call("2"), result("2")];
    assert.equal(turnOf(first).continuation, false);
    assert.equal(turnOf(later).continuation, true);
    assert.equal(turnOf(later).anchor, turnOf(first).anchor);
  });

  it("starts a new anchor on a new prompt, even with the same text", () => {
    const one = [user("go")];
    const two = [...one, call("1"), result("1"), { role: "assistant", content: "done" }, user("go")];
    assert.equal(turnOf(two).continuation, false);
    assert.notEqual(turnOf(two).anchor, turnOf(one).anchor);
  });

  it("reads native Anthropic tool results, ignoring moved cache markers", () => {
    const first = [{ role: "user", content: [{ type: "text", text: "go", cache_control: { type: "ephemeral" } }] }];
    const later = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "x" }, { type: "text", text: "reminder" }] },
    ];
    assert.equal(turnOf(later).continuation, true);
    assert.equal(turnOf(later).anchor, turnOf(first).anchor);
  });

  it("gives each subagent its own lane", () => {
    const body = { messages: [user("go")] };
    assert.notEqual(laneKey(body, { "x-claude-code-agent-id": "a" }), laneKey(body, { "x-claude-code-agent-id": "b" }));
  });
});

describe("stall detection", () => {
  it("flags a repeated identical call and ignores allowlisted tools", () => {
    const repeat = [user("go"), call("1"), result("1"), call("2"), result("2")];
    assert.equal(stallReason(repeat, {}), "repeated-call");
    assert.equal(stallReason(repeat, { loopAllowlist: ["read"] }), "");
    assert.equal(stallReason([user("go"), call("1"), result("1"), call("2", "read", { path: "b.js" }), result("2")], {}), "");
  });

  it("flags two errors in a row, but not an error followed by a success", () => {
    const rounds = (second) => [user("go"), call("1"), result("1", { is_error: true }), call("2", "bash", { c: 1 }), result("2", second)];
    assert.equal(stallReason(rounds({ is_error: true }), {}), "tool-errors");
    assert.equal(stallReason(rounds({}), {}), "");
  });
});

describe("planRoute", () => {
  beforeEach(() => resetAffinity());

  const start = [user("go")];
  const next = [...start, call("1"), result("1")];
  const stuck = [...next, call("2"), result("2")];

  it("pins the serving provider for the turn and reclassifies on the next prompt", () => {
    noteServed(plan(start, P("small", "big")).ticket, "big");
    assert.deepEqual(ids(plan(next, P("small", "big"))), ["big", "small"]);
    const fresh = [...next, { role: "assistant", content: "done" }, user("again")];
    assert.deepEqual(ids(plan(fresh, P("small", "big"))), ["small", "big"]);
  });

  it("does not pin in per_request mode or across profiles", () => {
    noteServed(plan(start, P("small", "big")).ticket, "big");
    assert.deepEqual(ids(plan(next, P("small", "big"), { settings: { cacheAwareRouting: { classificationMode: "per_request" } } })), ["small", "big"]);
    assert.deepEqual(ids(plan(next, P("small", "big"), { scope: "other" })), ["small", "big"]);
  });

  it("lets budget and quota guards win over the pin", () => {
    noteServed(plan(start, P("small", "big")).ticket, "big");
    assert.deepEqual(ids(plan(next, P("small"))), ["small"]);
  });

  it("keeps a warm model on a new turn only while the cache is fresh", () => {
    const first = plan(start, P("big"));
    noteServed(first.ticket, "big", 1000);
    noteCacheRead(first.ticket, "big", 500, 1000);
    const fresh = [...next, { role: "assistant", content: "done" }, user("again")];
    const kept = plan(fresh, P("small", "big"), { now: 2000 });
    assert.deepEqual(ids(kept), ["big", "small"]);
    assert.deepEqual(kept.bypassed, [{ id: "small", reason: "warm_cache" }]);
    assert.deepEqual(ids(plan(fresh, P("small", "big"), { now: 1001 + WARM_TTL_MS })), ["small", "big"]);
    assert.deepEqual(ids(plan(fresh, P("free", "big"), { now: 2000 })), ["free", "big"]);
  });

  it("escalates one tier at a time and not twice for the same evidence", () => {
    const all = P("huge", "small", "big");
    noteServed(plan(start, all).ticket, "small");
    const up = plan(stuck, all);
    assert.equal(up.selected[0].id, "big");
    assert.deepEqual(up.bypassed, [{ id: "small", reason: "stall_escalation" }]);
    noteServed(up.ticket, "big");
    const after = [...stuck, call("3", "bash", { c: 1 }), result("3")];
    assert.equal(plan(after, all).selected[0].id, "big");
    const again = [...after, call("4", "bash", { c: 2 }), result("4", { is_error: true }), call("5", "bash", { c: 3 }), result("5", { is_error: true })];
    assert.equal(plan(again, all).selected[0].id, "huge");
  });

  it("retries an escalation whose provider failed", () => {
    noteServed(plan(start, P("small", "big")).ticket, "small");
    noteServed(plan(stuck, P("small", "big")).ticket, "small");
    assert.equal(plan(stuck, P("small", "big")).selected[0].id, "big");
  });

  it("steps through free providers in waterfall order", () => {
    noteServed(plan(start, P("free", "free2")).ticket, "free");
    assert.equal(plan(stuck, P("free", "free2")).selected[0].id, "free2");
  });

  it("can be switched off", () => {
    const settings = { cacheAwareRouting: { stallEscalation: false } };
    noteServed(plan(start, P("small", "big")).ticket, "small");
    assert.equal(plan(stuck, P("small", "big"), { settings }).selected[0].id, "small");
  });

  it("applies a loop-guard stall to the next prompt, once", () => {
    noteServed(plan(start, P("small", "big")).ticket, "small");
    noteStall("lane");
    const fresh = [...next, { role: "assistant", content: "BLOCKED" }, user("try again")];
    const up = plan(fresh, P("small", "big"));
    assert.equal(up.selected[0].id, "big");
    noteServed(up.ticket, "big");
    const later = [...fresh, { role: "assistant", content: "ok" }, user("thanks")];
    assert.equal(plan(later, P("small", "big")).selected[0].id, "small");
  });

  it("stays on the top tier for the attempt after a block", () => {
    noteServed(plan(start, P("small", "big")).ticket, "big");
    noteStall("lane");
    const fresh = [...next, { role: "assistant", content: "BLOCKED" }, user("try again")];
    assert.equal(plan(fresh, P("small", "big")).selected[0].id, "big");
  });

  it("returns an offloaded turn to the subscription when no tier is left", () => {
    noteServed(plan(start, P("small"), { offloaded: true }).ticket, "small");
    assert.deepEqual(ids(plan(stuck, P("small"), { offloaded: true })), []);
  });
});

describe("cacheAwareRouting settings", () => {
  it("fills defaults and rejects bad values", () => {
    assert.deepEqual(normalizeCacheAwareRouting(undefined), { classificationMode: "user_turn", breakEven: true, stallEscalation: true });
    assert.throws(() => normalizeCacheAwareRouting({ classificationMode: "sometimes" }), /classificationMode/);
    assert.throws(() => normalizeCacheAwareRouting({ breakEven: "yes" }), /breakEven/);
    assert.throws(() => normalizeCacheAwareRouting([]), /object/);
  });

  it("merges an edit over the live values", () => {
    const live = { settings: { ...DEFAULT_SETTINGS, cacheAwareRouting: { classificationMode: "per_request" } }, profiles: { auto: { waterfall: ["a"], dailyBudgetUsd: 1 } }, providers: [{ id: "a", isFree: true, dialect: "openai", model: "a", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "AFFINITY_KEY" }], runtime: {} };
    const merged = mergeEditableConfig(live, { settings: { cacheAwareRouting: { breakEven: false } } });
    assert.deepEqual(merged.settings.cacheAwareRouting, { classificationMode: "per_request", breakEven: false, stallEscalation: true });
  });
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

describe("cache-aware routing through the proxy", () => {
  let dir;
  let upstream;
  let upstreamPort;
  let proxy;
  let port;
  let served;
  let sent;
  let failing;
  let reply;
  const originalLog = console.log;

  before(async () => {
    process.env.AFFINITY_KEY = "affinity-mock-key";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-affinity-"));
    setStatePath(path.join(dir, "state.json"));
    // One server stands in for both the providers and Anthropic.
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const json = (status, payload) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (req.url.startsWith("/v1/messages")) {
          served.push("subscription");
          return json(200, { id: "msg_1", type: "message", content: [], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: reply.subCached, cache_creation_input_tokens: 0 } });
        }
        served.push(body.model);
        sent.push(body);
        if (failing.has(body.model)) return json(500, { error: { message: "down" } });
        const message = { role: "assistant", content: "ok" };
        if (reply.toolCall) Object.assign(message, { content: null, tool_calls: [{ id: "r", type: "function", function: reply.toolCall }] });
        const usage = { prompt_tokens: reply.cached + 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: reply.cached } };
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: message, finish_reason: "stop" }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c", choices: [], usage })}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
        return json(200, { id: "c", choices: [{ index: 0, message, finish_reason: "stop" }], usage });
      });
    });
    upstreamPort = await listen(upstream);
  });

  after(async () => {
    delete process.env.AFFINITY_KEY;
    await close(upstream);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetCompactionGuard();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    served = [];
    sent = [];
    failing = new Set();
    reply = { cached: 0, subCached: 90, toolCall: null };
    console.log = () => {};
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
  });

  const provider = (id, input, extra = {}) => ({
    id,
    dialect: "openai",
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKeyEnv: "AFFINITY_KEY",
    model: id,
    isFree: input === 0,
    supportsTools: true,
    supportsVision: true,
    supportsSystemRole: true,
    enabled: true,
    inputCostPer1M: input,
    cachedInputCostPer1M: input / 10,
    outputCostPer1M: input,
    resetUtcHour: 0,
    ...extra,
  });

  async function start({ providers = [provider("small", 1), provider("big", 3)], profile = {}, settings = {}, sub } = {}) {
    const config = {
      settings: {
        ...DEFAULT_SETTINGS,
        requestTimeoutMs: 5000,
        subscriptionPassthrough: { claude: Boolean(sub), codex: false, cacheSafeOnly: true, offloadHints: { enabled: true, classes: ["auxiliary"], agentTypes: [], targetModel: "auto", ...sub } },
        ...settings,
      },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 100, waterfall: providers.map((item) => item.id), ...profile } },
      providers,
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 100, anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}` },
    };
    proxy = createProxyServer(config);
    port = await listen(proxy);
    return config;
  }

  async function post(url, body, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { "content-type": "application/json", connection: "close", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  }

  const chat = (messages, extra = {}) => post("/v1/chat/completions", { model: "auto", messages, ...extra });
  const prompt = user(`Refactor this. ${"context ".repeat(400)}`);
  const round = [prompt, call("1"), result("1")];
  const newTurn = [...round, { role: "assistant", content: "done" }, user("now add tests")];

  it("holds the model across tool rounds after a failover", async () => {
    await start();
    failing.add("small");
    await chat([prompt]);
    failing.clear();
    served.length = 0;
    await chat(round);
    await chat(newTurn);
    assert.deepEqual(served, ["big", "small"]);
  });

  it("reclassifies every request in per_request mode", async () => {
    await start({ settings: { cacheAwareRouting: { classificationMode: "per_request" } } });
    failing.add("small");
    await chat([prompt]);
    failing.clear();
    served.length = 0;
    await chat(round);
    assert.deepEqual(served, ["small"]);
  });

  for (const stream of [false, true]) {
    it(`keeps a warm model when offloading would cost more (stream: ${stream})`, async () => {
      await start();
      failing.add("small");
      reply.cached = 100;
      await chat([prompt], { stream });
      failing.clear();
      served.length = 0;
      await chat(newTurn, { stream });
      assert.deepEqual(served, ["big"]);
    });
  }

  it("offloads when the warm cache read is dearer than a cheap rewrite", async () => {
    await start();
    failing.add("small");
    reply.cached = 1_000_000;
    await chat([prompt]);
    failing.clear();
    served.length = 0;
    await chat(newTurn);
    assert.deepEqual(served, ["small"]);
  });

  it("escalates after a repeated call without touching earlier messages", async () => {
    await start();
    await chat([prompt]);
    await chat(round);
    const stuck = [...round, call("2"), result("2")];
    await chat(stuck);
    assert.deepEqual(served, ["small", "small", "big"]);
    assert.deepEqual(sent[2].messages.slice(0, sent[1].messages.length), sent[1].messages);
  });

  it("escalates after consecutive Anthropic tool errors", async () => {
    await start();
    const use = (id, path_) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { path: path_ } }] });
    const failed = (id) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "nope", is_error: true }] });
    const send = (messages) => post("/v1/messages", { model: "auto", max_tokens: 50, messages });
    await send([user("go")]);
    await send([user("go"), use("1", "a"), failed("1")]);
    await send([user("go"), use("1", "a"), failed("1"), use("2", "b"), failed("2")]);
    assert.deepEqual(served, ["small", "small", "big"]);
  });

  it("never escalates a free-only profile to a paid model", async () => {
    await start({ providers: [provider("small", 0), provider("big", 3)], profile: { routingMode: "free-only" } });
    await chat([prompt]);
    await chat([...round, call("2"), result("2")]);
    assert.deepEqual(served, ["small", "small"]);
  });

  it("does not escalate past the daily budget", async () => {
    await start({ providers: [provider("small", 0), provider("big", 3)], profile: { dailyBudgetUsd: 0 } });
    await chat([prompt]);
    await chat([...round, call("2"), result("2")]);
    assert.deepEqual(served, ["small", "small"]);
  });

  it("uses a stronger model after the loop guard blocks a reply", async () => {
    // At a threshold of 2 the reply is blocked before the history alone would count as a stall.
    await start({ settings: { loopThreshold: 2 } });
    reply.toolCall = { name: "read", arguments: JSON.stringify({ path: "a.js" }) };
    const blocked = await chat(round);
    assert.match(blocked.text, /BLOCKED/);
    reply.toolCall = null;
    served.length = 0;
    await chat(newTurn);
    assert.deepEqual(served, ["big"]);
  });

  const TOKEN = "sk-ant-oat01-affinity-token";
  const side = (messages) => post("/v1/messages?beta=true", { model: "claude-sonnet-5-6", max_tokens: 50, messages }, {
    authorization: `Bearer ${TOKEN}`,
    "anthropic-beta": "oauth-2025-04-20",
    "anthropic-version": "2023-06-01",
    "x-claude-code-session-id": "s1",
    "x-claude-code-request-class": "auxiliary",
  });
  const toolRound = (id, file, error = false) => [
    { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { path: file } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "out", is_error: error }] },
  ];

  it("keeps a turn on the subscription when offloading switches on mid-loop", async () => {
    const config = await start({ sub: { enabled: false }, providers: [provider("small", 0)] });
    await side([user("look around")]);
    config.settings.subscriptionPassthrough.offloadHints.enabled = true;
    await side([user("look around"), ...toolRound("1", "a")]);
    await side([user("something else")]);
    assert.deepEqual(served, ["subscription", "subscription", "small"]);
  });

  it("keeps a warm subscription cache instead of paying to rewrite it", async () => {
    const config = await start({ sub: { enabled: false }, providers: [provider("small", 1)] });
    await side([prompt]);
    config.settings.subscriptionPassthrough.offloadHints.enabled = true;
    await side([prompt, { role: "assistant", content: "done" }, user("next")]);
    assert.deepEqual(served, ["subscription", "subscription"]);
  });

  it("still offloads from a warm subscription cache to a free model", async () => {
    const config = await start({ sub: { enabled: false }, providers: [provider("small", 0)] });
    await side([prompt]);
    config.settings.subscriptionPassthrough.offloadHints.enabled = true;
    await side([prompt, { role: "assistant", content: "done" }, user("next")]);
    assert.deepEqual(served, ["subscription", "small"]);
  });

  it("sends a stalled offload back to the subscription and leaves it there", async () => {
    await start({ sub: {}, providers: [provider("small", 0)] });
    const first = [user("look around")];
    const second = [...first, ...toolRound("1", "a", true)];
    const third = [...second, ...toolRound("2", "b", true)];
    const fourth = [...third, ...toolRound("3", "c")];
    for (const messages of [first, second, third, fourth]) await side(messages);
    assert.deepEqual(served, ["small", "small", "subscription", "subscription"]);
  });

  it("escalates a stalled offload to the next provider before the subscription", async () => {
    await start({ sub: {}, providers: [provider("small", 0), provider("big", 0)] });
    const first = [user("look around")];
    const second = [...first, ...toolRound("1", "a", true)];
    const third = [...second, ...toolRound("2", "b", true)];
    for (const messages of [first, second, third]) await side(messages);
    assert.deepEqual(served, ["small", "small", "big"]);
  });
});
