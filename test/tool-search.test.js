// Claude Code tool search: defer_loading, tool_reference and the paired anthropic-beta value.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { sortTools } from "../src/cache-boosters.js";
import { flattenToolSearch } from "../src/adapters/anthropic-front.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const TOKEN = "sk-ant-oat01-TOOL-SEARCH-TOKEN";
const BETA = "claude-code-20250219,oauth-2025-04-20,advanced-tool-use-2025-11-20";
const originalLog = console.log;
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

let dir;
let upstream;
let upstreamPort;
let proxy;
let seen;
let run = 0;

const ephemeral = { type: "ephemeral" };
const turn = (extra = {}) => ({
  model: "claude-sonnet-5-6",
  max_tokens: 100,
  tools: [
    { name: "ToolSearch", description: "find tools", input_schema: { type: "object" } },
    { name: "Read", description: "read", input_schema: { type: "object" }, cache_control: ephemeral },
    { name: "mcp__gh__issue", description: "issue", input_schema: { type: "object" }, defer_loading: true },
    { name: "mcp__gh__a", description: "a", input_schema: { type: "object" }, defer_loading: true },
  ],
  messages: [
    { role: "user", content: "open an issue" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "issue" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference", tool_name: "mcp__gh__issue" }], cache_control: ephemeral }] },
  ],
  ...extra,
});

async function start({ dialect = "anthropic", profile = {}, provider = {}, settings = {} } = {}) {
  proxy = createProxyServer({
    settings: { ...DEFAULT_SETTINGS, ...settings, subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true } },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 5, waterfall: ["p"], ...profile } },
    providers: [{
      id: "p", dialect, baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "TOOL_SEARCH_MOCK_KEY", model: "claude-sonnet-5-6", isFree: false,
      supportsTools: true, supportsSystemRole: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1, ...provider,
    }],
    runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, dailyBudgetDefault: 5, blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}` },
  });
  return `http://127.0.0.1:${await listen(proxy)}/v1/messages`;
}

async function send(url, body, headers = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "anthropic-beta": BETA, ...headers }, body });
  await res.text();
  assert.equal(res.status, 200);
  return seen.at(-1);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-toolsearch-"));
  process.env.TOOL_SEARCH_MOCK_KEY = "sk-ant-api03-mock";
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, raw, json: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.includes("chat/completions")
        ? { id: "c", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
        : { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  upstreamPort = await listen(upstream);
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  delete process.env.TOOL_SEARCH_MOCK_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  setStatePath(path.join(dir, `state-${(run += 1)}.json`));
  resetMemoryForTests();
  seen = [];
  console.log = () => {};
});

afterEach(async () => {
  console.log = originalLog;
  proxy?.closeAllConnections();
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  proxy = null;
});

describe("tool search", () => {
  it("passes through the subscription byte for byte, without StingyRoute's own headers", async () => {
    const raw = JSON.stringify(turn(), null, 1);
    const got = await send(await start(), raw, { authorization: `Bearer ${TOKEN}`, "x-stingyroute-session": "private", "x-stingy-agent": "private" });
    assert.equal(got.raw, raw);
    assert.equal(got.headers["anthropic-beta"], BETA);
    assert.deepEqual(Object.keys(got.headers).filter((name) => name.startsWith("x-stingy")), []);
  });

  it("survives routing to an Anthropic provider with an API key", async () => {
    const got = await send(await start(), JSON.stringify(turn()));
    assert.deepEqual(got.json.tools.filter((tool) => tool.defer_loading).map((tool) => tool.name).sort(), ["mcp__gh__a", "mcp__gh__issue"]);
    assert.ok(got.json.tools.every((tool) => !(tool.defer_loading && tool.cache_control)));
    assert.equal(got.json.tools.filter((tool) => tool.cache_control).length, 1);
    const [result] = got.json.messages.at(-1).content;
    assert.deepEqual(result.content, [{ type: "tool_reference", tool_name: "mcp__gh__issue" }]);
    assert.deepEqual(result.cache_control, ephemeral);
    // The login capability must not travel with an API key.
    assert.equal(got.headers["anthropic-beta"], "claude-code-20250219,advanced-tool-use-2025-11-20");
  });

  it("adds to a beta header set on the provider, and to a rebuilt request only for tool search", async () => {
    const url = await start({ profile: { compression: "aggressive" }, settings: { passthroughCompression: "aggressive" }, provider: { extraHeaders: { "Anthropic-Beta": "own-beta" } } });
    assert.equal((await send(url, JSON.stringify(turn()))).headers["anthropic-beta"], "own-beta,advanced-tool-use-2025-11-20");
    const plain = turn({ tools: [{ name: "Read", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hi" }] });
    assert.equal((await send(url, JSON.stringify(plain))).headers["anthropic-beta"], "own-beta");
  });

  it("turns a reference to a tool the profile excludes into text, and never defers every tool", async () => {
    const url = await start({ profile: { excludeTools: ["mcp__gh__issue"] }, provider: { explicitCacheControl: false } });
    const unmarked = JSON.parse(JSON.stringify(turn(), (key, value) => (key === "cache_control" ? undefined : value)));
    const got = await send(url, JSON.stringify(unmarked));
    assert.ok(!got.json.tools.some((tool) => tool.name === "mcp__gh__issue"));
    assert.deepEqual(got.json.messages.at(-1).content[0].content, [{ type: "text", text: "Tool loaded: mcp__gh__issue" }]);
    const deferred = await send(url, JSON.stringify(turn({ tools: turn().tools.slice(3), messages: [{ role: "user", content: "x" }] })));
    assert.ok(deferred.json.tools.every((tool) => tool.defer_loading === undefined));
  });

  it("loads every tool for providers without tool search", async () => {
    const got = await send(await start({ dialect: "openai" }), JSON.stringify(turn()));
    assert.equal(got.json.tools.length, 4);
    assert.ok(!/defer_loading|tool_reference/.test(got.raw));
    assert.match(JSON.stringify(got.json.messages.at(-1)), /Tool loaded: mcp__gh__issue/);
    const plain = { messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "a" } }] };
    assert.equal(flattenToolSearch(plain), plain);
  });

  it("keeps the cache marker on a loaded tool when tools are sorted", () => {
    const tools = [{ name: "z" }, { name: "b", defer_loading: true }, { name: "c", cache_control: ephemeral }, { name: "a", defer_loading: true }];
    assert.deepEqual(sortTools(tools), [{ name: "c" }, { name: "a", defer_loading: true }, { name: "z", cache_control: ephemeral }, { name: "b", defer_loading: true }]);
  });

  it("does not re-trim cached outputs when an MCP server with read_blob connects late", async () => {
    const url = await start();
    const history = turn({ messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "abc ".repeat(5000) }] },
    ] });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const first = await send(url, JSON.stringify(history), headers);
    const late = { ...history, tools: [...history.tools, { name: "mcp__stingyroute__read_blob", input_schema: { type: "object" }, defer_loading: true }] };
    const second = await send(url, JSON.stringify(late), headers);
    assert.deepEqual(second.json.messages, first.json.messages);
  });
});
