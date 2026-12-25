import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPrefixAnatomy } from "../src/prefix-diet.js";
import { ACTIVE_MS, FLEET_MAX, cliffHeadroom, fleetIdentity, fleetRows, nativeAnatomy, prefixTax, recordFleetTurn, resetFleet } from "../src/fleet.js";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { setStatePath, resetMemoryForTests, recordCacheTurn, prefixFingerprint } from "../src/state.js";

const tool = (name) => ({ name, description: "d".repeat(200), input_schema: { type: "object" } });
const claude = (extra = {}) => ({ "x-claude-code-session-id": "session-1", ...extra });

describe("Turn-0 prefix tax", () => {
  beforeEach(resetFleet);

  it("groups tools by MCP server", () => {
    const anatomy = buildPrefixAnatomy({ messages: [], tools: [tool("mcp__github__create"), tool("mcp__github__list"), tool("mcp__claude_ai_Gmail__send"), tool("Read"), tool("str_replace_editor")] });
    const counts = Object.fromEntries(anatomy.servers.map((s) => [s.server, s.count]));
    assert.deepEqual(counts, { mcp__github: 2, mcp__claude_ai_Gmail: 1, builtin: 2 });
    assert.equal(anatomy.servers.reduce((sum, s) => sum + s.tokens > 0 ? sum + s.tokens : sum, 0) > 0, true);
  });

  it("splits system and injected context into sections without keeping text", () => {
    const reminder = "<system-reminder>\n# claudeMd\nContents of /repo/CLAUDE.md:\n\n# Secret rules\n" + "rule ".repeat(200) + "\n</system-reminder>";
    const skills = "<system-reminder>\nThe following skills are available:\n- deploy: " + "x".repeat(400) + "\n</system-reminder>";
    const anatomy = buildPrefixAnatomy({
      messages: [{ role: "system", content: "You are Claude Code. " + "base ".repeat(100) }, { role: "user", content: [{ type: "text", text: reminder }, { type: "text", text: skills }] }],
      tools: [],
    });
    const byKind = Object.fromEntries(anatomy.sectionGroups.map((s) => [s.kind, s.tokens]));
    assert.ok(byKind.memory > 0 && byKind.catalog > 0 && byKind.base > 0);
    assert.equal(anatomy.turn0Tokens, anatomy.systemTokens + anatomy.toolsTokens + anatomy.contextTokens);
    assert.ok(anatomy.contextTokens > 0);
    assert.equal(JSON.stringify(anatomy).includes("Secret rules"), false);
  });

  it("finds AGENTS.md and namespaced MCP tools in a Codex request", () => {
    const anatomy = nativeAnatomy({
      instructions: "You are Codex.",
      input: [{ role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo\n" + "rule ".repeat(100) }] }],
      tools: [{ type: "namespace", name: "mcp__figma__", tools: [tool("get"), tool("put")] }],
    });
    assert.deepEqual(anatomy.servers.map((s) => [s.server, s.count]), [["mcp__figma", 2]]);
    assert.ok(anatomy.sectionGroups.some((s) => s.kind === "memory"));
  });

  it("computes headroom before each cliff", () => {
    assert.deepEqual(cliffHeadroom(150_000).map((c) => [c.id, c.headroom]), [["haiku", -50_000], ["claude", 50_000], ["gpt", 122_000]]);
  });

  it("multiplies the main prefix by the agents active in the last five minutes", () => {
    const anatomy = buildPrefixAnatomy({ messages: [], tools: [tool("mcp__a__x")] });
    const turn = (id, at) => recordFleetTurn(fleetIdentity(claude(id ? { "x-claude-code-agent-id": id } : {}), {}), { model: "claude-sonnet-5-6", anatomy }, at);
    const now = 10 * ACTIVE_MS;
    turn("old", now - ACTIVE_MS - 1);
    turn("", now);
    turn("worker", now);
    const tax = prefixTax({}, now);
    assert.equal(tax.activeAgents, 2);
    assert.equal(tax.concurrentTokens, anatomy.turn0Tokens * 2);
    // Sonnet 5.6 reads cache at $0.10 per million.
    assert.ok(Math.abs(tax.cachedUsdPer100Turns - (anatomy.turn0Tokens * 100 * 0.1) / 1e6) < 1e-12);
    assert.equal(tax.top[0].label, "mcp__a");
  });
});

describe("session and agent leaderboard", () => {
  beforeEach(resetFleet);

  it("keys rows by session and agent, and by conversation without headers", () => {
    const headers = claude({ "x-claude-code-agent-id": "a1", "x-claude-code-parent-agent-id": "p1", "x-claude-code-request-class": "subagent", "x-claude-code-agent-type": "Explore" });
    recordFleetTurn(fleetIdentity(claude(), {}), { inputTokens: 1 });
    recordFleetTurn(fleetIdentity(headers, {}), { inputTokens: 2, offloaded: true });
    recordFleetTurn(fleetIdentity(headers, {}), { inputTokens: 3, cacheReadTokens: 5 });
    recordFleetTurn(fleetIdentity({}, { prompt_cache_key: "codex-1" }), { outputTokens: 4 });
    const rows = fleetRows();
    assert.equal(rows.length, 3);
    const agent = rows.find((r) => r.agentId === "a1");
    assert.deepEqual([agent.requests, agent.inputTokens, agent.cacheReadTokens, agent.offloaded, agent.agentType, agent.requestClass, agent.parentAgentId], [2, 5, 5, 1, "Explore", "subagent", "p1"]);
    assert.equal(rows.find((r) => r.session === "codex-1").client, "conversation");
  });

  it("does not let title calls relabel the main row, and stays bounded", () => {
    recordFleetTurn(fleetIdentity(claude({ "x-claude-code-request-class": "main" }), {}), { model: "big" });
    recordFleetTurn(fleetIdentity(claude({ "x-claude-code-request-class": "auxiliary" }), {}), { model: "small" });
    assert.deepEqual([fleetRows()[0].requestClass, fleetRows()[0].model, fleetRows()[0].requests], ["main", "big", 2]);
    for (let i = 0; i < FLEET_MAX + 10; i += 1) recordFleetTurn(fleetIdentity({}, { prompt_cache_key: "k" + i }), {});
    assert.equal(fleetRows().length, FLEET_MAX);
  });

  it("marks subagent cache busts so only they raise the TTL tip", () => {
    resetMemoryForTests();
    const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
    const turn = (read, write, at) => recordCacheTurn({ session: "s", lane: "a", subagent: true, fingerprint: prefixFingerprint("claude-sub", body), inputTokens: 10, cacheReadTokens: read, cacheWriteTokens: write }, at);
    turn(0, 5000, 0);
    const bust = turn(0, 5000, ACTIVE_MS + 1);
    assert.deepEqual([bust.reason, bust.subagent], ["ttl_expired", true]);
  });
});

describe("fleet view through the proxy", () => {
  let dir;
  let upstream;
  let proxy;
  let base;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const originalLog = console.log;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-fleet-"));
    process.env.FLEET_KEY = "provider-key";
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    const respond = (req, res, sent) => {
      if (sent.includes('"stream":true')) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.startsWith("/v1/messages")) return res.end(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 90 } }));
      res.end(JSON.stringify({ id: "u", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 2 } }));
    };
    upstream = http.createServer((req, res) => {
      let sent = "";
      req.on("data", (chunk) => { sent += chunk; });
      req.on("end", () => respond(req, res, sent));
    });
    const port = await listen(upstream);
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true } },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"] } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:" + port + "/v1", apiKeyEnv: "FLEET_KEY", model: "m", isFree: true, supportsTools: true }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, dailyBudgetDefault: 1, blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: "http://127.0.0.1:" + port },
    });
    base = "http://127.0.0.1:" + (await listen(proxy));
    console.log = () => {};
  });

  after(async () => {
    console.log = originalLog;
    delete process.env.FLEET_KEY;
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (route, body, headers = {}) => (await fetch(base + route, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })).text();

  it("reports passthrough and routed turns in /api/stats", async () => {
    await post("/v1/messages", { model: "claude-sonnet-5-6", max_tokens: 5, tools: [tool("mcp__github__list")], messages: [{ role: "user", content: "hi" }] }, {
      authorization: "Bearer sk-ant-oat01-test", "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": "native-session",
    });
    await post("/v1/chat/completions", { model: "auto", prompt_cache_key: "chat-key", messages: [{ role: "user", content: "hi" }] });
    await post("/v1/chat/completions", { model: "auto", stream: true, prompt_cache_key: "stream-key", messages: [{ role: "user", content: "yo" }] });
    await post("/v1/responses", { model: "auto", prompt_cache_key: "responses-key", input: "hi" });
    const stats = await (await fetch(base + "/api/stats")).json();
    const rows = Object.fromEntries(stats.fleet.map((r) => [r.session, r]));
    assert.deepEqual(Object.keys(rows).sort(), ["chat-key", "native-session", "responses-key", "stream-key"]);
    assert.equal(rows["native-session"].cacheReadTokens, 90);
    assert.equal(stats.prefixTax.servers[0].server, "mcp__github");
    assert.equal(stats.ttlIdleBusts, 0);
  });
});
