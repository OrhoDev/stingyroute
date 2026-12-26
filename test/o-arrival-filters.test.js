import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { arrivalFiltersEnabled, filterArrivals, filterResult, resetArrivalFilters } from "../src/arrival-filters.js";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, flushStateSync } from "../src/state.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { estimateTokensFromText } from "../src/optimizer.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "phase3", "o");
const fixtures = fs.readdirSync(FIXTURES).sort().map((file) => JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")));
const fixture = (name) => fixtures.find((item) => item.name === name);
const ON = { STINGYROUTE_ARRIVAL_FILTERS: "1" };
const PYTEST = fixture("pytest").output;
const SECOND = PYTEST.replaceAll("test_orders", "test_invoices");

const callOf = (item) => ({ id: "c1", name: item.tool, arguments: item.command ? { command: item.command } : {} });
const bash = (command) => ({ id: "c1", name: "Bash", arguments: { command } });
const blobIn = (text) => /blob:([0-9a-f]{16})/.exec(text)[1];

// History builders. Each turn is one tool call and its result.
const anthropic = (outputs, extra = {}) => ({
  model: "claude-sonnet-5-6",
  max_tokens: 100,
  metadata: { user_id: "session-a" },
  ...extra,
  messages: [{ role: "user", content: "run the tests" }, ...outputs.flatMap((output, i) => [
    { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "pytest -v" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: output }] },
  ])],
});
const chat = (outputs) => ({
  model: "cheap/mock-cheap",
  prompt_cache_key: "session-c",
  messages: [{ role: "user", content: "run the tests" }, ...outputs.flatMap((output, i) => [
    { role: "assistant", content: null, tool_calls: [{ id: `t${i}`, type: "function", function: { name: "bash", arguments: '{"command":"pytest -v"}' } }] },
    { role: "tool", tool_call_id: `t${i}`, content: output },
  ])],
});
const responses = (outputs) => ({
  model: "gpt-6.2-sol",
  stream: true,
  prompt_cache_key: "session-r",
  input: [{ role: "user", content: "run the tests" }, ...outputs.flatMap((output, i) => [
    { type: "function_call", call_id: `t${i}`, name: "exec_command", arguments: '{"cmd":"pytest -v"}' },
    { type: "function_call_output", call_id: `t${i}`, output: `Exit code: 1\nOutput:\n${output}` },
  ])],
});
const gemini = (outputs) => ({
  contents: [{ role: "user", parts: [{ text: "run the tests" }] }, ...outputs.flatMap((output) => [
    { role: "model", parts: [{ functionCall: { name: "run_shell_command", args: { command: "pytest -v" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "run_shell_command", response: { output } } }] },
  ])],
});

let dir;
let blobDir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-arrival-"));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  resetArrivalFilters();
  blobDir = fs.mkdtempSync(path.join(dir, "blobs-"));
});

const run = (body, options = {}) => filterArrivals(body, { blobDir, env: ON, ...options }).body;

describe("arrival filters per family", () => {
  for (const item of fixtures) {
    it(item.name, () => {
      const result = filterResult(item.output, callOf(item));
      assert.ok(result, "not filtered");
      for (const line of item.mustKeep) assert.ok(result.text.includes(line), `lost: ${line}`);
      assert.match(result.text, /\[truncated; blob:([0-9a-f]{16}); read_blob id=blob:\1 mode=lines start_line=1 end_line=80\]$/);
      assert.ok(Buffer.byteLength(result.text) < Buffer.byteLength(item.output) / 2);
      assert.equal(filterResult(item.output, callOf(item)).text, result.text);
    });
  }

  it("reports token reduction per family", (t) => {
    const totals = {};
    for (const item of fixtures) {
      const total = (totals[item.family] ||= { before: 0, after: 0 });
      total.before += estimateTokensFromText(item.output);
      total.after += estimateTokensFromText(filterResult(item.output, callOf(item)).text);
    }
    for (const [family, { before: from, after: to }] of Object.entries(totals)) {
      t.diagnostic(`${family}: ${from} -> ${to} estimated tokens (${(((from - to) / from) * 100).toFixed(1)}% fewer)`);
    }
  });

  it("keeps the raw output in the blob", () => {
    const sent = run(anthropic([PYTEST])).messages[2].content[0].content;
    assert.equal(fs.readFileSync(path.join(blobDir, `${blobIn(sent)}.txt`), "utf8"), PYTEST);
  });
});

describe("arrival filters leave these alone", () => {
  const unchanged = (body, options) => assert.equal(filterArrivals(body, { blobDir, env: ON, ...options }).body, body);

  it("is off by default", () => {
    assert.equal(arrivalFiltersEnabled({}), false);
    unchanged(anthropic([PYTEST]), { env: {} });
  });

  it("file reads, printed files, diffs and unnamed calls", () => {
    assert.equal(filterResult(PYTEST, { name: "Read", arguments: { file_path: "a.log" } }), null);
    for (const command of ["cat pytest.py", "cd x && cat notes.txt && pytest", "git diff", "bash -lc 'x'; head -200 t.py"]) {
      assert.equal(filterResult(PYTEST, bash(command)), null, command);
    }
    assert.equal(filterResult(PYTEST, { name: "shell", arguments: { command: ["bash", "-lc", "cat a.py"] } }), null);
    assert.equal(filterResult(`diff --git a/x b/x\n@@ -1 +1 @@\n${PYTEST}`, bash("npm test")), null);
    assert.equal(filterResult(PYTEST, undefined), null);
  });

  it("output from a command that is not a runner", () => {
    assert.equal(filterResult(PYTEST, bash("python show_report.py")), null);
  });

  it("small, already filtered and image results", () => {
    assert.equal(filterResult(PYTEST.slice(0, 1400), bash("pytest")), null);
    assert.equal(filterResult(`${PYTEST}\n[truncated; full raw output saved: blob:0123456789abcdef]`, bash("pytest")), null);
    assert.equal(filterResult(`${PYTEST}\n[StingyRoute compacted this output]`, bash("pytest")), null);
    unchanged(anthropic([[{ type: "text", text: PYTEST }, { type: "image", source: { type: "base64", data: "AA==", media_type: "image/png" } }]]));
  });

  it("safeguards and fallback_check requests", () => {
    unchanged(anthropic([PYTEST], { safeguards: { mode: "auto" } }));
    unchanged(anthropic([PYTEST], { metadata: { user_id: '{"fallback_check":1}' } }));
  });

  it("MCP records when the client has no read_blob", () => {
    const item = fixture("mcp-records");
    const withCall = (tools) => {
      const next = { ...chat([item.output]), tools };
      next.messages[1].tool_calls[0].function = { name: item.tool, arguments: "{}" };
      return next;
    };
    unchanged(withCall([]));
    resetArrivalFilters();
    const sent = run(withCall([{ type: "function", function: { name: "mcp__stingyroute__read_blob" } }]));
    assert.match(sent.messages[2].content, /"_omitted"/);
  });

  it("records nested in an object, and records that are all failures", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: i, ok: i !== 30, note: "x".repeat(60) }));
    const nested = filterResult(JSON.stringify({ total: 60, items: rows }), { name: "mcp__db__query", arguments: {} });
    const value = JSON.parse(nested.text.split("\n")[0]);
    assert.equal(value.total, 60);
    assert.ok(value.items.some((row) => row.id === 30));
    const failing = JSON.stringify(rows.map((row) => ({ ...row, ok: false })));
    assert.equal(filterResult(failing, { name: "mcp__db__query", arguments: {} }), null);
  });
});

const shapes = {
  anthropic: { build: anthropic, pick: (body, i) => body.messages[2 + i * 2].content[0].content },
  chat: { build: chat, pick: (body, i) => body.messages[2 + i * 2].content },
  responses: { build: responses, pick: (body, i) => body.input[2 + i * 2].output },
  gemini: { build: gemini, pick: (body, i) => body.contents[2 + i * 2].parts[0].functionResponse.response.output },
};

describe("arrival filter replay", () => {
  for (const [name, { build, pick }] of Object.entries(shapes)) {
    it(`${name}: resends get identical bytes, before and after a restart`, () => {
      const first = run(build([PYTEST]));
      const filtered = pick(first, 0);
      assert.ok(filtered.length < pick(build([PYTEST]), 0).length);
      const second = run(build([PYTEST, SECOND]));
      assert.equal(pick(second, 0), filtered);
      resetArrivalFilters();
      const third = run(build([PYTEST, SECOND, "short"]));
      assert.equal(pick(third, 0), filtered);
      assert.equal(pick(third, 1), pick(second, 1));
    });
  }

  it("never rewrites a result that was already forwarded in full", () => {
    const off = filterArrivals(anthropic([PYTEST]), { blobDir, env: {} }).body;
    assert.equal(off.messages[2].content[0].content, PYTEST);
    // Switched on mid-session: the old result stays, and so does a later identical one under a reused call id.
    const body = anthropic([PYTEST, "ok", PYTEST]);
    body.messages[5].content[0].tool_use_id = body.messages[6].content[0].tool_use_id = "t0";
    assert.equal(filterArrivals(body, { blobDir, env: ON }).body, body);
  });

  it("filters only the results that answer the latest model turn", () => {
    const sent = run(anthropic([PYTEST, SECOND]));
    assert.equal(sent.messages[2].content[0].content, PYTEST);
    assert.notEqual(sent.messages[4].content[0].content, SECOND);
  });

  it("writes a pruned blob again on replay", () => {
    const id = blobIn(run(anthropic([PYTEST])).messages[2].content[0].content);
    fs.rmSync(path.join(blobDir, `${id}.txt`));
    run(anthropic([PYTEST, "ok"]));
    assert.ok(fs.existsSync(path.join(blobDir, `${id}.txt`)));
  });

  it("forwards the original, then and later, when the blob cannot be written", () => {
    const blocked = path.join(blobDir, "not-a-directory");
    fs.writeFileSync(blocked, "x");
    const log = console.log;
    console.log = () => {};
    try {
      const body = anthropic([PYTEST]);
      assert.equal(filterArrivals(body, { blobDir: blocked, env: ON }).body, body);
      assert.equal(run(anthropic([PYTEST, "ok"])).messages[2].content[0].content, PYTEST);
    } finally {
      console.log = log;
    }
  });
});

describe("arrival filters through the proxy", () => {
  const seen = [];
  let upstream;
  let proxy;
  let port;
  const log = console.log;

  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
  const post = (url, headers, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

  before(async () => {
    process.env.STINGYROUTE_ARRIVAL_FILTERS = "1";
    process.env.ARRIVAL_MOCK_KEY = "mock-key";
    console.log = () => {};
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "1", object: "chat.completion", model: "mock-cheap", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
      });
    });
    const upstreamPort = await listen(upstream);
    const provider = { id: "cheap", model: "mock-cheap", apiKeyEnv: "ARRIVAL_MOCK_KEY", isFree: true, cacheSafe: true, supportsTools: true, supportsSystemRole: true, enabled: true, inputCostPer1M: 0, outputCostPer1M: 0, resetUtcHour: 0 };
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, loopThreshold: 50, requestTimeoutMs: 5000, subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true, codex: true } },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cheap", "google"] } },
      providers: [
        { ...provider, dialect: "openai", baseUrl: `http://127.0.0.1:${upstreamPort}/v1` },
        { ...provider, id: "google", model: "gemini-helium", dialect: "gemini", baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta` },
      ],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "proxy-blobs"), dailyBudgetDefault: 1, anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}`, codexPassthroughUrl: `http://127.0.0.1:${upstreamPort}` },
    });
    port = await listen(proxy);
  });

  after(async () => {
    await close(proxy);
    await close(upstream);
    flushStateSync();
    console.log = log;
    delete process.env.STINGYROUTE_ARRIVAL_FILTERS;
    delete process.env.ARRIVAL_MOCK_KEY;
  });

  const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from('{"iss":"https://auth.openai.com"}').toString("base64url")}.sig`;
  const paths = {
    "routed chat": { url: "/v1/chat/completions", headers: {}, shape: shapes.chat, sent: (body) => body.messages.filter((msg) => msg.role === "tool").map((msg) => msg.content) },
    "routed responses": { url: "/v1/responses", headers: {}, shape: { build: (o) => ({ ...responses(o), stream: false, prompt_cache_key: "session-rr", model: "cheap/mock-cheap" }) }, sent: (body) => body.messages.filter((msg) => msg.role === "tool").map((msg) => msg.content) },
    "claude passthrough": { url: "/v1/messages", headers: { authorization: "Bearer oauth-token", "anthropic-beta": "oauth-2025-04-20" }, shape: shapes.anthropic, sent: (body) => body.messages.flatMap((msg) => (Array.isArray(msg.content) ? msg.content : [])).filter((block) => block.type === "tool_result").map((block) => block.content) },
    "codex passthrough": { url: "/v1/responses", headers: { authorization: `Bearer ${jwt}`, "chatgpt-account-id": "a" }, shape: shapes.responses, sent: (body) => body.input.filter((item) => item.type === "function_call_output").map((item) => item.output) },
    "gemini native": { url: "/v1beta/models/gemini-helium:generateContent", headers: { "x-goog-api-key": "client-key" }, shape: shapes.gemini, sent: (body) => body.contents.flatMap((turn) => turn.parts).filter((part) => part.functionResponse).map((part) => part.functionResponse.response.output) },
  };

  // Gradle output, which the older same-protocol trimmers leave long.
  const GRADLE = fixture("gradle").output;
  const NEXT = GRADLE.replaceAll(":module", ":part");
  const build = (shape, outputs) => JSON.parse(JSON.stringify(shape.build(outputs)).replaceAll("pytest -v", "./gradlew build"));

  for (const [name, { url, headers, shape, sent }] of Object.entries(paths)) {
    it(`${name}: forwards the same bytes on every turn`, async () => {
      seen.length = 0;
      const turns = [[GRADLE], [GRADLE, NEXT], [GRADLE, NEXT, "done"]];
      for (const outputs of turns) assert.equal(await post(url, headers, build(shape, outputs)), 200);
      const forwarded = seen.map((raw) => sent(JSON.parse(raw)));
      assert.equal(forwarded.length, 3);
      assert.match(forwarded[0][0], /progress lines omitted[\s\S]*blob:[0-9a-f]{16}/);
      assert.equal(forwarded[1][0], forwarded[0][0]);
      assert.deepEqual(forwarded[2].slice(0, 2), forwarded[1]);
      assert.ok(forwarded[1][1].length < NEXT.length);
    });
  }

  it("claude passthrough: leaves output the regular trimmer already shortens to that trimmer", async () => {
    seen.length = 0;
    const body = (id) => anthropic([PYTEST], { metadata: { user_id: id } });
    await post("/v1/messages", paths["claude passthrough"].headers, body("dup-1"));
    process.env.STINGYROUTE_ARRIVAL_FILTERS = "0";
    await post("/v1/messages", paths["claude passthrough"].headers, body("dup-2"));
    process.env.STINGYROUTE_ARRIVAL_FILTERS = "1";
    assert.equal(seen[0].replace("dup-1", "dup-2"), seen[1]);
    assert.ok(seen[0].length < JSON.stringify(body("dup-1")).length);
  });

  it("claude passthrough: a safeguards request goes out as received", async () => {
    seen.length = 0;
    const body = anthropic([PYTEST], { safeguards: { mode: "auto" }, metadata: { user_id: "session-g" } });
    await post("/v1/messages", paths["claude passthrough"].headers, body);
    process.env.STINGYROUTE_ARRIVAL_FILTERS = "0";
    await post("/v1/messages", paths["claude passthrough"].headers, body);
    process.env.STINGYROUTE_ARRIVAL_FILTERS = "1";
    assert.deepEqual(seen, [JSON.stringify(body), JSON.stringify(body)]);
  });
});
