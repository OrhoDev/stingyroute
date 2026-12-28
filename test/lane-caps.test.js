import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { resetAffinity } from "../src/affinity.js";
import { classifyTraffic, resetAuxOffload } from "../src/aux-offload.js";
import { applyLaneCaps, clientEffort, lowerEffort, takesEffort } from "../src/lane-caps.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, normalizeLaneCaps, validateConfig } from "../src/config.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

const HINT = (requestClass, agentType, agentId) => ({
  "x-claude-code-session-id": "sess-1",
  "x-claude-code-request-class": requestClass,
  ...(agentType ? { "x-claude-code-agent-type": agentType } : {}),
  ...(agentId ? { "x-claude-code-agent-id": agentId } : {}),
});
const EXPLORE = HINT("subagent", "Explore", "agent-1");
const ROLE = (role) => ({ "x-stingyroute-role": role, "x-stingyroute-agent": `${role}-1` });
const CAPS = { effort: "low", maxTokens: 500, asked: null };
const claudeProvider = (model = "claude-sonnet-5-6") => ({ dialect: "anthropic", baseUrl: "https://api.anthropic.com", model });
const openaiProvider = (model = "gpt-6.2", baseUrl = "https://api.openai.com/v1") => ({ dialect: "openai", baseUrl, model });

describe("lane cap values", () => {
  it("reads the client's effort in all three formats", () => {
    assert.equal(clientEffort({ output_config: { effort: "high" } }), "high");
    assert.equal(clientEffort({ reasoning: { effort: "medium" } }), "medium");
    assert.equal(clientEffort({ reasoning_effort: "low" }), "low");
    assert.equal(clientEffort({}), null);
  });

  it("keeps the stricter effort and leaves unknown values to the client", () => {
    assert.equal(lowerEffort(null, "low"), "low");
    assert.equal(lowerEffort("max", "low"), "low");
    assert.equal(lowerEffort("minimal", "low"), "minimal");
    assert.equal(lowerEffort("low", "medium"), "low");
    assert.equal(lowerEffort("turbo", "low"), null);
    assert.equal(lowerEffort("high", null), null);
  });

  it("sends effort only to models that take it", () => {
    for (const model of ["claude-opus-4-5", "claude-opus-5-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-fable-5-2"]) {
      assert.equal(takesEffort(claudeProvider(model)), true, model);
    }
    for (const model of ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-20250514", "claude-3-7-sonnet"]) {
      assert.equal(takesEffort(claudeProvider(model)), false, model);
    }
    assert.equal(takesEffort(openaiProvider("o4-mini")), true);
    assert.equal(takesEffort(openaiProvider("gpt-4.1-mini")), false);
    assert.equal(takesEffort(openaiProvider("gpt-5-chat-latest")), false);
    assert.equal(takesEffort(openaiProvider("gpt-6.2", "https://openrouter.ai/api/v1")), false);
    assert.equal(takesEffort({ ...openaiProvider("local"), supportsReasoningEffort: true }), true);
    assert.equal(takesEffort({ ...openaiProvider(), supportsReasoningEffort: false }), false);
  });

  it("writes nothing without caps", () => {
    const body = { max_tokens: 9000 };
    assert.equal(applyLaneCaps(body, claudeProvider(), {}, null).body, body);
  });

  it("writes each dialect's own field", () => {
    const claude = applyLaneCaps({ max_tokens: 9000 }, claudeProvider(), {}, CAPS);
    assert.equal(claude.body.max_tokens, 500);
    assert.deepEqual(claude.finish({ a: 1 }), { a: 1, output_config: { effort: "low" } });
    // The cap beats the client's own effort, and an operator's extraBody beats the cap.
    assert.deepEqual(claude.finish({ output_config: { effort: "high", format: 1 } }).output_config, { effort: "low", format: 1 });
    const own = { ...claudeProvider(), extraBody: { output_config: { effort: "high" } } };
    assert.equal(applyLaneCaps({}, own, {}, CAPS).finish({ output_config: { effort: "high" } }).output_config.effort, "high");
    assert.equal(applyLaneCaps({}, claudeProvider(), {}, { ...CAPS, asked: "none" }).finish({}).output_config.effort, "low");
    assert.deepEqual(applyLaneCaps({}, openaiProvider(), {}, CAPS).body, { max_completion_tokens: 500, reasoning_effort: "low" });
    assert.deepEqual(applyLaneCaps({ max_tokens: 100 }, openaiProvider("llama", "http://127.0.0.1:1/v1"), {}, CAPS).body, { max_tokens: 100 });
    assert.deepEqual(applyLaneCaps({}, { dialect: "gemini", model: "g", supportsReasoningEffort: true }, {}, CAPS).body, { max_tokens: 500 });
  });

  it("does not cut max_tokens under a thinking budget or raise a stricter profile effort", () => {
    const thinking = { max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 2000 } };
    assert.equal(applyLaneCaps(thinking, claudeProvider(), {}, CAPS).body.max_tokens, 9000);
    assert.equal(applyLaneCaps({}, openaiProvider(), { defaultReasoningEffort: "low" }, { ...CAPS, effort: "medium" }).body.reasoning_effort, "low");
  });

  it("classifies the heartbeat role", () => {
    assert.equal(classifyTraffic({ "x-stingyroute-role": "heartbeat" }).kind, "heartbeat");
  });
});

describe("lane cap settings", () => {
  const raw = (laneCaps, provider = {}) => ({
    settings: { laneCaps },
    profiles: { auto: { waterfall: ["p"] } },
    providers: [{ id: "p", dialect: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m", isFree: true, ...provider }],
  });

  it("is off by default", () => {
    assert.equal(DEFAULT_SETTINGS.laneCaps.enabled, false);
    assert.deepEqual(validateConfig(raw(undefined)).settings.laneCaps, { enabled: false, effort: "low", maxTokens: null, auxiliary: true, explorer: true, heartbeat: true });
  });

  it("rejects wrong values and accepts null", () => {
    assert.equal(normalizeLaneCaps({ effort: null }).effort, null);
    assert.throws(() => normalizeLaneCaps({ effort: "max" }), /effort must be/);
    assert.throws(() => normalizeLaneCaps({ maxTokens: 0 }), /maxTokens must be/);
    assert.throws(() => normalizeLaneCaps({ explorer: "yes" }), /explorer must be a boolean/);
    assert.throws(() => validateConfig(raw({}, { supportsReasoningEffort: "yes" })), /supportsReasoningEffort/);
  });

  it("merges a dashboard edit", () => {
    const live = { ...validateConfig(raw({ enabled: true, maxTokens: 800 })), runtime: { dailyBudgetDefault: 1 } };
    const merged = mergeEditableConfig(live, { settings: { laneCaps: { effort: "medium" } } });
    assert.deepEqual([merged.settings.laneCaps.enabled, merged.settings.laneCaps.effort, merged.settings.laneCaps.maxTokens], [true, "medium", 800]);
  });
});

describe("lane cap routing", () => {
  let home;
  let upstream;
  let upstreamPort;
  let proxy;
  let base;
  let config;
  let seen;
  const envBefore = {};

  before(async () => {
    envBefore.home = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-caps-"));
    process.env.STINGYROUTE_HOME = home;
    process.env.CAPS_MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    upstream = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        seen.push({ url: req.url, body, raw });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url.startsWith("/v1/messages")) {
          return res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
        }
        res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
      });
    });
    upstreamPort = await listen(upstream);
  });

  after(async () => {
    await close(upstream);
    if (envBefore.home === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = envBefore.home;
    delete process.env.CAPS_MOCK_KEY;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const provider = (id, dialect, model, extra = {}) => ({
    id,
    dialect,
    baseUrl: `http://127.0.0.1:${upstreamPort}${dialect === "openai" ? "/v1" : ""}`,
    apiKeyEnv: "CAPS_MOCK_KEY",
    model,
    modelPrefixes: [],
    isFree: true,
    local: false,
    mayLogOrTrain: false,
    supportsTools: true,
    supportsVision: true,
    supportsSystemRole: true,
    enabled: true,
    resetUtcHour: 0,
    ...extra,
  });

  beforeEach(async () => {
    seen = [];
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
        laneCaps: { enabled: true, effort: "low", maxTokens: 500, auxiliary: true, explorer: true, heartbeat: true },
      },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 5, routingMode: "free-first", waterfall: ["oa"] } },
      providers: [
        provider("oa", "openai", "reasoner", { supportsReasoningEffort: true }),
        provider("claude", "anthropic", "claude-sonnet-5-6"),
        provider("old-claude", "anthropic", "claude-sonnet-4-5"),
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
    assert.equal(res.status, 200, text);
  };
  const user = (content) => ({ role: "user", content });
  const later = [user("look"), { role: "assistant", content: "ok" }, user("more")];
  const chat = (headers, extra = {}) => post("/v1/chat/completions", { model: "auto", messages: [user("look")], ...extra }, headers);
  const claude = (headers, extra = {}) => post("/v1/messages", { model: "auto", max_tokens: 4000, messages: [user("look")], ...extra }, headers);
  // [effort, output limit] of each upstream request, in either dialect.
  const sent = () => seen.map(({ body }) => [body.output_config?.effort ?? body.reasoning_effort ?? null, body.max_tokens ?? body.max_completion_tokens ?? null]);
  const setCaps = (values) => Object.assign(config.settings.laneCaps, values);
  const use = (id) => { config.profiles.auto.waterfall = [id]; };
  const CAPPED = ["low", 500];
  const UNTOUCHED = [null, 4000];

  it("changes nothing while switched off", async () => {
    setCaps({ enabled: false });
    await claude(EXPLORE);
    await claude(HINT("auxiliary"), { output_config: { effort: "high" } });
    assert.deepEqual(sent(), [UNTOUCHED, UNTOUCHED]);
    assert.equal(fs.existsSync(path.join(home, "offload-lanes.json")), false);
  });

  it("caps explorer, auxiliary, summarizer and heartbeat lanes", async () => {
    await claude(EXPLORE);
    await claude(HINT("auxiliary"));
    await claude(ROLE("summarizer"));
    await claude(ROLE("heartbeat"));
    await claude(ROLE("reviewer"));
    assert.deepEqual(sent(), [CAPPED, CAPPED, CAPPED, CAPPED, CAPPED]);
  });

  it("honors each lane switch", async () => {
    setCaps({ explorer: false, auxiliary: false, heartbeat: false });
    await claude(EXPLORE);
    await claude(HINT("auxiliary"));
    await claude(ROLE("heartbeat"));
    assert.deepEqual(sent(), [UNTOUCHED, UNTOUCHED, UNTOUCHED]);
  });

  it("caps Codex reviews over /v1/responses and lowers their explicit effort", async () => {
    const body = { model: "auto", input: [{ role: "user", content: "look" }], reasoning: { effort: "high" }, max_output_tokens: 4000 };
    await post("/v1/responses", body, { "x-openai-subagent": "review" });
    await post("/v1/responses", body, { "x-openai-subagent": "compact" });
    await post("/v1/responses", body, { "x-openai-subagent": "collab_spawn" });
    assert.deepEqual(sent(), [CAPPED, ["high", 4000], ["high", 4000]]);
  });

  it("never touches main, worker or compaction lanes", async () => {
    await claude({});
    await claude(HINT("main"));
    await claude(HINT("subagent", "general-purpose", "a2"));
    await claude({ "x-claude-code-agent-id": "a3" });
    await claude(HINT("compaction"));
    await claude(ROLE("writer"));
    assert.deepEqual(sent(), Array(6).fill(UNTOUCHED));
  });

  it("holds the same values on every turn of a lane, through edits and a restart", async () => {
    await claude(EXPLORE);
    setCaps({ effort: "medium", maxTokens: 900 });
    await claude(EXPLORE, { messages: later });
    resetAuxOffload();
    await claude(EXPLORE, { messages: later });
    await claude(HINT("subagent", "Explore", "agent-new"));
    assert.deepEqual(sent(), [CAPPED, CAPPED, CAPPED, ["medium", 900]]);
  });

  it("never starts on a lane that already has replies", async () => {
    setCaps({ enabled: false });
    await claude(EXPLORE);
    setCaps({ enabled: true });
    await claude(EXPLORE, { messages: later });
    await claude(EXPLORE);
    await claude(ROLE("heartbeat"), { messages: later });
    assert.deepEqual(sent(), Array(4).fill(UNTOUCHED));
  });

  it("keeps a client's stricter values", async () => {
    await chat(ROLE("explorer"), { reasoning_effort: "minimal", max_tokens: 100 });
    await chat(ROLE("summarizer"), { reasoning_effort: "xhigh", max_completion_tokens: 50 });
    assert.deepEqual(sent(), [["minimal", 100], ["low", 50]]);
  });

  it("applies only the parts that are configured", async () => {
    setCaps({ maxTokens: null });
    await claude(EXPLORE);
    setCaps({ maxTokens: 500, effort: null });
    await claude(HINT("auxiliary"));
    assert.deepEqual(sent(), [["low", 4000], [null, 500]]);
  });

  describe("Anthropic providers", () => {
    it("sends output_config.effort, and the client's own when it is lower", async () => {
      use("claude");
      setCaps({ effort: "medium" });
      await claude(EXPLORE, { output_config: { effort: "low" } });
      await claude(HINT("auxiliary"), { output_config: { effort: "max" } });
      assert.equal(seen[0].url, "/v1/messages");
      assert.deepEqual(sent(), [["low", 500], ["medium", 500]]);
    });

    it("sends no effort to a model that rejects it", async () => {
      use("old-claude");
      await claude(EXPLORE);
      assert.deepEqual(sent(), [[null, 500]]);
    });

    it("leaves a main turn's body as it was", async () => {
      use("claude");
      await claude({});
      assert.equal(seen[0].body.output_config, undefined);
      assert.equal(seen[0].body.max_tokens, 4000);
    });
  });

  describe("skip rules", () => {
    const skips = [
      ["safeguards", { safeguards: { mode: "auto" } }],
      ["fallback_check", { metadata: { user_id: '{"fallback_check":1}' } }],
    ];
    for (const [name, extra] of skips) {
      // Auto mode answers these itself: natively at Anthropic, or with a 400 when no Anthropic key route exists.
      const guardedPost = async (headers, body) => {
        const res = await fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
        await res.text();
        return res.status;
      };
      const guardedBody = (more = {}) => ({ model: "auto", max_tokens: 4000, messages: [user("look")], ...extra, ...more });

      it(`does not cap a request with ${name}`, async () => {
        const statuses = [];
        for (const headers of [EXPLORE, HINT("auxiliary"), ROLE("heartbeat")]) statuses.push(await guardedPost(headers, guardedBody()));
        assert.deepEqual(statuses, [400, 400, 400]);
        assert.deepEqual(sent(), []);
      });

      it(`leaves a long-lived lane uncapped after ${name}`, async () => {
        await claude(EXPLORE);
        assert.equal(await guardedPost(EXPLORE, guardedBody({ messages: later })), 400);
        await claude(EXPLORE, { messages: later });
        assert.deepEqual(sent(), [CAPPED, UNTOUCHED]);
      });
    }

    it("does not cap a fork", async () => {
      await claude(HINT("subagent", "fork", "f"));
      await claude(HINT("auxiliary", "fork", "f"));
      assert.deepEqual(sent(), [UNTOUCHED, UNTOUCHED]);
    });

    it("does not touch subscription passthrough", async () => {
      config.settings.subscriptionPassthrough = { claude: true, codex: false, cacheSafeOnly: true, offloadHints: { enabled: false, classes: [], agentTypes: [], targetModel: "auto" } };
      const body = { model: "claude-sonnet-5-6", max_tokens: 4000, messages: [user("look")] };
      await post("/v1/messages", body, { ...EXPLORE, authorization: "Bearer sk-ant-oat01-test", "anthropic-beta": "oauth-2025-04-20" });
      assert.equal(seen[0].raw, JSON.stringify(body));
    });
  });

  it("caps an offloaded lane on its target provider", async () => {
    config.profiles.cheap = { compression: "off", outputStyle: "off", routingMode: "free-only", waterfall: ["claude"] };
    config.settings.auxOffload = { enabled: true, target: "cheap", explorer: true, auxiliary: true, compaction: false };
    await claude(EXPLORE);
    await claude(EXPLORE, { messages: later });
    assert.deepEqual(seen.map((call) => call.body.model), ["claude-sonnet-5-6", "claude-sonnet-5-6"]);
    assert.deepEqual(sent(), [CAPPED, CAPPED]);
  });
});
