import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { resetAffinity } from "../src/affinity.js";
import { classifyTraffic, offloadSkipReason, resetAuxOffload } from "../src/aux-offload.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, normalizeAuxOffload, validateConfig } from "../src/config.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

const HINT = (requestClass, agentType, agentId) => ({
  "x-claude-code-session-id": "sess-1",
  ...(requestClass ? { "x-claude-code-request-class": requestClass } : {}),
  ...(agentType ? { "x-claude-code-agent-type": agentType } : {}),
  ...(agentId ? { "x-claude-code-agent-id": agentId } : {}),
});
const EXPLORE = HINT("subagent", "Explore", "agent-1");

describe("aux offload classification", () => {
  const of = (headers) => {
    const { source, kind } = classifyTraffic(headers);
    return `${source}:${kind}`;
  };

  it("reads Claude Code hint headers first", () => {
    assert.equal(of(EXPLORE), "claude-hint:explorer");
    assert.equal(of(HINT("workflow", "Explore", "a")), "claude-hint:explorer");
    assert.equal(of(HINT("", "Explore", "a")), "claude-hint:explorer");
    assert.equal(of(HINT("auxiliary")), "claude-hint:auxiliary");
    assert.equal(of(HINT("compaction")), "claude-hint:compaction");
    assert.equal(of(HINT("main")), "claude-hint:main");
    assert.equal(of(HINT("something-new")), "claude-hint:main");
    for (const type of ["Plan", "general-purpose", "custom", "teammate"]) assert.equal(of(HINT("subagent", type, "a")), "claude-hint:worker");
    assert.equal(of(HINT("subagent", "", "a")), "claude-hint:worker");
    assert.equal(of(HINT("subagent", "fork", "a")), "claude-hint:fork");
    assert.equal(of(HINT("auxiliary", "fork", "a")), "claude-hint:fork");
    // Lower sources cannot overrule a hint.
    assert.equal(of({ ...HINT("main"), "x-openai-subagent": "review", "x-stingyroute-role": "explorer" }), "claude-hint:main");
  });

  it("separates agent lanes by id when there are no hints, without calling them read-only", () => {
    assert.equal(of({ "x-claude-code-agent-id": "a" }), "claude-agent-id:worker");
    assert.equal(of({ "x-claude-code-parent-agent-id": "p" }), "claude-agent-id:worker");
    assert.equal(of({ "x-claude-code-agent-id": "a", "x-openai-subagent": "review", "x-stingyroute-role": "explorer" }), "claude-agent-id:worker");
    assert.equal(of({ "x-claude-code-session-id": "s" }), "none:main");
  });

  it("then reads the Codex subagent header", () => {
    assert.equal(of({ "x-openai-subagent": "review" }), "codex:explorer");
    assert.equal(of({ "x-openai-subagent": "compact" }), "codex:compaction");
    assert.equal(of({ "x-openai-subagent": "memory_consolidation" }), "codex:auxiliary");
    assert.equal(of({ "x-openai-subagent": "collab_spawn" }), "codex:worker");
    assert.equal(of({ "x-openai-subagent": "my-label", "x-stingyroute-role": "explorer" }), "codex:worker");
    assert.equal(of({ "x-openai-subagent": "constructor" }), "codex:worker");
  });

  it("falls back to the StingyRoute headers", () => {
    assert.equal(of({ "x-stingyroute-role": "explorer" }), "stingyroute:explorer");
    assert.equal(of({ "x-stingyroute-role": "Reviewer" }), "stingyroute:explorer");
    assert.equal(of({ "x-stingyroute-role": "summarizer" }), "stingyroute:auxiliary");
    assert.equal(of({ "x-stingyroute-role": "writer" }), "stingyroute:worker");
    assert.equal(of({ "x-stingyroute-agent": "bot-7" }), "stingyroute:worker");
    assert.equal(classifyTraffic({ "x-stingyroute-agent": "bot-7" }).agentId, "bot-7");
    assert.equal(of({}), "none:main");
  });

  it("names each skip rule", () => {
    assert.equal(offloadSkipReason({ safeguards: {} }), "safeguards");
    assert.equal(offloadSkipReason({ safeguards: null }), "safeguards");
    assert.equal(offloadSkipReason({ metadata: { user_id: JSON.stringify({ session_id: "s", fallback_check: 1 }) } }), "fallback_check");
    assert.equal(offloadSkipReason({ metadata: { user_id: '{"fallback_check" : 1}' } }), "fallback_check");
    assert.equal(offloadSkipReason({ metadata: { user_id: '{"fallback_check":0}' } }), "");
    assert.equal(offloadSkipReason({ metadata: { user_id: '{"fallback_check":10}' } }), "");
    assert.equal(offloadSkipReason({}, { "x-claude-code-agent-type": "fork" }), "fork");
    assert.equal(offloadSkipReason({ messages: [] }, EXPLORE), "");
  });
});

describe("aux offload settings", () => {
  const raw = (auxOffload) => ({
    settings: { auxOffload },
    profiles: { auto: { waterfall: ["p"] } },
    providers: [{ id: "p", dialect: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", isFree: true }],
  });

  it("is off by default and fills the rest", () => {
    assert.equal(DEFAULT_SETTINGS.auxOffload.enabled, false);
    assert.deepEqual(validateConfig(raw(undefined)).settings.auxOffload, { enabled: false, target: "free", explorer: true, auxiliary: true, compaction: false });
    assert.equal(validateConfig(raw({ enabled: true })).settings.auxOffload.target, "free");
  });

  it("rejects wrong types and an unknown target", () => {
    assert.throws(() => normalizeAuxOffload([]), /must be an object/);
    assert.throws(() => normalizeAuxOffload({ enabled: "yes" }), /enabled must be a boolean/);
    assert.throws(() => normalizeAuxOffload({ target: " " }), /target must name a profile/);
    assert.throws(() => validateConfig(raw({ enabled: true, target: "nope" })), /unknown profile nope/);
  });

  it("merges a dashboard edit over the live values", () => {
    const live = { ...validateConfig(raw({ enabled: true, compaction: true })), runtime: { dailyBudgetDefault: 1 } };
    const merged = mergeEditableConfig(live, { settings: { auxOffload: { explorer: false } } });
    assert.deepEqual(merged.settings.auxOffload, { enabled: true, target: "free", explorer: false, auxiliary: true, compaction: true });
  });
});

describe("aux offload routing", () => {
  let home;
  let upstream;
  let upstreamPort;
  let proxy;
  let base;
  let config;
  let seen;
  let failing;
  let delayMs;
  const envBefore = {};

  const answer = (req, res, body) => {
    const model = body.model;
    if (req.url.startsWith("/backend-api/codex")) {
      res.writeHead(200, { "content-type": "application/json", "x-codex-turn-state": "state-from-server" });
      return res.end(JSON.stringify({ id: "r", output: [] }));
    }
    if (failing.has(model)) {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "boom" } }));
    }
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.01 } }));
  };

  const provider = (id, model, isFree, extra = {}) => ({
    id,
    dialect: "openai",
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKeyEnv: "AUX_MOCK_KEY",
    model,
    modelPrefixes: [],
    isFree,
    local: false,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: true,
    supportsSystemRole: true,
    enabled: true,
    inputCostPer1M: isFree ? 0 : 1,
    outputCostPer1M: isFree ? 0 : 1,
    resetUtcHour: 0,
    ...extra,
  });

  const profile = (waterfall, extra = {}) => ({ compression: "off", outputStyle: "off", dailyBudgetUsd: 5, routingMode: "free-first", waterfall, ...extra });

  before(async () => {
    envBefore.home = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-aux-"));
    process.env.STINGYROUTE_HOME = home;
    process.env.AUX_MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    upstream = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        seen.push({ url: req.url, headers: req.headers, model: body.model, raw });
        setTimeout(() => answer(req, res, body), delayMs);
      });
    });
    upstreamPort = await listen(upstream);
  });

  after(async () => {
    await close(upstream);
    if (envBefore.home === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = envBefore.home;
    delete process.env.AUX_MOCK_KEY;
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    seen = [];
    failing = new Set();
    delayMs = 0;
    resetMemoryForTests();
    resetAffinity();
    resetAuxOffload();
    for (const file of ["state.json", "offload-lanes.json"]) fs.rmSync(path.join(home, file), { force: true });
    config = {
      settings: {
        loopThreshold: 99,
        historyTruncation: "off",
        requestTimeoutMs: 3000,
        passthroughRouting: true,
        unknownModelBehavior: "error",
        auxOffload: { enabled: true, target: "cheap", explorer: true, auxiliary: true, compaction: false },
      },
      profiles: {
        auto: profile(["main"]),
        cheap: profile(["cheap-a", "cheap-b"], { routingMode: "free-only" }),
      },
      providers: [
        provider("main", "main-model", false),
        provider("cheap-a", "cheap-a-model", true),
        provider("cheap-b", "cheap-b-model", true),
        provider("cheap-paid", "cheap-paid-model", false),
      ],
      runtime: {
        host: "127.0.0.1",
        port: 0,
        proxyApiKey: "",
        tunnel: false,
        maxBodyBytes: 1e6,
        blobSpilloverDir: path.join(home, "blobs"),
        dailyBudgetDefault: 5,
        anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}`,
        codexPassthroughUrl: `http://127.0.0.1:${upstreamPort}`,
      },
    };
    proxy = createProxyServer(config);
    base = `http://127.0.0.1:${await listen(proxy)}`;
  });

  afterEach(async () => {
    proxy.closeAllConnections();
    await close(proxy);
  });

  const post = async (route, body, headers = {}) => {
    const res = await fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  };
  const user = (content) => ({ role: "user", content });
  const later = [user("look"), { role: "assistant", content: "ok" }, user("more")];
  const chat = (headers, extra = {}) => post("/v1/chat/completions", { model: "auto", messages: [user("look")], ...extra }, headers);
  const claude = (headers, extra = {}) => post("/v1/messages", { model: "auto", max_tokens: 50, messages: [user("look")], ...extra }, headers);
  const responses = (headers, extra = {}) => post("/v1/responses", { model: "auto", input: [{ role: "user", content: "look" }], ...extra }, headers);
  const models = () => seen.map((call) => call.model);
  const setAux = (values) => Object.assign(config.settings.auxOffload, values);

  describe("by classification source", () => {
    it("does nothing while switched off", async () => {
      setAux({ enabled: false });
      await claude(EXPLORE);
      await chat({ "x-stingyroute-role": "explorer" });
      assert.deepEqual(models(), ["main-model", "main-model"]);
      assert.equal(fs.existsSync(path.join(home, "offload-lanes.json")), false);
    });

    it("offloads a hinted Explore subagent and keeps the main turn on its model", async () => {
      const main = await claude(HINT("main"));
      const sub = await claude(EXPLORE);
      await claude(HINT("main"), { messages: later });
      assert.equal(main.status, 200);
      assert.equal(sub.status, 200);
      assert.equal(JSON.parse(sub.text).model, "auto");
      assert.deepEqual(models(), ["main-model", "cheap-a-model", "main-model"]);
    });

    it("offloads hinted auxiliary calls and leaves other subagents alone", async () => {
      await claude(HINT("auxiliary"));
      await claude(HINT("subagent", "general-purpose", "agent-2"));
      await claude(HINT("subagent", "Plan", "agent-3"));
      assert.deepEqual(models(), ["cheap-a-model", "main-model", "main-model"]);
    });

    it("offloads compaction only when asked", async () => {
      await claude(HINT("compaction"));
      setAux({ compaction: true });
      await claude(HINT("compaction"));
      assert.deepEqual(models(), ["main-model", "cheap-a-model"]);
    });

    it("honors the explorer and auxiliary switches", async () => {
      setAux({ explorer: false, auxiliary: false });
      await claude(EXPLORE);
      await claude(HINT("auxiliary"));
      assert.deepEqual(models(), ["main-model", "main-model"]);
    });

    it("never offloads a lane known only by its agent id", async () => {
      await claude({ "x-claude-code-agent-id": "agent-1", "x-stingyroute-role": "explorer" });
      await claude({ "x-claude-code-agent-id": "agent-1", "x-claude-code-parent-agent-id": "agent-0" });
      assert.deepEqual(models(), ["main-model", "main-model"]);
    });

    it("offloads Codex review and memory lanes, not spawned agents", async () => {
      const review = await responses({ "x-openai-subagent": "review" });
      await responses({ "x-openai-subagent": "memory_consolidation" });
      await responses({ "x-openai-subagent": "compact" });
      await responses({ "x-openai-subagent": "collab_spawn" });
      assert.equal(review.status, 200);
      assert.deepEqual(models(), ["cheap-a-model", "cheap-a-model", "main-model", "main-model"]);
    });

    it("offloads Codex compaction when asked, even though it carries history", async () => {
      setAux({ compaction: true });
      await responses({ "x-openai-subagent": "compact" }, { input: [{ role: "user", content: "look" }, { role: "assistant", content: "ok" }, { role: "user", content: "sum up" }] });
      assert.deepEqual(models(), ["cheap-a-model"]);
    });

    it("offloads generic roles and never forwards x-stingyroute headers", async () => {
      await chat({ "x-stingyroute-role": "explorer", "x-stingyroute-agent": "bot-1" });
      await chat({ "x-stingyroute-role": "reviewer" }, { messages: [user("review")] });
      await chat({ "x-stingyroute-role": "summarizer" }, { messages: [user("sum")] });
      await chat({ "x-stingyroute-agent": "bot-2" });
      assert.deepEqual(models(), ["cheap-a-model", "cheap-a-model", "cheap-a-model", "main-model"]);
      for (const call of seen) assert.deepEqual(Object.keys(call.headers).filter((name) => name.startsWith("x-stingy")), []);
    });

    it("offloads streamed replies too", async () => {
      const res = await claude(EXPLORE, { stream: true });
      assert.equal(res.status, 200);
      assert.match(res.text, /message_stop/);
      assert.deepEqual(models(), ["cheap-a-model"]);
    });
  });

  describe("skip rules", () => {
    const skips = [
      ["safeguards", {}, { safeguards: { mode: "auto" } }],
      ["fallback_check", {}, { metadata: { user_id: '{"session_id":"s","fallback_check":1}' } }],
    ];
    for (const [name, headers, extra] of skips) {
      // Auto mode answers these itself: natively at Anthropic, or with a 400 when no Anthropic key route exists.
      // Either way the request never reaches the cheap lane, and the lane remembers it.
      it(`never offloads a request with ${name}, for explorers and auxiliary calls`, async () => {
        const explorer = await claude({ ...EXPLORE, ...headers }, extra);
        const auxiliary = await claude({ ...HINT("auxiliary"), ...headers }, extra);
        assert.deepEqual([explorer.status, auxiliary.status], [400, 400]);
        assert.deepEqual(models(), []);
      });

      it(`keeps a lane native once ${name} has been seen on it`, async () => {
        const guarded = await claude(EXPLORE, extra);
        assert.equal(guarded.status, 400);
        await claude(EXPLORE);
        assert.deepEqual(models(), ["main-model"]);
      });

      it(`takes an offloaded lane off the cheap model for good after ${name}`, async () => {
        await claude(EXPLORE);
        const guarded = await claude(EXPLORE, { ...extra, messages: later });
        assert.equal(guarded.status, 400);
        await claude(EXPLORE, { messages: later });
        assert.deepEqual(models(), ["cheap-a-model", "main-model"]);
      });
    }

    it("never offloads a fork", async () => {
      await claude(HINT("subagent", "fork", "agent-f"));
      await claude(HINT("auxiliary", "fork", "agent-f"));
      assert.deepEqual(models(), ["main-model", "main-model"]);
    });

    it("leaves a lane that already has replies on its model", async () => {
      await claude(EXPLORE, { messages: later });
      await claude(EXPLORE);
      assert.deepEqual(models(), ["main-model", "main-model"]);
    });
  });

  describe("lane pinning", () => {
    it("uses waterfall order for the first request, then holds that provider", async () => {
      failing.add("cheap-a-model");
      await claude(EXPLORE);
      failing.clear();
      await claude(EXPLORE, { messages: later });
      assert.deepEqual(models(), ["cheap-a-model", "cheap-b-model", "cheap-b-model"]);
    });

    it("returns the error when the pinned provider fails, instead of switching", async () => {
      await claude(EXPLORE);
      failing.add("cheap-a-model");
      const res = await claude(EXPLORE, { messages: later });
      assert.equal(res.status, 500);
      assert.deepEqual(models(), ["cheap-a-model", "cheap-a-model"]);
    });

    it("stays native for life when the first offload attempt fails", async () => {
      failing.add("cheap-a-model").add("cheap-b-model");
      const first = await claude(EXPLORE);
      failing.clear();
      await claude(EXPLORE, { messages: [user("other")] });
      assert.equal(first.status, 200);
      assert.deepEqual(models(), ["cheap-a-model", "cheap-b-model", "main-model", "main-model"]);
    });

    it("gives each agent its own pin", async () => {
      await claude(EXPLORE);
      failing.add("cheap-a-model");
      await claude(HINT("subagent", "Explore", "agent-2"));
      failing.clear();
      await claude(EXPLORE);
      await claude(HINT("subagent", "Explore", "agent-2"));
      assert.deepEqual(models().slice(-2), ["cheap-a-model", "cheap-b-model"]);
    });

    it("keeps the pin through a restart and a provider model edit", async () => {
      await claude(EXPLORE);
      resetAuxOffload();
      config.providers[1].model = "cheap-a-edited";
      await claude(EXPLORE, { messages: later });
      assert.deepEqual(models(), ["cheap-a-model", "cheap-a-model"]);
      const saved = fs.readFileSync(path.join(home, "offload-lanes.json"), "utf8");
      assert.doesNotMatch(saved, /look|sess-1|agent-1/);
    });

    it("releases the lane to its own route when the pinned provider is removed", async () => {
      await claude(EXPLORE);
      config.providers[1].enabled = false;
      await claude(EXPLORE, { messages: later });
      config.providers[1].enabled = true;
      await claude(EXPLORE, { messages: later });
      assert.deepEqual(models(), ["cheap-a-model", "main-model", "main-model"]);
    });

    it("picks one provider for parallel first requests", async () => {
      delayMs = 30;
      failing.add("cheap-a-model");
      await Promise.all([claude(EXPLORE), claude(EXPLORE)]);
      assert.deepEqual(models(), ["cheap-a-model", "cheap-b-model", "cheap-b-model"]);
    });
  });

  describe("limits", () => {
    const paidTarget = (extra) => {
      config.profiles.cheap = profile(["cheap-paid"], extra);
    };

    it("respects the target's daily budget", async () => {
      paidTarget({ dailyBudgetUsd: 0 });
      await claude(EXPLORE);
      assert.deepEqual(models(), ["main-model"]);
    });

    it("offloads to a cheap paid provider within budget", async () => {
      paidTarget();
      await claude(EXPLORE);
      assert.deepEqual(models(), ["cheap-paid-model"]);
    });

    it("spends nothing on the target once the original profile's cap is used up", async () => {
      config.profiles.auto.dailyBudgetUsd = 0.005;
      await chat({});
      config.profiles.cheap = profile(["cheap-paid", "cheap-a"]);
      await claude(EXPLORE);
      assert.deepEqual(models(), ["main-model", "cheap-a-model"]);
    });

    it("keeps a free-only request off paid providers", async () => {
      paidTarget();
      config.profiles.auto = profile(["cheap-b", "main"]);
      await claude({ ...EXPLORE, "x-stingy-free-only": "1" });
      assert.deepEqual(models(), ["cheap-b-model"]);
    });

    it("does not move a paid-only request to a free tier", async () => {
      config.profiles.auto = profile(["main"], { routingMode: "paid-only" });
      await claude(EXPLORE);
      assert.deepEqual(models(), ["main-model"]);
    });

    it("carries excludeTrainingFree over to the target", async () => {
      config.profiles.auto.excludeTrainingFree = true;
      config.providers[1].mayLogOrTrain = true;
      await claude(EXPLORE);
      assert.deepEqual(models(), ["cheap-b-model"]);
    });
  });

  describe("subscription passthrough", () => {
    beforeEach(() => {
      config.settings.subscriptionPassthrough = { claude: true, codex: true, cacheSafeOnly: true, offloadHints: { enabled: false, classes: [], agentTypes: [], targetModel: "auto" } };
    });

    it("sends a subscription Explore turn to Anthropic byte for byte", async () => {
      const body = { model: "claude-x", max_tokens: 5, messages: [user("look")] };
      await post("/v1/messages?beta=true", body, { ...EXPLORE, authorization: "Bearer sk-ant-oat01-test", "anthropic-beta": "oauth-2025-04-20" });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].raw, JSON.stringify(body));
      assert.equal(seen[0].headers["x-claude-code-agent-type"], "Explore");
    });

    it("keeps x-codex-turn-state unchanged both ways and strips x-stingyroute headers", async () => {
      const body = { model: "gpt-x", input: [{ role: "user", content: "look" }] };
      const res = await post("/v1/responses", body, {
        authorization: "Bearer opaque-chatgpt-token",
        "chatgpt-account-id": "acct",
        "x-openai-subagent": "review",
        "x-codex-turn-state": "state-from-client",
        "x-stingyroute-role": "explorer",
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].raw, JSON.stringify(body));
      assert.equal(seen[0].headers["x-codex-turn-state"], "state-from-client");
      assert.equal(seen[0].headers["x-stingyroute-role"], undefined);
      assert.equal(res.headers.get("x-codex-turn-state"), "state-from-server");
    });
  });
});
