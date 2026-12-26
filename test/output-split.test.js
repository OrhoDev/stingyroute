// Thinking, tool call and prose split of output tokens.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OUTPUT_ROW_MAX, OVERTHINK_TURN_MAX, createSplitMeter, emptyOutput, isOverThinking, outputStats, recordOutputTurn, resetOutputRows, splitOutput,
} from "../src/output-waste.js";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { flushStateSync, loadState, resetMemoryForTests, setStatePath } from "../src/state.js";

const events = (list) => list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const metered = (...payloads) => {
  const meter = createSplitMeter();
  payloads.forEach(meter.observe);
  return meter;
};
const who = (session, agentType = "") => ({ session, agentType, agentId: "", requestClass: "" });

const anthropicEvents = (usage) => [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "t".repeat(400) } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "p".repeat(100) } },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "j".repeat(296) } },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
  { type: "message_stop" },
];

describe("output split", () => {
  beforeEach(() => resetOutputRows());

  it("uses Anthropic thinking_tokens and shares the rest by size", () => {
    const meter = metered({
      type: "message",
      content: [{ type: "thinking", thinking: "short summary" }, { type: "text", text: "p".repeat(100) }, { type: "tool_use", name: "Read", input: { file_path: "a".repeat(280) } }],
      usage: { output_tokens: 1000, output_tokens_details: { thinking_tokens: 600 } },
    });
    assert.deepEqual([meter.proseChars, meter.toolChars], [100, 300]);
    assert.deepEqual(splitOutput(1000, meter), { thinkingTokens: 600, toolCallTokens: 300, proseTokens: 100 });
  });

  it("uses OpenAI reasoning_tokens from Responses and Chat usage", () => {
    const responses = metered({
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", content: [{ type: "output_text", text: "p".repeat(90) }] },
        { type: "function_call", name: "sh", arguments: "a".repeat(8) },
      ],
      usage: { output_tokens: 500, output_tokens_details: { reasoning_tokens: 400 } },
    });
    assert.deepEqual(splitOutput(500, responses), { thinkingTokens: 400, toolCallTokens: 10, proseTokens: 90 });
    const chat = metered({ choices: [{ message: { content: "hello" } }], usage: { completion_tokens_details: { reasoning_tokens: 30 } } });
    assert.deepEqual(splitOutput(32, chat), { thinkingTokens: 30, toolCallTokens: 0, proseTokens: 2 });
  });

  it("estimates the split from Anthropic SSE deltas", () => {
    const meter = metered(...anthropicEvents({ output_tokens: 500 }));
    assert.deepEqual([meter.thinkingChars, meter.proseChars, meter.toolChars], [400, 100, 300]);
    // No count and a summarized thought: whatever the visible 100 tokens do not explain.
    assert.deepEqual(splitOutput(500, meter), { thinkingTokens: 400, toolCallTokens: 75, proseTokens: 25 });
  });

  it("estimates the split from Responses SSE deltas", () => {
    const meter = metered(
      { type: "response.output_item.added", item: { type: "reasoning" } },
      { type: "response.output_text.delta", delta: "p".repeat(40) },
      { type: "response.output_item.added", item: { type: "function_call", name: "shell", arguments: "" } },
      { type: "response.function_call_arguments.delta", delta: "a".repeat(35) },
      { type: "response.output_item.done", item: { type: "function_call", name: "shell", arguments: "a".repeat(35) } },
      { type: "response.completed", response: { output: [{ type: "message" }], usage: { output_tokens: 100 } } },
    );
    assert.deepEqual([meter.proseChars, meter.toolChars, meter.reasoned], [40, 40, true]);
    assert.deepEqual(splitOutput(100, meter), { thinkingTokens: 80, toolCallTokens: 10, proseTokens: 10 });
  });

  it("claims no thinking for a reply without any, and nothing when it saw nothing", () => {
    assert.deepEqual(splitOutput(200, metered({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })), { thinkingTokens: 0, toolCallTokens: 0, proseTokens: 200 });
    assert.deepEqual(splitOutput(200, createSplitMeter()), { thinkingTokens: 0, toolCallTokens: 0, proseTokens: 0 });
    assert.deepEqual(splitOutput(100, Object.assign(createSplitMeter(), { reportedThinking: 900 })), { thinkingTokens: 100, toolCallTokens: 0, proseTokens: 0 });
  });

  it("flags over-thinking only when thinking is large and dwarfs the result", () => {
    assert.equal(isOverThinking({ outputTokens: 2500, thinkingTokens: 2000 }), true);
    assert.equal(isOverThinking({ outputTokens: 1999, thinkingTokens: 1999 }), false);
    assert.equal(isOverThinking({ outputTokens: 9000, thinkingTokens: 6000 }), false);
    const totals = emptyOutput();
    const meter = metered({ type: "message", content: [{ type: "tool_use", name: "Bash", input: {} }], usage: { output_tokens_details: { thinking_tokens: 3000 } } });
    const record = recordOutputTurn(totals, who("s", "Explore"), { model: "claude-sonnet-5-6", outputTokens: 3100, meter });
    assert.equal(record.overThinking, true);
    const stats = outputStats(totals);
    assert.equal(stats.totals.overThinking, 1);
    assert.deepEqual([stats.overThinkingTurns[0].agent, stats.overThinkingTurns[0].thinkingTokens], ["Explore", 3000]);
  });

  it("groups by lane, session and model, all bounded", () => {
    const totals = emptyOutput();
    const meter = metered({ type: "message", content: [{ type: "text", text: "x" }] });
    for (const [session, agent, model] of [["s", "", "a"], ["s", "Explore", "b"]]) recordOutputTurn(totals, who(session, agent), { model, outputTokens: 10, meter });
    let stats = outputStats(totals);
    assert.deepEqual([stats.sessions.length, stats.bySession.length, stats.models.length], [2, 1, 2]);
    assert.equal(stats.bySession[0].proseTokens, 20);
    const heavy = metered({ usage: { output_tokens_details: { reasoning_tokens: 5000 } } });
    for (let i = 0; i < OUTPUT_ROW_MAX + 10; i += 1) recordOutputTurn(totals, who(`n${i}`), { model: `m${i}`, outputTokens: 5000, meter: heavy });
    stats = outputStats(totals);
    assert.deepEqual([stats.sessions.length, stats.bySession.length, stats.models.length, stats.overThinkingTurns.length], [OUTPUT_ROW_MAX, OUTPUT_ROW_MAX, OUTPUT_ROW_MAX, OVERTHINK_TURN_MAX]);
  });
});

describe("output split through the proxy", () => {
  let dir;
  let upstream;
  let proxy;
  let port;
  let reply;
  const originalLog = console.log;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  before(async () => {
    console.log = () => {};
    process.env.SPLIT_MOCK_KEY = "k";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-split-"));
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    upstream = http.createServer((req, res) => req.resume().on("end", () => {
      res.writeHead(200, { "content-type": reply.type });
      // Seven bytes at a time, so lines and characters are cut apart.
      const bytes = Buffer.from(reply.body);
      for (let at = 0; at < bytes.length; at += 7) res.write(bytes.subarray(at, at + 7));
      res.end();
    }));
    const origin = `http://127.0.0.1:${await listen(upstream)}`;
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { claude: true, codex: true, cacheSafeOnly: true, offloadHints: { enabled: false, classes: [], agentTypes: [], targetModel: "auto" } } },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"] } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: `${origin}/v1`, apiKeyEnv: "SPLIT_MOCK_KEY", model: "mock-reasoner", isFree: true, supportsTools: true, supportsSystemRole: true, enabled: true, resetUtcHour: 0 }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: dir, anthropicPassthroughUrl: origin, codexPassthroughUrl: origin },
    });
    port = await listen(proxy);
  });

  after(async () => {
    console.log = originalLog;
    delete process.env.SPLIT_MOCK_KEY;
    for (const server of [proxy, upstream]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    flushStateSync();
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function post(url, headers, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  const claude = () => post("/v1/messages", { authorization: "Bearer sk-ant-oat01-x", "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": "s1" },
    { model: "claude-sonnet-5-6", stream: true, messages: [{ role: "user", content: "hi" }] });

  it("records a streamed Claude turn and leaves every byte as sent", async () => {
    reply = {
      type: "text/event-stream",
      body: `event: ping\ndata: {"type":"ping"}\n\n${events(anthropicEvents({ output_tokens: 500, output_tokens_details: { thinking_tokens: 300 } }))}`.replace("pppp", "é✓pp"),
    };
    assert.equal(await claude(), reply.body);
    const { totals, models } = outputStats(loadState().output);
    assert.deepEqual([totals.thinkingTokens, totals.toolCallTokens, totals.proseTokens], [300, 150, 50]);
    assert.equal(models[0].model, "claude-sonnet-5-6");
  });

  it("records a Codex turn from its reasoning_tokens", async () => {
    const before = loadState().output.thinkingTokens;
    reply = {
      type: "text/event-stream",
      body: events([
        { type: "response.output_text.delta", delta: "done" },
        { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 90, output_tokens_details: { reasoning_tokens: 70 } } } },
      ]),
    };
    const text = await post("/v1/responses", { authorization: "Bearer opaque", "chatgpt-account-id": "a" }, { model: "gpt-6.2", stream: true, input: [{ role: "user", content: "hi" }] });
    assert.equal(text, reply.body);
    assert.equal(loadState().output.thinkingTokens - before, 70);
  });

  it("records a routed turn too", async () => {
    reply = {
      type: "application/json",
      body: JSON.stringify({
        id: "c1", object: "chat.completion", model: "mock-reasoner",
        choices: [{ index: 0, message: { role: "assistant", content: "p".repeat(40) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3000, total_tokens: 3010, completion_tokens_details: { reasoning_tokens: 2900 } },
      }),
    };
    await post("/v1/chat/completions", {}, { model: "auto", messages: [{ role: "user", content: "think" }] });
    const row = outputStats(loadState().output).models.find((entry) => entry.model === "mock-reasoner");
    assert.deepEqual([row.thinkingTokens, row.proseTokens, row.overThinking], [2900, 100, 1]);
  });

  it("shows the split in the output drawer without em dashes", () => {
    const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
    const drawer = html.slice(html.indexOf('id="outputFold"'), html.indexOf('id="bustFold"'));
    assert.match(drawer, /Where the output went/);
    const script = html.slice(html.indexOf("function renderOutput"), html.indexOf("function renderDiagnostics"));
    assert.match(script, /Tool calls/);
    assert.doesNotMatch(drawer + script, /—/);
  });
});
