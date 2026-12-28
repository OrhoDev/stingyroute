// An agent that asks for Claude by name gets what it would get without StingyRoute: nothing it sent is lost, Claude's
// reply comes back as it was, and text arrives while it is written.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { claudeProvider } from "../src/native-claude.js";
import { loadState, setStatePath, resetMemoryForTests } from "../src/state.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const mark = { type: "ephemeral" };
// Every kind of field an agent can send. Add new API fields here.
const RICH = {
  model: "claude-opus-5-6", max_tokens: 4000,
  system: [{ type: "text", text: "Be careful.", cache_control: mark }],
  thinking: { type: "adaptive" }, output_config: { effort: "high", format: { type: "json_schema", schema: { type: "object" } } },
  metadata: { user_id: "u1" }, service_tier: "auto", top_k: 5, stop_sequences: ["END"], context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
  tool_choice: { type: "auto", disable_parallel_tool_use: true }, a_field_from_the_future: { x: 1 },
  tools: [
    { name: "read_file", description: "Read", input_schema: { type: "object" }, strict: true, input_examples: [{ path: "a" }], cache_control: mark },
    { type: "web_search_20250305", name: "web_search", max_uses: 2 },
    { name: "a_tool", input_schema: { type: "object" } },
  ],
  messages: [
    { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, citations: { enabled: true } }, { type: "image", source: { type: "url", url: "https://x.example/a.png" } }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "c2ln" }, { type: "text", text: "One", citations: [{ type: "char_location", cited_text: "q" }] }, { type: "text", text: "Two" }, { type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "missing", is_error: true, cache_control: mark }] },
  ],
};
const REPLY = {
  id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6",
  content: [{ type: "thinking", thinking: "hm", signature: "c2ln" }, { type: "text", text: "A" }, { type: "text", text: "B", citations: [{ type: "x" }] }],
  stop_reason: "refusal", stop_sequence: null, stop_details: { type: "refusal" },
  usage: { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 9, output_tokens: 3, output_tokens_details: { thinking_tokens: 1 }, cost: 0.25 },
};
const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = event({ type: "message_start", message: { ...REPLY, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } });
const text = (index, words) => event({ type: "content_block_start", index, content_block: { type: "text", text: "" } }) + event({ type: "content_block_delta", index, delta: { type: "text_delta", text: words } }) + event({ type: "content_block_stop", index });
const call = (index, input) => event({ type: "content_block_start", index, content_block: { type: "tool_use", id: "t9", name: "read_file", input: {} } }) + event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) + event({ type: "content_block_stop", index });
const end = (stop_reason) => event({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 9, cost: 0.125 } }) + event({ type: "message_stop" });

let dir;
let upstream;
let upstreamPort;
let proxy;
let seen;
let answer;
let run = 0;
const originalLog = console.log;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-native-"));
  process.env.NATIVE_MOCK_KEY = "sk-ant-api03-mock";
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, json: JSON.parse(raw) });
      answer(res);
    });
  });
  upstreamPort = await listen(upstream);
});
after(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  delete process.env.NATIVE_MOCK_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  setStatePath(path.join(dir, `state-${(run += 1)}.json`));
  resetMemoryForTests();
  seen = [];
  answer = (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(REPLY));
  };
  console.log = () => {};
});
afterEach(async () => {
  console.log = originalLog;
  proxy?.closeAllConnections();
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  proxy = null;
});

async function start({ profile = {}, provider = {}, settings = {}, more = [] } = {}) {
  proxy = createProxyServer({
    settings: { ...DEFAULT_SETTINGS, ...settings },
    profiles: { auto: { compression: "aggressive", outputStyle: "off", dailyBudgetUsd: 5, waterfall: ["p"], ...profile } },
    providers: [{
      id: "p", dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "NATIVE_MOCK_KEY", model: "claude-opus-5-6", modelPrefixes: ["claude-"], isFree: false,
      supportsTools: true, supportsVision: true, supportsSystemRole: true, explicitCacheControl: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1, ...provider,
    }, ...more],
    runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, dailyBudgetDefault: 5, blobSpilloverDir: path.join(dir, "blobs") },
  });
  const url = `http://127.0.0.1:${await listen(proxy)}/v1/messages`;
  return (body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
const streaming = (...parts) => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(parts.join(""));
};

describe("Claude by name", () => {
  it("sends every field on as the agent wrote it", async () => {
    const post = await start();
    const res = await post(RICH, { "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,files-api-2025-04-14", "anthropic-version": "2023-06-01" });
    assert.equal(res.status, 200);
    assert.deepEqual(seen[0].json, RICH);
    // The login capability must not travel with an API key.
    assert.equal(seen[0].headers["anthropic-beta"], "claude-code-20250219,files-api-2025-04-14");
  });

  it("returns Claude's reply as it was, and counts what was billed", async () => {
    const post = await start();
    assert.deepEqual(await (await post(RICH)).json(), REPLY);
    assert.equal(loadState().totals.paidSpendUsd, 0.25);
  });

  it("adds only cache markers, and only for an agent that has none", async () => {
    const post = await start();
    const plain = { model: "claude-opus-5-6", max_tokens: 100, system: "Notes. ".repeat(2000), messages: [{ role: "user", content: "hi" }] };
    await post(plain);
    await post(plain);
    for (const { json } of seen) {
      const { cache_control: added, system, ...rest } = json;
      assert.deepEqual(added, mark);
      // The system prompt may get a marker of its own.
      assert.equal(typeof system === "string" ? system : system.map((block) => block.text).join(""), plain.system);
      assert.deepEqual({ ...rest, system: plain.system }, plain);
    }
  });

  it("still stops at the budget, before anything is sent", async () => {
    const post = await start({ profile: { dailyBudgetUsd: 0.2 } });
    assert.equal((await post(RICH)).status, 200);
    const stopped = await post(RICH);
    assert.equal(stopped.status, 429);
    assert.match((await stopped.json()).error.message, /budget/i);
    assert.equal(seen.length, 1);
  });

  it("keeps the trimming and the PDF rule for a profile", async () => {
    const post = await start();
    const long = { model: "auto", max_tokens: 100, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "line of output\n".repeat(3000) }] }], output_config: { effort: "low" } };
    await post(long);
    assert.ok(JSON.stringify(seen[0].json).length < 20_000);
    assert.deepEqual(seen[0].json.output_config, { effort: "low" });
    const pdf = await post({ ...RICH, model: "auto" });
    assert.equal(pdf.status, 400);
    const refused = await pdf.json();
    assert.equal(refused.type, "error");
    assert.match(refused.error.message, /plain-text documents/);
    assert.equal(seen.length, 1);
  });
});

describe("Claude by name, streamed", () => {
  const ask = { ...RICH, stream: true };

  it("passes text on while Claude is still writing, byte for byte", async () => {
    let more;
    answer = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(START + text(0, "First words, é"));
      more = () => res.end(text(1, "the rest") + end("end_turn"));
    };
    const post = await start();
    const reader = (await post(ask)).body.getReader();
    const decoder = new TextDecoder();
    let got = "";
    while (!got.includes("First words")) got += decoder.decode((await reader.read()).value, { stream: true });
    assert.ok(!got.includes("the rest"));
    more();
    for (let part = await reader.read(); !part.done; part = await reader.read()) got += decoder.decode(part.value, { stream: true });
    assert.equal(got, START + text(0, "First words, é") + text(1, "the rest") + end("end_turn"));
    assert.equal(loadState().totals.paidSpendUsd, 0.125);
  });

  it("holds a repeated tool call back and ends the reply properly", async () => {
    answer = streaming(START, text(0, "Again."), call(1, { path: "a" }), end("tool_use"));
    const post = await start();
    const messages = [{ role: "user", content: "go" }];
    let last = "";
    for (let i = 0; i < 6 && !/loop|repeat/i.test(last); i += 1) {
      last = await (await post({ ...ask, messages })).text();
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: `c${i}`, name: "read_file", input: { path: "a" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: `c${i}`, content: "same" }] });
    }
    assert.match(last, /loop|repeat/i);
    assert.ok(!last.includes("tool_use"));
    assert.equal(last.match(/event: message_start/g).length, 1);
    assert.match(last, /event: message_stop\n.*\n\n$/);
  });

  it("reports a reply that breaks off, and does not start another one", async () => {
    answer = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(START + text(0, "Half"));
      setTimeout(() => res.destroy(), 50);
    };
    const post = await start({ more: [{ id: "q", dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "NATIVE_MOCK_KEY", model: "claude-opus-5-6", modelPrefixes: ["claude-"], isFree: false, supportsTools: true, supportsVision: true, explicitCacheControl: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1 }] });
    const got = await (await post(ask)).text();
    assert.ok(got.startsWith(START + text(0, "Half")));
    assert.match(got, /event: error\n.*api_error/);
    assert.equal(seen.length, 1);
    assert.ok(loadState().totals.paidSpendUsd > 0);
  });

  it("answers an early error with its status", async () => {
    answer = (res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad field" } }));
    };
    const post = await start();
    const res = await post(ask);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /bad field/);
  });
});

describe("Claude on OpenRouter", () => {
  const provider = { id: "o", dialect: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-haiku-5.5", isFree: false, supportsVision: false, explicitCacheControl: true };
  const pick = (change = {}, options = {}) => claudeProvider({ ...provider, ...change }, { inbound: "anthropic", named: true, settings: DEFAULT_SETTINGS, runtime: {}, profile: { compression: "light" }, clientBody: RICH, ...options });

  it("uses Claude's own format, images included", () => {
    const got = pick();
    assert.deepEqual([got.dialect, got.native, got.supportsVision], ["anthropic", true, true]);
  });

  it("leaves other models, free models and chat-format agents alone", () => {
    assert.equal(pick({ model: "deepseek/deepseek-v4.1-flash-1214" }).dialect, "openai");
    assert.equal(pick({ isFree: true }).dialect, "openai");
    assert.equal(pick({}, { inbound: "" }).dialect, "openai");
  });

  it("rebuilds the request only when a setting asks for changes", () => {
    for (const [change, options] of [[{ stripFields: ["metadata"] }], [{}, { named: false }], [{}, { profile: { compression: "aggressive" } }], [{}, { settings: { ...DEFAULT_SETTINGS, lineDedup: true } }]]) {
      const got = pick(change, options);
      assert.deepEqual([got.dialect, Boolean(got.native)], ["anthropic", false]);
    }
  });
});
