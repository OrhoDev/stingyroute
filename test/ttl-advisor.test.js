import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { classifyLane, createTtlAdvisor, noteResponsesRequest, openAiRetentionStats, resetOpenAiRetention, upgradeStablePrefix } from "../src/ttl-advisor.js";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const MIN = 60_000;
const lanesFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/phase3/m/lanes.json", import.meta.url), "utf8"));
const HEADERS = { main: {}, subagent: { "x-claude-code-agent-id": "a1" }, scheduled: { "x-stingyroute-role": "heartbeat" } };

const request = (extra = {}) => ({
  model: "claude-sonnet-5-6",
  tools: [{ name: "Read", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
  system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }],
  ...extra,
});
const usage = (read, write, hour = false) => ({
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  cache_creation: { ephemeral_5m_input_tokens: hour ? 0 : write, ephemeral_1h_input_tokens: hour ? write : 0 },
});
const ttls = (body) => [body.tools[0].cache_control.ttl, body.system[0].cache_control.ttl, body.messages[0].content[0].cache_control.ttl];

// One lane driven through the advisor. Returns what was sent for the turn.
function driver({ apply = true, headers = {}, identity = {} } = {}) {
  let clock = 1_000_000;
  const advisor = createTtlAdvisor({ now: () => clock, env: apply ? { STINGYROUTE_TTL_APPLY: "1" } : {}, log: () => {} });
  const turn = (gapMin, { body = request(), reply = usage(5000, 100) } = {}) => {
    clock += gapMin * MIN;
    const handle = advisor.begin({ key: "k", mode: "api", headers, body, identity: { session: "s", agentId: headers["x-claude-code-agent-id"] || "", ...identity } });
    const sent = handle.apply(body);
    handle.done(reply, sent);
    return { sent, cold: handle.cold, handle };
  };
  return { advisor, turn };
}

describe("TTL advice", () => {
  it("classifies every bench fixture lane as expected", () => {
    const distribution = {};
    for (const lane of lanesFixture) {
      const { advisor, turn } = driver({ apply: false, headers: HEADERS[lane.kind] });
      turn(0);
      for (const gap of lane.gapsMin) turn(gap);
      const [row] = advisor.stats().lanes;
      assert.deepEqual({ ttl: row.advice, reason: row.reason }, lane.expect, lane.name);
      distribution[row.advice] = (distribution[row.advice] || 0) + 1;
    }
    assert.deepEqual(distribution, { "5m": 6, "1h": 3 });
  });

  it("treats exactly 5 and 60 minutes as inside their ranges", () => {
    const gap = (ms) => [{ ms, prompt: true }, { ms, prompt: true }];
    assert.equal(classifyLane(gap(5 * MIN)).reason, "under_5m");
    assert.equal(classifyLane(gap(5 * MIN + 1)).ttl, "1h");
    assert.equal(classifyLane(gap(60 * MIN)).ttl, "1h");
    assert.equal(classifyLane(gap(60 * MIN + 1)).reason, "over_60m");
  });

  it("uses the wake interval of a scheduled lane, not the gaps between its tool rounds", () => {
    const gaps = [{ ms: 30 * MIN, prompt: true }, { ms: 1000, prompt: false }];
    assert.deepEqual(classifyLane(gaps, { scheduled: true }), { ttl: "1h", reason: "scheduled_5_to_60m" });
  });
});

describe("applying TTLs", () => {
  it("is off unless opted in", () => {
    const { turn } = driver({ apply: false });
    turn(0);
    turn(10);
    const body = request();
    assert.equal(turn(10, { body }).sent, body);
  });

  it("never upgrades 5m to 1h on a warm hit, and upgrades on the next cold write", () => {
    const { advisor, turn } = driver();
    turn(0);
    turn(10);
    // The second long gap arrives: this request is itself the cold write.
    assert.deepEqual(ttls(turn(10).sent), ["1h", "1h", undefined]);
    assert.equal(advisor.stats().lanes[0].held, "1h");

    const warm = driver();
    warm.turn(0);
    warm.turn(10);
    // Held 5m since the last cold write. Warm turns stay 5m however the history now reads.
    for (const gap of [1, 1, 1]) assert.deepEqual(ttls(warm.turn(gap).sent), [undefined, undefined, undefined]);
  });

  it("holds 1h across warm turns until the next cold start", () => {
    const { turn } = driver();
    turn(0);
    turn(10);
    turn(10, { reply: usage(0, 5000, true) });
    // 30 minutes is past a 5m entry but inside the 1h one, so this is still a warm hit.
    const next = turn(30, { reply: usage(5000, 100, true) });
    assert.equal(next.cold, false);
    assert.equal(ttls(next.sent)[1], "1h");
  });

  it("leaves safeguards, fallback_check and client 1h markers alone", () => {
    const { turn } = driver();
    turn(0);
    turn(10);
    for (const extra of [{ safeguards: {} }, { metadata: { user_id: '{"fallback_check":1}' } }]) {
      const body = request(extra);
      assert.equal(turn(10, { body }).sent, body);
    }
    const hour = { type: "ephemeral", ttl: "1h" };
    const body = request({ tools: [{ name: "Read", cache_control: hour }], system: [{ type: "text", text: "s", cache_control: hour }] });
    assert.equal(upgradeStablePrefix(body), body);
  });

  it("stops upgrading a lane whose 1h request was rejected", () => {
    const { turn } = driver();
    turn(0);
    turn(10);
    turn(10).handle.failed(400);
    assert.deepEqual(ttls(turn(90).sent), [undefined, undefined, undefined]);
  });

  it("bounds its lane store", () => {
    const advisor = createTtlAdvisor({ env: {}, log: () => {} });
    for (let i = 0; i < 600; i += 1) advisor.begin({ key: `k${i}`, mode: "api", body: request(), identity: { session: `s${i}` } }).done(usage(0, 10), request());
    assert.equal(Object.values(advisor.stats().distribution).reduce((a, b) => a + b, 0), 500);
  });
});

describe("cold resume report", () => {
  it("prices the rewrite as write minus read and suggests compacting", () => {
    const { advisor, turn } = driver({ apply: false });
    turn(0, { reply: usage(0, 200_000) });
    turn(90, { body: request({ model: "claude-sonnet-5-6" }), reply: usage(0, 200_000) });
    const stats = advisor.stats();
    assert.equal(stats.coldResumes, 1);
    const [report] = stats.recentColdResumes;
    assert.equal(report.rewrittenTokens, 200_000);
    assert.ok(Math.abs(report.extraUsd - (200_000 * (2.5 - 0.1)) / 1e6) < 1e-9);
    assert.equal(report.priceBasis, "model");
    assert.match(report.note, /\/compact/);
  });

  it("says nothing after a warm turn or a model change", () => {
    const { advisor, turn } = driver({ apply: false });
    turn(0, { reply: usage(0, 50_000) });
    turn(1, { reply: usage(0, 50_000) });
    turn(90, { body: request({ model: "claude-opus-5-6" }), reply: usage(0, 50_000) });
    assert.equal(advisor.stats().coldResumes, 0);
  });
});

describe("OpenAI retention guard", () => {
  const shared = "x".repeat(8000);
  const body = (extra = {}) => ({ model: "gpt-6.2-sol", instructions: shared, input: [{ role: "user", content: "hi" }], ...extra });
  const HOUR = 60 * MIN;

  it("advises 12h only for a prefix shared across sessions and reused across long gaps", () => {
    resetOpenAiRetention();
    for (let i = 0; i < 4; i += 1) noteResponsesRequest(body(), { session_id: "only" }, 1 + i * HOUR);
    assert.deepEqual(openAiRetentionStats().advice, []);
    noteResponsesRequest(body(), { session_id: "other" }, 1 + 4 * HOUR);
    const [advice] = openAiRetentionStats().advice;
    assert.equal(advice.sessions, 2);
    assert.match(advice.note, /breakpoint/);
  });

  it("ignores gaps outside 30 minutes to 12 hours", () => {
    resetOpenAiRetention();
    [0, 1, 2, 20 * HOUR, 40 * HOUR].forEach((at, i) => noteResponsesRequest(body(), { session_id: `s${i}` }, 1 + at));
    assert.deepEqual(openAiRetentionStats().advice, []);
  });

  it("warns about a 12h upgrade and changes nothing", () => {
    resetOpenAiRetention();
    const first = body({ prompt_cache_key: "mine" });
    const upgrade = body({ prompt_cache_key: "mine", prompt_cache_options: { ttl: "12h" } });
    const before = JSON.stringify([first, upgrade]);
    noteResponsesRequest(first, {}, 1);
    noteResponsesRequest(upgrade, {}, 2);
    noteResponsesRequest(upgrade, {}, 3);
    const { warnings } = openAiRetentionStats();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].note, /no credit/);
    assert.equal(JSON.stringify([first, upgrade]), before);
  });
});

describe("through the proxy", () => {
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  let cleanup = async () => {};
  afterEach(async () => {
    delete process.env.STINGYROUTE_TTL_APPLY;
    await cleanup();
  });

  // With keep-warm on, the adaptive TTL owns the markers once it takes effect (all of them). Otherwise the advisor does
  // (tools and system only).
  for (const [subscription, expected] of [[false, ["1h", "1h", undefined]], [true, ["1h", "1h", "1h"]]]) {
    it(`upgrades on the cold write with one owner of the markers (keep-warm ${subscription ? "on" : "off"})`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-ttl-"));
      resetMemoryForTests();
      setStatePath(path.join(dir, "state.json"));
      const seen = [];
      const upstream = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
          seen.push({ raw, beta: req.headers["anthropic-beta"] });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "m", type: "message", content: [], usage: usage(0, 6000) }));
        });
      });
      let clock = 1_000_000;
      const proxy = createProxyServer({
        settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true }, cacheKeepWarm: { ...DEFAULT_SETTINGS.cacheKeepWarm, subscription, maxPings: 0 } },
        profiles: { auto: { compression: "off", outputStyle: "off", waterfall: [] } },
        providers: [],
        runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: `http://127.0.0.1:${await listen(upstream)}`, keepWarmClock: { now: () => clock } },
      });
      const origin = `http://127.0.0.1:${await listen(proxy)}`;
      const originalLog = console.log;
      console.log = () => {};
      cleanup = async () => {
        console.log = originalLog;
        await Promise.all([close(proxy), close(upstream)]);
        fs.rmSync(dir, { recursive: true, force: true });
      };
      process.env.STINGYROUTE_TTL_APPLY = "1";

      const sent = [];
      for (const gap of [0, 10, 10, 1]) {
        clock += gap * MIN;
        const text = JSON.stringify(request({ max_tokens: 64 }));
        sent.push(text);
        const response = await fetch(`${origin}/v1/messages`, {
          method: "POST",
          headers: { authorization: "Bearer oauth-token", "anthropic-beta": "oauth-2025-04-20,extended-cache-ttl-2025-04-11", "x-claude-code-session-id": "s1", "content-type": "application/json" },
          body: text,
        });
        await response.text();
      }
      assert.deepEqual(seen.slice(0, 2).map((entry) => entry.raw), sent.slice(0, 2));
      for (const entry of seen.slice(2)) assert.deepEqual(ttls(JSON.parse(entry.raw)), expected);
      assert.ok(seen.every((entry) => entry.beta === "oauth-2025-04-20,extended-cache-ttl-2025-04-11"));
      const stats = await (await fetch(`${origin}/api/stats`)).json();
      assert.equal(stats.keepWarm.ttlAdvisor.lanes[0].advice, "1h");
      assert.equal(stats.keepWarm.ttlAdvisor.applying, true);
    });
  }
});
