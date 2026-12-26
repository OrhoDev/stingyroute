import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS, validateConfig, mergeEditableConfig } from "../src/config.js";
import { createKeepWarm, pingPayload, promoteTtl } from "../src/cache-keep-warm.js";
import { spliceJson } from "../src/passthrough-common.js";
import { setStatePath, loadState, flushStateSync, reserveBudget, resetMemoryForTests } from "../src/state.js";

const TOKEN = "sk-ant-oat01-KEEPWARM-SECRET-TOKEN-abc123";
const API_KEY = "sk-ant-api03-KEEPWARM-PROVIDER-SECRET";
const INTERVAL = 60;
const originalLog = console.log;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function until(check, what, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

let dir;
let upstream;
let upstreamPort;
let proxy;
let proxyConfig;
let base;
let logs;
let seen;
let reply;
let clock;
let statePath;
let run = 0;

const usage = (read, write) => ({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write });
const ok = (read = 5000, write = 100) => ({ status: 200, usage: usage(read, write) });
const isPing = (entry) => entry.json.max_tokens === 1;
const pings = () => seen.filter(isPing);
const turns = () => seen.filter((entry) => !isPing(entry));

function body(extra = {}) {
  return {
    model: "claude-sonnet-5-6",
    max_tokens: 4096,
    system: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }],
    ...extra,
  };
}

async function start({ keepWarm = {}, clockSeam, settings = {}, profile = {} } = {}) {
  proxyConfig = {
    settings: {
      ...DEFAULT_SETTINGS,
      subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true },
      cacheKeepWarm: { ...DEFAULT_SETTINGS.cacheKeepWarm, intervalMs: INTERVAL, maxPings: 3, ...keepWarm },
      ...settings,
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 5, waterfall: ["ant"], ...profile } },
    providers: [{
      id: "ant", dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "KEEPWARM_MOCK_KEY",
      model: "claude-sonnet-5-6", isFree: false, supportsTools: true, supportsSystemRole: true, enabled: true,
      inputCostPer1M: 2, outputCostPer1M: 10, resetUtcHour: 0,
    }],
    runtime: {
      host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, dailyBudgetDefault: 5,
      blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}`,
      ...(clockSeam ? { keepWarmClock: clockSeam } : {}),
    },
  };
  proxy = createProxyServer(proxyConfig);
  base = `http://127.0.0.1:${await listen(proxy)}`;
}

async function stop() {
  if (!proxy) return;
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  proxy = null;
}

async function send(payload, headers) {
  const response = await fetch(`${base}/v1/messages?beta=true`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  await response.text();
  return response.status;
}

const sub = (session = "s1", extra = {}) => ({ authorization: `Bearer ${TOKEN}`, "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": session, ...extra });
const api = (session = "api-1") => ({ "x-claude-code-session-id": session });
const lane = () => proxy.keepWarm.stats().sessions[0];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-warm-"));
  process.env.KEEPWARM_MOCK_KEY = API_KEY;
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const entry = { url: req.url, headers: req.headers, raw, json: JSON.parse(raw) };
      seen.push(entry);
      const next = reply(entry);
      if (next.hang) return;
      if (next.status !== 200) {
        res.writeHead(next.status, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "no" } }));
      }
      if (entry.json.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          { type: "message_start", message: { id: "m", usage: next.usage } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ];
        return res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: next.usage }));
    });
  });
  upstreamPort = await listen(upstream);
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  delete process.env.KEEPWARM_MOCK_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  statePath = path.join(dir, `state-${(run += 1)}.json`);
  setStatePath(statePath);
  resetMemoryForTests();
  seen = [];
  logs = [];
  clock = 0;
  reply = () => ok();
  console.log = (...args) => logs.push(args.join(" "));
});

afterEach(async () => {
  await stop();
  console.log = originalLog;
});

describe("keep-warm settings", () => {
  const config = (cacheKeepWarm) => ({
    settings: cacheKeepWarm === undefined ? {} : { cacheKeepWarm },
    profiles: { auto: { waterfall: ["a"], dailyBudgetUsd: 1 } },
    providers: [{ id: "a", dialect: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", isFree: true }],
  });

  it("is off for both kinds of traffic by default", () => {
    assert.deepEqual(validateConfig(config()).settings.cacheKeepWarm, { enabled: false, subscription: false, intervalMs: 270000, maxPings: 11, adaptiveTtl: true });
  });

  it("rejects wrong types and intervals longer than the cache lives", () => {
    for (const bad of [true, { enabled: "yes" }, { intervalMs: 300000 }, { intervalMs: 0 }, { maxPings: -1 }]) {
      assert.throws(() => validateConfig(config(bad)), /cacheKeepWarm/, JSON.stringify(bad));
    }
  });

  it("merges a partial edit from the dashboard", () => {
    const live = validateConfig(config({ enabled: true, maxPings: 4 }));
    const merged = mergeEditableConfig({ ...live, runtime: {} }, { settings: { cacheKeepWarm: { subscription: true } } });
    assert.deepEqual([merged.settings.cacheKeepWarm.enabled, merged.settings.cacheKeepWarm.subscription, merged.settings.cacheKeepWarm.maxPings], [true, true, 4]);
  });
});

describe("keep-warm request shaping", () => {
  it("changes only max_tokens and stream, keeping every other byte", () => {
    const raw = `{"model":"m", "stream": true,"max_tokens": 32000,"messages":[{"role":"user","content":"a,}\\" \\"stream\\":1","n":12345678901234567890}], "system":"s"}`;
    assert.equal(pingPayload(raw), `{"model":"m","max_tokens":1,"messages":[{"role":"user","content":"a,}\\" \\"stream\\":1","n":12345678901234567890}], "system":"s"}`);
  });

  it("promotes real markers only and splices them into the original text", () => {
    const sent = body({
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Write", input: { cache_control: { type: "ephemeral" } } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "r", cache_control: { type: "ephemeral", ttl: "5m" } }] }] },
      ],
    });
    const next = promoteTtl(sent);
    assert.equal(next.system[0].cache_control.ttl, "1h");
    assert.equal(next.messages[1].content[0].content[0].cache_control.ttl, "1h");
    assert.equal(next.messages[0], sent.messages[0]);
    assert.equal(promoteTtl(next), next);
    assert.deepEqual(JSON.parse(spliceJson(JSON.stringify(sent, null, 1), sent, next, { addKeys: true })), next);
  });
});

describe("keep-warm through the subscription passthrough", () => {
  it("does nothing unless the subscription switch is on", async () => {
    await start({ keepWarm: { enabled: true } });
    await send(body(), sub());
    await sleep(INTERVAL * 3);
    assert.deepEqual([pings().length, proxy.keepWarm.pending], [0, 0]);
  });

  it("replays the last request with max_tokens 1 and no stream, up to maxPings", async () => {
    await start({ keepWarm: { subscription: true } });
    reply = () => ok();
    const sent = body({ stream: true, thinking: { type: "adaptive" } });
    await send(sent, sub());
    await until(() => pings().length === 3, "three pings");
    await sleep(INTERVAL * 3);
    assert.equal(pings().length, 3);
    const [first] = turns();
    const [ping] = pings();
    const { stream: _stream, ...expected } = sent;
    assert.deepEqual(ping.json, { ...expected, max_tokens: 1 });
    assert.equal(ping.url, first.url);
    assert.equal(ping.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(ping.headers["anthropic-beta"], "oauth-2025-04-20");
    assert.deepEqual([lane().keepWarmPings, lane().keepWarmStoppedReason, lane().active, proxy.keepWarm.pending], [3, "max_pings", false, 0]);
  });

  for (const [name, answer, reason] of [
    ["a rate limit", { status: 429 }, "http_429"],
    ["an auth error", { status: 401 }, "http_401"],
    ["a server error", { status: 500 }, "http_500"],
    ["a cache miss", ok(0, 5000), "cache_miss"],
  ]) {
    it(`stops after the first ping that gets ${name}`, async () => {
      await start({ keepWarm: { subscription: true } });
      reply = (entry) => (isPing(entry) ? answer : ok());
      await send(body(), sub());
      await until(() => lane()?.keepWarmStoppedReason, "the stop");
      await sleep(INTERVAL * 3);
      assert.deepEqual([pings().length, lane().keepWarmStoppedReason, proxy.keepWarm.pending], [1, reason, 0]);
    });
  }

  it("cancels the pending ping as soon as the next turn arrives", async () => {
    await start({ keepWarm: { subscription: true, intervalMs: 150 } });
    await send(body(), sub());
    assert.equal(proxy.keepWarm.pending, 1);
    reply = () => ({ hang: true });
    const abort = new AbortController();
    const next = fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", ...sub() }, body: JSON.stringify(body()), signal: abort.signal }).catch(() => {});
    await until(() => seen.length === 2, "the second turn");
    assert.equal(proxy.keepWarm.pending, 0);
    await sleep(300);
    assert.equal(pings().length, 0);
    abort.abort();
    await next;
  });

  it("does not let subagents or title calls cancel the main thread", async () => {
    await start({ keepWarm: { subscription: true, intervalMs: 500 } });
    await send(body(), sub());
    await send(body(), sub("s1", { "x-claude-code-agent-id": "a1" }));
    await send(body({ model: "claude-haiku-5-5", tools: [] }), sub());
    await send(body({ model: "claude-haiku-5-5" }), sub("s1", { "x-claude-code-request-class": "auxiliary" }));
    assert.equal(proxy.keepWarm.pending, 2);
  });

  it("leaves 1h entries and thinking budgets alone", async () => {
    await start({ keepWarm: { subscription: true } });
    const hour = { type: "ephemeral", ttl: "1h" };
    await send(body({ system: [{ type: "text", text: "s", cache_control: hour }], messages: [{ role: "user", content: "hi" }] }), sub("hour"));
    assert.equal(lane().keepWarmStoppedReason, "ttl_1h");
    await send(body({ thinking: { type: "enabled", budget_tokens: 2000 } }), sub("budget"));
    assert.equal(lane().keepWarmStoppedReason, "thinking_budget");
    await send(body({ system: "s", messages: [{ role: "user", content: "hi" }] }), sub("unmarked"));
    await sleep(INTERVAL * 3);
    assert.deepEqual([pings().length, proxy.keepWarm.pending], [0, 0]);
  });

  it("moves a session to the 1h TTL on the cold write after its cache expired during a long pause", async () => {
    await start({ keepWarm: { subscription: true, maxPings: 0 }, clockSeam: { now: () => Date.now() + clock } });
    reply = () => ok(0, 6000);
    await send(body(), sub());
    clock += 6 * 60 * 1000;
    const second = body();
    second.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "more" });
    await send(second, sub());
    assert.equal(lane().adaptiveTtlPromotions, 1);
    assert.equal(JSON.stringify(turns()[1].json).includes('"1h"'), false);
    // The entry just written is warm, so changing its marker now would not extend it.
    reply = () => ok(6000, 100);
    await send(second, sub());
    assert.equal(JSON.stringify(turns()[2].json).includes('"1h"'), false);
    clock += 6 * 60 * 1000;
    await send(second, sub());
    const third = turns()[3].json;
    assert.deepEqual([third.system[0].cache_control, third.messages[0].content[0].cache_control], [{ type: "ephemeral", ttl: "1h" }, { type: "ephemeral", ttl: "1h" }]);
    assert.equal(proxy.keepWarm.stats().totals.adaptiveTtlPromotions, 1);
  });

  for (const [name, gap, secondTurn] of [
    ["the pause was short", 60 * 1000, () => body()],
    ["the prompt itself changed", 6 * 60 * 1000, () => body({ system: [{ type: "text", text: "new system", cache_control: { type: "ephemeral" } }] })],
  ]) {
    it(`does not promote when ${name}`, async () => {
      await start({ keepWarm: { subscription: true, maxPings: 0 }, clockSeam: { now: () => Date.now() + clock } });
      reply = () => ok(0, 6000);
      await send(body(), sub());
      clock += gap;
      await send(secondTurn(), sub());
      assert.equal(lane().adaptiveTtlPromotions, 0);
    });
  }

  it("drops the 1h TTL again if Anthropic rejects it", async () => {
    await start({ keepWarm: { subscription: true, maxPings: 0 }, clockSeam: { now: () => Date.now() + clock } });
    reply = () => ok(0, 6000);
    await send(body(), sub());
    clock += 6 * 60 * 1000;
    await send(body(), sub());
    clock += 6 * 60 * 1000;
    reply = () => ({ status: 400 });
    assert.equal(await send(body(), sub()), 400);
    assert.equal(turns()[2].json.system[0].cache_control.ttl, "1h");
    reply = () => ok();
    await send(body(), sub());
    assert.equal(turns()[3].json.system[0].cache_control.ttl, undefined);
  });

  it("does not ping an entry that already expired while the machine slept", async () => {
    await start({ keepWarm: { subscription: true }, clockSeam: { now: () => Date.now() + clock } });
    await send(body(), sub());
    clock += 6 * 60 * 1000;
    await until(() => lane().keepWarmStoppedReason, "the stop");
    assert.deepEqual([pings().length, lane().keepWarmStoppedReason], [0, "expired"]);
  });

  it("stops when the subscription passthrough is switched off", async () => {
    await start({ keepWarm: { subscription: true, intervalMs: 150 } });
    await send(body(), sub());
    proxyConfig.settings.subscriptionPassthrough.claude = false;
    await until(() => lane().keepWarmStoppedReason, "the stop");
    assert.deepEqual([pings().length, lane().keepWarmStoppedReason], [0, "disabled"]);
  });

  it("loads on its own, without an import cycle", () => {
    const file = new URL("../src/cache-keep-warm.js", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(file)})`], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
  });

  it("leaves no timer behind on shutdown, including a ping in flight", async () => {
    await start({ keepWarm: { subscription: true } });
    reply = (entry) => (isPing(entry) ? { hang: true } : ok());
    await send(body(), sub("one"));
    await until(() => pings().length === 1, "the ping");
    await send(body(), sub("two"));
    const { keepWarm } = proxy;
    await stop();
    assert.equal(keepWarm.pending, 0);
    await sleep(INTERVAL * 3);
    assert.equal(pings().length, 1);
  });

  it("never logs or saves the token, and shows session counters in /api/stats", async () => {
    await start({ keepWarm: { subscription: true } });
    reply = (entry) => (isPing(entry) ? { status: 401 } : ok());
    await send(body(), sub());
    await until(() => lane().keepWarmStoppedReason, "the stop");
    const stats = await (await fetch(`${base}/api/stats`)).text();
    flushStateSync();
    for (const text of [logs.join("\n"), stats, fs.readFileSync(statePath, "utf8")]) assert.equal(text.includes(TOKEN), false);
    const parsed = JSON.parse(stats);
    assert.deepEqual([parsed.keepWarm.totals.keepWarmPings, parsed.fleet[0].keepWarmPings, parsed.fleet[0].keepWarmStoppedReason], [1, 1, "http_401"]);
  });
});

describe("keep-warm on API-key traffic", () => {
  it("is opt-in", async () => {
    await start({ keepWarm: { subscription: true } });
    assert.equal(await send(body(), api()), 200);
    await sleep(INTERVAL * 3);
    assert.deepEqual([pings().length, proxy.keepWarm.pending], [0, 0]);
  });

  for (const stream of [false, true]) {
    it(`warms the provider request and counts its cost (${stream ? "streamed" : "not streamed"})`, async () => {
      await start({ keepWarm: { enabled: true, maxPings: 2 } });
      assert.equal(await send(body({ stream }), api()), 200);
      const spent = () => loadState().totals.paidSpendUsd;
      const before = spent();
      await until(() => lane()?.keepWarmStoppedReason === "max_pings", "both pings");
      const [turn] = turns();
      const [ping] = pings();
      const { stream: _stream, ...expected } = turn.json;
      assert.deepEqual(ping.json, { ...expected, max_tokens: 1 });
      assert.equal(ping.headers["x-api-key"], API_KEY);
      assert.ok(spent() > before);
      assert.equal(loadState().totals.requests, 1);
      flushStateSync();
      assert.equal((logs.join("\n") + fs.readFileSync(statePath, "utf8")).includes(API_KEY), false);
    });
  }

  it("charges a ping that was cancelled or answered without usage", async () => {
    await start({ keepWarm: { enabled: true } });
    reply = (entry) => (isPing(entry) ? { hang: true } : ok());
    await send(body(), api());
    const before = loadState().totals.paidSpendUsd;
    await until(() => pings().length === 1, "the ping");
    proxy.keepWarm.shutdown();
    // 10 uncached tokens, 5100 cached ones and 1 output token.
    assert.ok(loadState().totals.paidSpendUsd > before);
    assert.equal(loadState().totals.requests, 1);
  });

  it("does not charge a ping the provider refused", async () => {
    await start({ keepWarm: { enabled: true } });
    reply = (entry) => (isPing(entry) ? { status: 429 } : ok());
    await send(body(), api());
    const before = loadState().totals.paidSpendUsd;
    await until(() => lane()?.keepWarmStoppedReason, "the stop");
    assert.equal(loadState().totals.paidSpendUsd, before);
  });

  it("does not start a ping that would pass the budget", async () => {
    await start({ keepWarm: { enabled: true, intervalMs: 150 } });
    await send(body(), api());
    proxyConfig.profiles = { auto: { ...proxyConfig.profiles.auto, dailyBudgetUsd: loadState().totals.paidSpendUsd + 1e-6 } };
    await until(() => lane()?.keepWarmStoppedReason, "the stop");
    assert.deepEqual([pings().length, lane().keepWarmStoppedReason], [0, "budget"]);
  });

  for (const [name, edit, reason] of [
    ["the budget is lowered", (config) => { config.profiles = { auto: { ...config.profiles.auto, dailyBudgetUsd: 0 } }; }, "budget"],
    ["the profile becomes free-only", (config) => { config.profiles = { auto: { ...config.profiles.auto, routingMode: "free-only" } }; }, "free_only"],
    ["the provider address changes", (config) => { config.providers = [{ ...config.providers[0], baseUrl: "http://127.0.0.1:1/v1" }]; }, "provider_changed"],
  ]) {
    it(`stops pinging when ${name}`, async () => {
      await start({ keepWarm: { enabled: true, intervalMs: 150 } });
      await send(body(), api());
      edit(proxyConfig);
      await until(() => lane()?.keepWarmStoppedReason, "the stop");
      assert.deepEqual([pings().length, lane().keepWarmStoppedReason], [0, reason]);
    });
  }

  it("waits while a paid request is in flight", async () => {
    await start({ keepWarm: { enabled: true } });
    await send(body(), api());
    const release = reserveBudget("default", "auto");
    await sleep(INTERVAL * 4);
    assert.deepEqual([pings().length, proxy.keepWarm.pending], [0, 1]);
    release();
    await until(() => pings().length >= 1, "the ping");
  });

  it("stops pinging once the daily budget is spent", async () => {
    await start({ keepWarm: { enabled: true }, profile: { dailyBudgetUsd: 0.01 } });
    await send(body(), api());
    await until(() => lane()?.keepWarmStoppedReason, "the stop");
    assert.deepEqual([pings().length, lane().keepWarmStoppedReason], [0, "budget"]);
  });
});

describe("keep-warm limits", () => {
  it("bounds how many requests are held", () => {
    const keepWarm = createKeepWarm({ getSettings: () => ({ ...DEFAULT_SETTINGS.cacheKeepWarm, enabled: true }), log: () => {} });
    const sent = body();
    for (let i = 0; i < 40; i += 1) {
      const turn = keepWarm.begin({ mode: "api", headers: api(`s${i}`), body: sent });
      turn.done(usage(0, 5000), { url: "http://127.0.0.1:1/v1/messages", headers: {}, body: sent, payload: sent });
    }
    assert.equal(keepWarm.pending, 16);
    keepWarm.shutdown();
    assert.equal(keepWarm.pending, 0);
    assert.equal(keepWarm.begin({ mode: "api", headers: api(), body: sent }), null);
  });
});
