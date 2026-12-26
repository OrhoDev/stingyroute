// Workload N: exact thinking tokens, MCP schema diagnostics and per tool call cost. All of it is read-only.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSplitMeter, emptyOutput, outputStats, recordOutputTurn, resetOutputRows } from "../src/output-waste.js";
import { MCP_LIMITS, listTools, mcpStats, observeRequest, resetMcpBloat } from "../src/mcp-bloat.js";
import { LARGE_RESULT_TOKENS, TOOL_COST_LIMITS, recordToolTurn, resetToolCost, toolCostStats, toolResults } from "../src/tool-cost.js";
import { replyCost } from "../src/pricing.js";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { flushStateSync, loadState, resetMemoryForTests, setStatePath, snapshotHealth } from "../src/state.js";

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/phase3/n/${name}.json`, import.meta.url), "utf8"));
const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const who = (session) => ({ session, agentId: "", agentType: "", requestClass: "" });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

describe("thinking figures", () => {
  beforeEach(() => resetOutputRows());

  const turn = (usage, content = []) => {
    const meter = createSplitMeter();
    meter.observe({ type: "message", content, usage });
    return { model: "claude-sonnet-5-6", outputTokens: usage.output_tokens, meter };
  };

  it("labels counted, estimated and mixed rows, and keeps the providers apart", () => {
    const totals = emptyOutput();
    recordOutputTurn(totals, who("exact"), turn({ output_tokens: 1000, output_tokens_details: { thinking_tokens: 700 } }));
    recordOutputTurn(totals, who("guess"), turn({ output_tokens: 1000 }, [{ type: "thinking", thinking: "t".repeat(400) }]));
    recordOutputTurn(totals, who("openai"), turn({ output_tokens: 500, output_tokens_details: { reasoning_tokens: 300 } }));
    const gemini = turn({ output_tokens: 90 });
    gemini.meter.observeUsage({ thoughtsTokenCount: 60 });
    recordOutputTurn(totals, who("gemini"), gemini);
    const rows = Object.fromEntries(outputStats(totals).bySession.map((row) => [row.session, row.thinking]));
    assert.deepEqual([rows.exact.source, rows.exact.thinkingTokens, rows.exact.reasoningTokens, rows.exact.thoughtTokens], ["exact", 700, null, null]);
    assert.deepEqual([rows.guess.source, rows.guess.thinkingTokens], ["estimated", null]);
    assert.ok(rows.guess.estimatedTokens > 0);
    assert.deepEqual([rows.openai.thinkingTokens, rows.openai.reasoningTokens], [null, 300]);
    assert.equal(rows.gemini.thoughtTokens, 60);
    assert.equal(outputStats(totals).totals.thinking.source, "mixed");
  });

  it("treats totals saved before the counters as estimates", () => {
    const stats = outputStats({ turns: 3, outputTokens: 900, thinkingTokens: 400 });
    assert.deepEqual([stats.totals.thinking.source, stats.totals.thinking.estimatedTokens], ["estimated", 400]);
  });

  it("flags lanes where output dominates spend, as advice only", () => {
    const totals = emptyOutput();
    for (let i = 0; i < 3; i += 1) {
      recordOutputTurn(totals, who("heavy"), turn({ output_tokens: 4000, output_tokens_details: { thinking_tokens: 3000 } }));
      recordOutputTurn(totals, who("light"), { ...turn({ output_tokens: 10 }), cacheReadTokens: 500000 });
    }
    const rows = Object.fromEntries(outputStats(totals).sessions.map((row) => [row.session, row]));
    assert.equal(rows.heavy.outputDominates, true);
    assert.match(rows.heavy.advice, /does not change effort/);
    assert.deepEqual([rows.light.outputDominates, rows.light.advice], [false, ""]);
  });
});

describe("MCP schema diagnostics", () => {
  beforeEach(() => resetMcpBloat());
  const body = () => fixture("mcp-request");
  const headers = { "x-claude-code-session-id": "s1" };
  const upfront = () => ({ ...body(), tools: body().tools.map(({ defer_loading, ...tool }) => tool) });

  it("splits deferred from upfront per server without touching the request", () => {
    const client = body();
    observeRequest({ headers, client, upstream: client }, 200);
    assert.deepEqual(client, body());
    const [lane] = mcpStats().lanes;
    const servers = Object.fromEntries(lane.servers.map((row) => [row.server, row]));
    assert.deepEqual([servers.github.deferredTools, servers.github.upfrontTools, servers.slack.upfrontTools, servers["built-in"].mcp], [2, 0, 1, false]);
    assert.equal(lane.upfrontMcpTokens, servers.slack.upfrontTokens);
    assert.ok(lane.upfrontMcpUsdPer100Turns > 0);
    assert.equal(mcpStats().totals.deferLoadingMissingUpstream, 0);
    assert.deepEqual(mcpStats().fallbacks, []);
  });

  it("reads Responses namespaces, MCP servers and Gemini declarations", () => {
    const rows = listTools([
      { type: "namespace", name: "mcp__linear__", tools: [{ type: "function", name: "search", defer_loading: true }] },
      { type: "mcp", server_label: "docs", defer_loading: true },
      { functionDeclarations: [{ name: "mcp__db__query" }] },
      { type: "function", function: { name: "plain" } },
    ]);
    assert.deepEqual(rows.map((row) => [row.server, row.deferred]), [["linear", true], ["docs", true], ["db", false], ["built-in", false]]);
  });

  it("counts defer_loading and tool_reference lost on the way upstream", () => {
    observeRequest({ headers, client: body(), upstream: { tools: upfront().tools, messages: [] } }, 200);
    const { totals, lanes, findings } = mcpStats();
    assert.deepEqual([totals.deferLoadingMissingUpstream, totals.toolReferenceMissingUpstream, lanes[0].deferLoadingMissingUpstream], [1, 1, 1]);
    assert.match(findings[0].message, /did not reach the upstream/);
  });

  it("flags a session that drops deferral after a 400 or 422", () => {
    for (const status of [400, 422]) {
      resetMcpBloat();
      observeRequest({ headers, client: body() }, status);
      observeRequest({ headers: { "x-claude-code-session-id": "other" }, client: upfront() }, 200);
      observeRequest({ headers, client: upfront() }, 200);
      const { fallbacks, totals } = mcpStats();
      assert.deepEqual([fallbacks.length, fallbacks[0].session, fallbacks[0].status, fallbacks[0].rejectedUsedDeferral, totals.fallbackAfterReject], [1, "s1", status, true, 1]);
    }
  });

  it("does not flag upfront tools with no earlier rejection, and stays bounded", () => {
    observeRequest({ headers, client: upfront() }, 500);
    observeRequest({ headers, client: upfront() }, 200);
    assert.equal(mcpStats().fallbacks.length, 0);
    for (let i = 0; i < MCP_LIMITS.lanes + 20; i += 1) observeRequest({ headers: { "x-claude-code-session-id": `n${i}` }, client: body() }, 200);
    assert.equal(mcpStats().lanes.length, MCP_LIMITS.lanes);
  });
});

describe("per tool call cost", () => {
  beforeEach(() => resetToolCost());
  const fx = () => {
    const data = fixture("tool-turns");
    data.messages[2].content[0].content = "x".repeat(20000);
    return data;
  };
  const turn = (usage, model = "claude-sonnet-5-6") => ({ model, ...usage });
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);

  it("splits the request cost so the parts add up", () => {
    const { messages, usage } = fx();
    const { cost, calls } = recordToolTurn(who("s"), turn(usage), {}, { messages });
    close(cost.totalUsd, replyCost({ model: "claude-sonnet-5-6", ...usage }).totalUsd);
    assert.deepEqual(calls.map((call) => call.name), ["Read", "Bash"]);
    for (const part of ["inputUsd", "cacheReadUsd", "cacheWriteUsd", "outputUsd", "totalUsd"]) close(sum(calls, part), cost[part]);
    assert.ok(calls[0].totalUsd > calls[1].totalUsd);
    const stats = toolCostStats();
    close(sum(stats.topTools, "totalUsd"), stats.totals.toolUsd);
    close(stats.totals.toolUsd + stats.totals.noToolUsd, stats.totals.totalUsd);
    assert.equal(stats.topCalls[0].name, "Read");
  });

  it("keeps requests without tool results apart, and counts later cache reads of large results", () => {
    const { messages, usage } = fx();
    recordToolTurn(who("s"), turn(usage), {}, { messages });
    assert.equal(toolCostStats().topCalls[0].laterCacheReadUsd, 0);
    const next = [...messages, { role: "assistant", content: "ok" }, { role: "user", content: "thanks" }];
    recordToolTurn(who("s"), turn(usage), {}, { messages: next });
    const stats = toolCostStats();
    const [read] = stats.topCalls;
    assert.ok(read.resultTokens >= LARGE_RESULT_TOKENS);
    close(read.laterCacheReadUsd, (Math.min(read.resultTokens, usage.cacheReadTokens) * 0.1) / 1e6);
    assert.equal(stats.topCalls[1].laterCacheReadUsd, 0);
    assert.ok(stats.totals.noToolUsd > 0);
    close(stats.totals.toolUsd + stats.totals.noToolUsd, stats.totals.totalUsd);
  });

  it("reads Responses, Chat and Gemini shapes", () => {
    const names = (body) => toolResults(body).arrived.map((item) => item.name);
    assert.deepEqual(names({ input: [{ type: "function_call", call_id: "c1", name: "shell" }, { type: "function_call_output", call_id: "c1", output: "x" }] }), ["shell"]);
    assert.deepEqual(names({ input: [{ type: "function_call_output", call_id: "gone", output: "x" }] }), ["unknown"]);
    assert.deepEqual(names({ messages: [{ role: "assistant", tool_calls: [{ id: "a", function: { name: "grep" } }] }, { role: "tool", tool_call_id: "a", content: "x" }] }), ["grep"]);
    assert.deepEqual(names({ contents: [{ role: "model", parts: [{ functionCall: { name: "ls" } }] }, { role: "user", parts: [{ functionResponse: { name: "ls", response: {} } }] }] }), ["ls"]);
    assert.deepEqual(names({ messages: [{ role: "user", content: "hi" }] }), []);
  });

  it("does not throw on a malformed history, and still counts the cost", () => {
    for (const body of [{ messages: [{ role: "assistant", tool_calls: 5 }] }, { contents: [{ parts: 5 }] }]) {
      assert.deepEqual(recordToolTurn(who("odd"), turn(fx().usage), {}, body).calls, []);
    }
    close(toolCostStats().totals.noToolUsd, toolCostStats().totals.totalUsd);
  });

  it("costs nothing on free tiers and keeps its stores bounded without losing money", () => {
    const free = recordToolTurn(who("f"), { ...turn(fx().usage), isFree: true }, {}, { messages: fx().messages });
    assert.equal(free.cost.totalUsd, 0);
    for (let i = 0; i < TOOL_COST_LIMITS.calls + 50; i += 1) {
      recordToolTurn(who(`s${i}`), turn(fx().usage), {}, { messages: [{ role: "assistant", tool_calls: [{ id: `c${i}`, function: { name: `tool${i}` } }] }, { role: "tool", tool_call_id: `c${i}`, content: "x" }] });
    }
    const stats = toolCostStats();
    assert.equal(stats.topCalls.length, TOOL_COST_LIMITS.top);
    assert.ok(stats.topTools.some((row) => row.name === "(other)"));
    assert.equal(stats.topTools[0].name, "(other)");
  });
});

describe("workload N through the proxy", () => {
  let dir;
  let upstream;
  let proxy;
  let port;
  let config;
  let reply;
  const originalLog = console.log;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  before(async () => {
    console.log = () => {};
    process.env.WLN_MOCK_KEY = "k";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wln-"));
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => reply(res, JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    const origin = `http://127.0.0.1:${await listen(upstream)}`;
    config = {
      settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { claude: true, codex: true, cacheSafeOnly: true, offloadHints: { enabled: false, classes: [], agentTypes: [], targetModel: "auto" } } },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"] }, gem: { compression: "off", outputStyle: "off", waterfall: ["gem"] } },
      providers: [
        { id: "mock", dialect: "openai", baseUrl: `${origin}/v1`, apiKeyEnv: "WLN_MOCK_KEY", model: "mock-model", isFree: true, supportsTools: true, supportsSystemRole: true, enabled: true, resetUtcHour: 0 },
        { id: "gem", dialect: "gemini", baseUrl: `${origin}/v1beta`, apiKeyEnv: "WLN_MOCK_KEY", model: "gemini-4-neon", isFree: true, supportsTools: true, supportsSystemRole: true, enabled: true, resetUtcHour: 0 },
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: dir, anthropicPassthroughUrl: origin, codexPassthroughUrl: origin },
    };
    proxy = createProxyServer(config);
    port = await listen(proxy);
  });

  after(async () => {
    console.log = originalLog;
    delete process.env.WLN_MOCK_KEY;
    for (const server of [proxy, upstream]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    flushStateSync();
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const stats = () => snapshotHealth(loadState(), config);
  const json = (value, status = 200) => (res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  function post(url, headers, body, onData) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          chunks.push(chunk);
          onData?.(Buffer.concat(chunks).toString("utf8"));
        });
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  const claude = (session, body, onData) => post("/v1/messages", { authorization: "Bearer sk-ant-oat01-secretvalue", "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": session }, body, onData);
  const reset = () => {
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
  };

  it("reads the final message_delta while the stream and its pings pass straight through", { timeout: 10000 }, async () => {
    reset();
    const { events } = fixture("thinking-stream");
    const body = sse(events);
    const head = sse(events.slice(0, 2));
    let release;
    // The upstream holds the rest back until the client has the ping, so a buffering proxy would hang here.
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(head);
      release = () => res.end(body.slice(head.length));
    };
    const { text } = await claude("think", { model: "claude-sonnet-5-6", stream: true, messages: [{ role: "user", content: "hi" }] }, (seen) => {
      if (release && seen.includes('"ping"')) {
        release();
        release = null;
      }
    });
    assert.equal(text, body);
    const [row] = stats().output.bySession;
    assert.deepEqual([row.session, row.thinkingTokens, row.thinking.source, row.thinking.thinkingTokens], ["think", 640, "exact", 640]);
  });

  it("attributes subscription turns on reused connections, and finds a fallback after a 400", async () => {
    reset();
    const usage = { input_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 50 };
    reply = json({ type: "message", content: [{ type: "text", text: "ok" }], usage });
    const body = fixture("mcp-request");
    await claude("a", body);
    await claude("a", body);
    const cost = stats().toolCost;
    assert.equal(cost.totals.toolRequests, 2);
    assert.deepEqual(cost.topTools.map((row) => [row.name, row.calls]), [["tool_search_tool_regex", 1]]);
    close(cost.totals.toolUsd, 2 * replyCost({ model: body.model, inputTokens: 100, cacheReadTokens: 5000, cacheWriteTokens: 200, outputTokens: 50 }).totalUsd);
    assert.equal(stats().mcp.totals.deferLoadingMissingUpstream, 0);

    reply = json({ type: "error", error: { type: "invalid_request_error", message: "defer_loading not supported" } }, 400);
    assert.equal((await claude("b", body)).status, 400);
    reply = json({ type: "message", content: [], usage });
    await claude("b", { ...body, tools: body.tools.map(({ defer_loading, ...tool }) => tool) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stats().mcp.fallbacks.map((row) => [row.session, row.status]), [["b", 400]]);
    assert.doesNotMatch(JSON.stringify(stats()), /secretvalue/);
  });

  it("sees deferral dropped by a routed provider that cannot defer tools", async () => {
    reset();
    reply = json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    assert.equal((await post("/v1/messages", { "x-claude-code-session-id": "routed" }, { ...fixture("mcp-request"), model: "auto" })).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    const { totals, lanes } = stats().mcp;
    assert.deepEqual([totals.deferLoadingMissingUpstream, totals.toolReferenceMissingUpstream, lanes[0].session], [1, 1, "routed"]);
    assert.equal(stats().toolCost.totals.toolRequests, 1);
  });

  it("shows Gemini thought tokens from a native turn", async () => {
    reset();
    reply = json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 30 } });
    const { status } = await post("/p/gem/v1beta/models/gemini-4-neon:generateContent", {}, {
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ functionCall: { name: "ls", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "ls", response: { out: "a" } } }] },
      ],
    });
    assert.equal(status, 200);
    assert.equal(stats().output.totals.thinking.thoughtTokens, 30);
    assert.deepEqual(stats().toolCost.topTools.map((row) => row.name), ["ls"]);
  });
});

describe("workload N dashboard", () => {
  const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");

  it("renders thinking, MCP and tool cost rows as text", () => {
    class Node {
      constructor(tag) { Object.assign(this, { tag, children: [], dataset: {}, style: {}, classList: { toggle() {} }, className: "", hidden: false, own: "" }); }
      set textContent(value) { this.own = String(value); this.children = []; }
      get textContent() { return this.own + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
      set innerHTML(value) { throw new Error("innerHTML is not allowed"); }
      append(...nodes) { this.children.push(...nodes); }
      appendChild(node) { this.children.push(node); return node; }
      replaceChildren(...nodes) { this.own = ""; this.children = nodes; }
      setAttribute() {}
      addEventListener() {}
    }
    const byId = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, new Node("div")]));
    const document = { getElementById: (id) => byId.get(id) || null, createElement: (tag) => new Node(tag), createTextNode: (text) => Object.assign(new Node("#text"), { own: text }), querySelector: () => null, querySelectorAll: () => [] };
    const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
    const render = new Function("document", "fetch", "setInterval", "localStorage", "prompt", "navigator", `${script}\nreturn render;`)(document, () => new Promise(() => {}), () => 0, { getItem: () => null }, () => null, {});

    const evil = "<img src=x>";
    resetOutputRows();
    resetMcpBloat();
    resetToolCost();
    const totals = emptyOutput();
    const meter = createSplitMeter();
    meter.observeUsage({ output_tokens_details: { thinking_tokens: 5 } });
    recordOutputTurn(totals, who(evil), { model: "m", outputTokens: 10, meter });
    observeRequest({ headers: {}, client: { model: "m", tools: [{ name: `mcp__${evil}__x` }], messages: [{ role: "user", content: "a" }] } }, 200);
    recordToolTurn(who("s"), { model: "claude-sonnet-5-6", inputTokens: 10 }, {}, { messages: [{ role: "assistant", tool_calls: [{ id: "c", function: { name: evil } }] }, { role: "tool", tool_call_id: "c", content: "x" }] });
    const ttlAdvisor = { lanes: [{ session: evil, agentId: evil, advice: "1h", reason: "x" }], recentColdResumes: [{ session: "s", model: evil, note: evil }], openai: { warnings: [{ model: evil, note: "n" }] } };
    render({ output: outputStats(totals), mcp: mcpStats(), toolCost: toolCostStats(), keepWarm: { ttlAdvisor } });
    for (const id of ["thinkingRows", "mcpServers", "mcpTools", "toolNames", "toolCalls", "ttlLanes", "ttlResumes", "ttlOpenai", "ttlLine"]) assert.ok(byId.get(id).textContent.includes("<img"), id);
    assert.match(byId.get("thinkingRows").textContent, /unavailable/);
    assert.match(byId.get("thinkingRows").textContent, /exact/);
    render({});
    assert.equal(byId.get("toolCostLine").textContent, "No replies seen yet");
  });
});
