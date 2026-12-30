// Agents without StingyRoute's hooks: what the proxy can tell about them from their requests.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-watch-"));
process.env.STINGYROUTE_HOME = path.join(dir, "home");
const { readWork, resetWatch, watchAgent, watchedAgents } = await import("../src/agent-watch.js");
const { cardText, nowCards } = await import("../src/now.js");
const { resetFleet } = await import("../src/fleet.js");
const { DEFAULT_SETTINGS } = await import("../src/config.js");
const { createProxyServer } = await import("../src/server.js");
const { resetMemoryForTests, setStatePath } = await import("../src/state.js");

const system = { role: "system", content: "You are an agent.\nCurrent Working Directory: /work/shop" };
const user = (content) => ({ role: "user", content });
let ids = 0;
const step = (name, args, content = "ok") => {
  const id = `c${ids += 1}`;
  return [{ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, { role: "tool", tool_call_id: id, content }];
};
const edit = (file = "src/cart.js") => step("write_to_file", { path: file, content: "x" });
const work = (...steps) => readWork([system, user("add a cart"), ...steps.flat()], "/work/shop");

describe("reading an agent's work from its requests", () => {
  it("says whether something was tried out after the last change", () => {
    assert.deepEqual(work(edit()), { files: ["src/cart.js"], unnamed: false, tested: "no", check: "" });
    assert.equal(work(edit(), step("execute_command", { command: "npm test" }, "Exit code: 0\n12 passed")).tested, "yes");
    assert.equal(work(edit(), step("bash", { command: "npm test" }, "12 passed")).tested, "ran", "without an exit code it does not say passed");
    assert.equal(work(edit(), step("bash", { command: "npm test" }, "3 failed, 9 passed")).tested, "failed");
    assert.equal(work(edit(), step("run_shell_command", { command: "npm test" }, "Exit code: 1")).tested, "failed");
    assert.equal(work(edit(), step("bash", { command: "npm test" }, "12 passed"), edit("src/b.js")).tested, "no", "changed again after the test");
  });
  it("does not count a test run without any tests", () => {
    for (const output of ["ℹ tests 0\nℹ pass 0\nℹ fail 0", "TAP version 13\n1..0\n# tests 0\n# pass 0", "No tests found, exiting with code 0", "collected 0 items\n\n=== no tests ran in 0.01s ===", "  0 passing (1ms)", "No test files found, exiting with code 0", "running 0 tests\n\ntest result: ok. 0 passed; 0 failed"]) assert.equal(work(edit(), step("bash", { command: "npm test" }, output)).tested, "no", output);
    for (const output of ["ℹ tests 10\nℹ pass 10\nℹ fail 0", "10 passing (1ms)", "running 0 tests\ntest result: ok. 0 passed\nrunning 3 tests\ntest result: ok. 3 passed"]) assert.equal(work(edit(), step("bash", { command: "npm test" }, output)).tested, "ran", output);
  });
  it("knows patches, several names for the same tool, and commands that write", () => {
    assert.deepEqual(work(step("apply_patch", { input: "*** Begin Patch\n*** Update File: a.js\n*** Add File: b.js\n*** End Patch" })).files, ["a.js", "b.js"]);
    assert.deepEqual(work(step("developer__text_editor", { command: "write", path: "a.js" }), step("mcp__fs__edit_file", { path: "b.js" })).files, ["a.js", "b.js"]);
    assert.equal(work(step("bash", { command: "sed -i s/a/b/ src/a.js" })).unnamed, true);
  });
  it("leaves out notes, failed edits, reading, and earlier requests", () => {
    assert.equal(work(edit("README.md")).tested, "");
    assert.deepEqual(work(step("edit", { filePath: "a.js" }, "Error: oldString not found")).files, []);
    assert.deepEqual(work(step("read", { filePath: "a.js" }), step("todowrite", { path: "x" })).files, []);
    assert.deepEqual(readWork([system, user("one"), ...edit(), { role: "assistant", content: "done" }, user("thanks")]).files, []);
  });
});

describe("watching", () => {
  beforeEach(resetWatch);
  const identity = { client: "conversation", session: "one", agentId: "", requestClass: "" };
  const about = { headers: { "user-agent": "opencode/1.2 ai-sdk" }, tools: [{}], messages: [system, user("go"), ...edit()] };
  it("ignores titles, helpers and side requests", () => {
    watchAgent(identity, { ...about, tools: [] });
    watchAgent({ ...identity, agentId: "helper" }, about);
    watchAgent({ ...identity, requestClass: "auxiliary" }, about);
    watchAgent(null, about);
    assert.deepEqual(watchedAgents(), []);
  });
  it("shows a card, and leaves sessions with hooks to the hooks", () => {
    watchAgent(identity, { ...about, now: 1000 });
    const [card] = nowCards({ watched: watchedAgents(), now: 61000 });
    const { title, status, lines } = cardText(card);
    assert.equal(title, "shop · OpenCode");
    assert.equal(status, "Working (1 minute)");
    assert.deepEqual(lines, [["Changed", "1 file: src/cart.js"], ["Tested", "not since the last change"]]);
    assert.equal(nowCards({ watched: watchedAgents(), now: 1000 + 6 * 60000 })[0].state, "quiet");
    const hooked = { session: "one", target: "claude", root: "/work/shop", state: "working", startedAt: 1000, at: 1000, files: [], extra: [] };
    assert.deepEqual(nowCards({ entries: [hooked], watched: watchedAgents(), now: 2000 }).map((item) => item.agent), ["Claude"]);
  });
  it("keeps a bounded number", () => {
    for (let i = 0; i < 80; i += 1) watchAgent({ ...identity, session: `s${i}` }, about);
    assert.equal(watchedAgents().length, 50);
  });
});

describe("through the proxy", () => {
  let proxy;
  let upstream;
  let port;
  let answer;
  const log = console.log;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  before(async () => {
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    console.log = () => {};
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const { stream } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const base = { id: "x", model: "m" };
        const usage = { prompt_tokens: 10, completion_tokens: 5 };
        const finish = answer.tool_calls ? "tool_calls" : "stop";
        if (!stream) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ ...base, choices: [{ index: 0, message: { role: "assistant", ...answer }, finish_reason: finish }], usage }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = { role: "assistant", ...answer, ...(answer.tool_calls ? { tool_calls: answer.tool_calls.map((call, index) => ({ index, ...call })) } : {}) };
        res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\ndata: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`);
      });
    });
    const upstreamPort = await listen(upstream);
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS },
      profiles: { auto: { waterfall: ["mock"] } },
      providers: [{ id: "mock", name: "mock", model: "m", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "", keyOptional: true, allowInsecureHttp: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1, contextWindow: 100000, supportsTools: true }],
      runtime: { host: "127.0.0.1", maxBodyBytes: 1e6 },
    });
    port = await listen(proxy);
  });
  after(async () => {
    console.log = log;
    await close(proxy);
    await close(upstream);
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  beforeEach(() => { resetWatch(); resetFleet(); });

  const CALL = { content: null, tool_calls: [{ id: "n1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"z.js\"}" } }] };
  const fn = { name: "write_to_file", description: "w", parameters: { type: "object", properties: { path: { type: "string" } } } };
  const FORMATS = {
    "chat completions": ["/v1/chat/completions", { messages: [system, user("add a cart"), { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "write_to_file", arguments: "{\"path\":\"src/cart.js\"}" } }] }, { role: "tool", tool_call_id: "a", content: "ok" }], tools: [{ type: "function", function: fn }] }],
    "Anthropic messages": ["/v1/messages", { max_tokens: 100, system: system.content, messages: [user("add a cart"), { role: "assistant", content: [{ type: "tool_use", id: "a", name: "write_to_file", input: { path: "src/cart.js" } }] }, user([{ type: "tool_result", tool_use_id: "a", content: "ok" }])], tools: [{ name: fn.name, description: "w", input_schema: fn.parameters }] }],
    responses: ["/v1/responses", { instructions: system.content, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "add a cart" }] }, { type: "function_call", call_id: "a", name: "write_to_file", arguments: "{\"path\":\"src/cart.js\"}" }, { type: "function_call_output", call_id: "a", output: "ok" }], tools: [{ type: "function", ...fn }] }],
  };
  for (const [format, [url, body]] of Object.entries(FORMATS)) for (const stream of [false, true]) {
    it(`follows ${format}${stream ? ", streamed" : ""}`, async () => {
      const cards = async () => (await (await fetch(`http://127.0.0.1:${port}/api/now`)).json()).cards.map((card) => ({ ...card, lines: Object.fromEntries(card.text.lines) }));
      const send = async () => {
        const response = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { "content-type": "application/json", "x-stingy-agent": "my-cline" }, body: JSON.stringify({ model: "auto", stream, ...body }) });
        assert.equal(response.status, 200, await response.clone().text());
        return response.text();
      };
      answer = CALL;
      assert.match(await send(), /read_file/);
      let list = await cards();
      assert.equal(list.length, 1, "one card, also with the spending known");
      assert.equal(list[0].text.title, "shop · my-cline");
      assert.equal(list[0].state, "working");
      assert.equal(list[0].lines.Changed, "1 file: src/cart.js");
      assert.equal(list[0].lines.Tested, "not since the last change");
      assert.ok(list[0].lines.Spent);
      answer = { content: "All done" };
      assert.match(await send(), /All done/);
      list = await cards();
      assert.deepEqual(list.map((card) => card.state), ["done"]);
    });
  }
});
