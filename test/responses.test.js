import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { responsesRequestToChat, chatResponseToResponses, streamChatToResponsesSse } from "../src/adapters/responses-front.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function rawRequest(port, { path: reqPath = "/", method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function makeConfig(portA, extras = {}) {
  return {
    settings: {
      loopThreshold: 3,
      loopAllowlist: ["wait"],
      defaultCooldownSeconds: 60,
      dailyQuotaCooldownSeconds: 3600,
      requestTimeoutMs: 5000,
      historyTruncation: "off",
      redactSecretsOnFreeTiers: false,
      keepRecentToolMessages: 2,
      olderToolMaxChars: 600,
      singleToolMaxChars: 12000,
    },
    profiles: {
      auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: extras.waterfall || ["first"] },
      coding: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: extras.waterfall || ["first"] },
    },
    providers: extras.providers || [
      {
        id: "first",
        dialect: extras.dialect || "openai",
        baseUrl: extras.baseUrl || `http://127.0.0.1:${portA}/v1`,
        apiKeyEnv: "MOCK_KEY",
        model: "mock-a",
        isFree: extras.isFree !== false,
        mayLogOrTrain: false,
        supportsTools: true,
        supportsVision: true,
        supportsSystemRole: true,
        supportsStreamOptions: true,
        enabled: true,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        resetUtcHour: 0,
      },
    ],
    runtime: {
      host: "127.0.0.1",
      port: 0,
      proxyApiKey: extras.proxyApiKey || "",
      tunnel: false,
      maxBodyBytes: extras.maxBodyBytes || 15 * 1024 * 1024,
      blobSpilloverDir: extras.blobDir,
      shadowBillInputPer1M: 0.5,
      shadowBillOutputPer1M: 2,
      dailyBudgetDefault: 1,
    },
  };
}

function parseSse(text) {
  return String(text)
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\n/);
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
      const dataLine = lines.find((line) => line.startsWith("data: "));
      return { event, data: dataLine ? JSON.parse(dataLine.slice(6)) : null, raw: block };
    });
}

describe("responses frontend", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-responses-"));
    blobDir = path.join(home, "blobs");
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
  });

  beforeEach(() => {
    resetMemoryForTests();
    try {
      fs.unlinkSync(path.join(home, "state.json"));
    } catch {
      // First test has no ledger yet.
    }
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("translates string and item-array input, instructions, developer role, and input_image", () => {
    const original = {
      model: "coding",
      instructions: "Stay brief.",
      input: [
        { role: "developer", content: "Follow the repo rules." },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "What is this?" },
            { type: "input_image", image_url: "https://example.test/cat.png", detail: "low" },
            { type: "unknown_opaque", blob: "ignore-me" },
          ],
        },
      ],
    };
    const snapshot = JSON.stringify(original);
    const chat = responsesRequestToChat(original);
    assert.equal(JSON.stringify(original), snapshot);
    assert.equal(chat.messages[0].role, "system");
    assert.equal(chat.messages[0].content, "Stay brief.");
    assert.equal(chat.messages[1].role, "system");
    assert.equal(chat.messages[1].content, "Follow the repo rules.");
    assert.equal(chat.messages[2].role, "user");
    assert.deepEqual(chat.messages[2].content, [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "https://example.test/cat.png", detail: "low" } },
    ]);

    const fromString = responsesRequestToChat({ model: "auto", input: "hello" });
    assert.deepEqual(fromString.messages, [{ role: "user", content: "hello" }]);
  });

  it("rejects previous_response_id and OpenAI-hosted tools with 400", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "nope" }, finish_reason: "stop" }] }));
    });
    const proxy = createProxyServer(makeConfig(upstream.port, { blobDir }));
    const port = await listen(proxy);
    try {
      const chained = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", input: "hi", previous_response_id: "resp_123" }),
      });
      assert.equal(chained.status, 400);
      assert.match((await chained.json()).error.message, /stateless; send full input\[\] instead of previous_response_id/);

      for (const type of ["web_search_preview", "file_search", "web_search", "code_interpreter"]) {
        const hosted = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "auto", input: "hi", tools: [{ type }] }),
        });
        assert.equal(hosted.status, 400);
        assert.match((await hosted.json()).error.message, new RegExp(type));
      }
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("groups parallel function calls and keeps tool outputs after assistant tool_calls", () => {
    const chat = responsesRequestToChat({
      model: "auto",
      input: [
        { role: "user", content: "lookup both" },
        { role: "assistant", content: "Checking." },
        { type: "function_call", call_id: "call_a", name: "lookup", arguments: { q: "a" } },
        { type: "function_call", call_id: "call_b", name: "lookup", arguments: "{\"q\":\"b\"}" },
        { type: "function_call_output", call_id: "call_a", output: "A" },
        { type: "function_call_output", call_id: "call_b", output: [{ type: "output_text", text: "B" }] },
        { role: "user", content: "thanks" },
      ],
      tools: [{ type: "function", name: "lookup", description: "Find", parameters: { type: "object" }, strict: true }],
      tool_choice: { type: "function", name: "lookup" },
      max_output_tokens: 32,
      reasoning: { effort: "low" },
    });
    assert.equal(chat.messages[0].role, "user");
    assert.equal(chat.messages[1].role, "assistant");
    assert.equal(chat.messages[1].content, "Checking.");
    assert.equal(chat.messages[1].tool_calls.length, 2);
    assert.equal(chat.messages[1].tool_calls[0].id, "call_a");
    assert.equal(chat.messages[1].tool_calls[0].function.arguments, "{\"q\":\"a\"}");
    assert.equal(chat.messages[1].tool_calls[1].id, "call_b");
    assert.equal(chat.messages[2].role, "tool");
    assert.equal(chat.messages[2].tool_call_id, "call_a");
    assert.equal(chat.messages[3].role, "tool");
    assert.equal(chat.messages[3].tool_call_id, "call_b");
    assert.equal(chat.messages[4].role, "user");
    assert.equal(chat.messages[4].content, "thanks");
    assert.equal(chat.tools[0].function.name, "lookup");
    assert.equal(chat.tools[0].function.strict, true);
    assert.deepEqual(chat.tool_choice, { type: "function", function: { name: "lookup" } });
    assert.equal(chat.max_tokens, 32);
    assert.equal(chat.reasoning_effort, "low");
  });

  it("ignores reasoning items with encrypted_content without crashing", () => {
    const chat = responsesRequestToChat({
      model: "auto",
      input: [
        { type: "reasoning", encrypted_content: "gAAAA-not-for-other-hosts", summary: [] },
        { role: "user", content: "continue" },
      ],
    });
    assert.deepEqual(chat.messages, [{ role: "user", content: "continue" }]);
  });

  it("returns Responses JSON for text, tool calls, length stops, and Anthropic usage", async () => {
    const openai = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        const wantsTool = Array.isArray(body.tools) && body.tools.length;
        res.writeHead(200, { "content-type": "application/json" });
        if (body.max_tokens === 4) {
          res.end(JSON.stringify({
            id: "chatcmpl-len",
            choices: [{ message: { role: "assistant", content: "cut" }, finish_reason: "length" }],
            usage: { prompt_tokens: 11, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } },
          }));
          return;
        }
        if (wantsTool) {
          res.end(JSON.stringify({
            id: "chatcmpl-tool",
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } },
                  { id: "call_2", type: "function", function: { name: "lookup", arguments: "{\"q\":2}" } },
                ],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 20, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 2 } },
          }));
          return;
        }
        res.end(JSON.stringify({
          id: "chatcmpl-text",
          choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 9, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } },
        }));
      });
    });
    const proxy = createProxyServer(makeConfig(openai.port, { blobDir }));
    const port = await listen(proxy);

    const text = await (await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    })).json();
    assert.equal(text.object, "response");
    assert.equal(text.status, "completed");
    assert.match(text.id, /^resp_/);
    assert.equal(text.output[0].type, "message");
    assert.equal(text.output[0].content[0].text, "hello");
    assert.equal(text.usage.input_tokens, 9);
    assert.equal(text.usage.input_tokens_details.cached_tokens, 4);
    assert.equal(text.usage.output_tokens, 1);
    assert.equal(text.usage.total_tokens, 10);

    const tools = await (await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        input: "lookup",
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      }),
    })).json();
    assert.equal(tools.output.length, 2);
    assert.equal(tools.output[0].type, "function_call");
    assert.equal(tools.output[0].call_id, "call_1");
    assert.equal(tools.output[1].call_id, "call_2");
    assert.equal(tools.usage.output_tokens_details.reasoning_tokens, 2);

    const length = await (await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hi", max_output_tokens: 4 }),
    })).json();
    assert.equal(length.status, "incomplete");
    assert.deepEqual(length.incomplete_details, { reason: "max_output_tokens" });

    await close(proxy);
    await close(openai.server);

    const anthropic = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "cached" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 5,
        },
      }));
    });
    const anthropicProxy = createProxyServer(makeConfig(anthropic.port, {
      blobDir,
      dialect: "anthropic",
      baseUrl: `http://127.0.0.1:${anthropic.port}`,
    }));
    const anthropicPort = await listen(anthropicProxy);
    const cached = await (await fetch(`http://127.0.0.1:${anthropicPort}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    })).json();
    assert.equal(cached.usage.input_tokens, 55);
    assert.equal(cached.usage.input_tokens_details.cached_tokens, 40);
    assert.equal(cached.usage.output_tokens, 2);
    assert.equal(cached.usage.total_tokens, 57);
    await close(anthropicProxy);
    await close(anthropic.server);
  });

  it("streams Responses SSE with monotonic sequence numbers and separate parallel tool indexes", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({
        id: "1",
        choices: [{ index: 0, delta: { role: "assistant", content: "Plan." }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "1",
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"q\":" } },
              { index: 1, id: "call_2", type: "function", function: { name: "lookup", arguments: "{\"q\":" } },
            ],
          },
          finish_reason: null,
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "1",
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: "1}" } },
              { index: 1, function: { arguments: "2}" } },
            ],
          },
          finish_reason: null,
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: "1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const proxy = createProxyServer(makeConfig(upstream.port, { blobDir }));
    const port = await listen(proxy);
    const streamed = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        stream: true,
        input: "lookup",
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      }),
    });
    const sse = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.equal(sse.includes("data: [DONE]"), false);
    const events = parseSse(sse);
    assert.equal(events[0].event, "response.created");
    assert.equal(events[1].event, "response.in_progress");
    events.forEach((item, index) => {
      assert.equal(item.data.sequence_number, index);
      assert.equal(item.data.type, item.event);
    });
    const types = events.map((item) => item.event);
    const textDone = types.indexOf("response.output_item.done");
    const firstTool = types.indexOf("response.output_item.added", textDone);
    assert.ok(textDone > 0);
    assert.ok(firstTool > textDone);
    const toolAdds = events.filter((item) => item.event === "response.output_item.added" && item.data.item.type === "function_call");
    assert.equal(toolAdds.length, 2);
    assert.equal(toolAdds[0].data.output_index, 1);
    assert.equal(toolAdds[1].data.output_index, 2);
    const argDone = events.filter((item) => item.event === "response.function_call_arguments.done");
    assert.equal(argDone[0].data.arguments, "{\"q\":1}");
    assert.equal(argDone[1].data.arguments, "{\"q\":2}");
    const terminal = events[events.length - 1];
    assert.equal(terminal.event, "response.completed");
    assert.equal(terminal.data.response.usage.input_tokens, 12);
    assert.equal(terminal.data.response.usage.output_tokens, 6);
    assert.equal(terminal.data.response.output[1].arguments, "{\"q\":1}");
    assert.equal(terminal.data.response.output[2].arguments, "{\"q\":2}");
    await close(proxy);
    await close(upstream.server);
  });

  it("translates loop-guard blocks on /v1/responses for JSON and SSE", async () => {
    const upstream = await startMock((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({
            id: "1",
            choices: [{
              delta: { tool_calls: [{ index: 0, id: "c3", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
              finish_reason: "tool_calls",
            }],
          })}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "1",
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [{ id: "c3", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }));
      });
    });
    const proxy = createProxyServer(makeConfig(upstream.port, { blobDir }));
    const port = await listen(proxy);
    try {
      const repeated = {
        model: "auto",
        input: [
          { role: "user", content: "go" },
          { type: "function_call", call_id: "c1", name: "lookup", arguments: "{\"q\":1}" },
          { type: "function_call_output", call_id: "c1", output: "a" },
          { type: "function_call", call_id: "c2", name: "lookup", arguments: "{\"q\":1}" },
          { type: "function_call_output", call_id: "c2", output: "b" },
          { type: "function_call", call_id: "c3", name: "lookup", arguments: "{\"q\":1}" },
          { type: "function_call_output", call_id: "c3", output: "c" },
        ],
      };
      const history = await (await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(repeated),
      })).json();
      assert.equal(history.object, "response");
      assert.equal(history.status, "completed");
      assert.match(history.output[0].content[0].text, /BLOCKED: Loop detected/);

      // Codex polls a running command the same way, which is not a loop.
      const waiting = { model: "auto", input: repeated.input.map((item) => (item.type === "function_call" ? { ...item, name: "write_stdin" } : item)) };
      const waited = await (await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(waiting) })).text();
      assert.doesNotMatch(waited, /Loop detected/);

      const twoPrior = {
        model: "auto",
        stream: true,
        input: [
          { role: "user", content: "go" },
          { type: "function_call", call_id: "c1", name: "lookup", arguments: "{\"q\":1}" },
          { type: "function_call_output", call_id: "c1", output: "a" },
          { type: "function_call", call_id: "c2", name: "lookup", arguments: "{\"q\":1}" },
          { type: "function_call_output", call_id: "c2", output: "b" },
        ],
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      };
      const streamed = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(twoPrior),
      });
      const sse = await streamed.text();
      assert.match(sse, /BLOCKED: Loop detected/);
      assert.match(sse, /event: response.completed/);
      assert.equal(sse.includes("data: [DONE]"), false);
    } finally {
      await close(proxy);
      await close(upstream.server);
    }
  });

  it("enforces Host, Origin, PROXY_API_KEY, object body, and free-only gates on /v1/responses", async () => {
    const upstream = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    const proxy = createProxyServer(makeConfig(upstream.port, { blobDir, proxyApiKey: "sr_test_key_value_123456" }));
    const port = await listen(proxy);

    const rebound = await rawRequest(port, {
      path: "/v1/responses",
      method: "POST",
      headers: { host: "evil.example", "content-type": "application/json", authorization: "Bearer sr_test_key_value_123456" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    });
    assert.equal(rebound.status, 403);

    const csrf = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example", authorization: "Bearer sr_test_key_value_123456" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    });
    assert.equal(csrf.status, 403);

    const denied = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    });
    assert.equal(denied.status, 401);

    const nonObject = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sr_test_key_value_123456" },
      body: "null",
    });
    assert.equal(nonObject.status, 400);

    await close(proxy);

    const paid = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "paid", choices: [{ message: { role: "assistant", content: "paid" }, finish_reason: "stop" }] }));
    });
    const freeOnlyProxy = createProxyServer(makeConfig(paid.port, {
      blobDir,
      isFree: false,
      providers: [{
        id: "paid",
        dialect: "openai",
        baseUrl: `http://127.0.0.1:${paid.port}/v1`,
        apiKeyEnv: "MOCK_KEY",
        model: "mock-paid",
        isFree: false,
        supportsTools: true,
        supportsVision: true,
        enabled: true,
        inputCostPer1M: 1,
        outputCostPer1M: 1,
      }],
      waterfall: ["paid"],
    }));
    const freeOnlyPort = await listen(freeOnlyProxy);
    const blockedPaid = await fetch(`http://127.0.0.1:${freeOnlyPort}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stingy-free-only": "1" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    });
    assert.equal(blockedPaid.status, 429);
    assert.equal((await blockedPaid.json()).error.type, "free_only");
    await close(freeOnlyProxy);
    await close(paid.server);
    await close(upstream.server);
  });

  it("builds incomplete streaming terminals from assembled chat responses", () => {
    const sse = streamChatToResponsesSse({
      id: "chatcmpl-len",
      created: 1,
      model: "mock",
      choices: [{ message: { role: "assistant", content: "cut" }, finish_reason: "length" }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    }, "auto");
    const events = parseSse(sse);
    assert.equal(events.at(-1).event, "response.incomplete");
    assert.equal(events.at(-1).data.response.status, "incomplete");
    const converted = chatResponseToResponses({
      choices: [{ message: { role: "assistant", content: "BLOCKED: Loop detected: stop." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }, "auto");
    assert.match(converted.output[0].content[0].text, /BLOCKED: Loop detected/);
  });
});
