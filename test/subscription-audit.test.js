// Regression tests for the subscription passthrough audit.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/server.js";
import { setStatePath, loadState, resetMemoryForTests, reservedBudgetKeyCount } from "../src/state.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { canOffload, claudeSubRoute } from "../src/passthrough-claude.js";
import { codexSubRoute } from "../src/passthrough-codex.js";
import { spliceJson } from "../src/passthrough-common.js";
import { hasForwardingHeaders } from "../src/net-guard.js";
import { redactLogText } from "../src/redact.js";
import { optimizeNativeAnthropicTrailing, optimizeRequest } from "../src/optimizer.js";
import { anthropicRequestToOpenAI } from "../src/adapters/anthropic-front.js";
import { openaiToAnthropic } from "../src/adapters/anthropic-up.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_URL = new URL("../src/state.js", import.meta.url).href;
const PROVIDER_KEY = "provider-own-key-123456";
const OAUTH = "sk-ant-oat01-SUBSCRIPTION-SECRET";
const jwt = (payload) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
const CHATGPT = jwt({ iss: "https://auth.openai.com" });

let dir;
let first;
let cheap;
let proxy;
let port;
let firstReply;
let cheapReply;
const seen = [];
const routed = [];
const originalLog = console.log;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections();
  server.close(resolve);
});

async function until(check) {
  const end = Date.now() + 5000;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), "condition not reached");
}

function mock(store, respond) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      store.push({ url: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
      respond(req, res);
    });
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function chat(message) {
  return { id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } };
}

function makeConfig({ offload = false, provider = {}, runtime = {} } = {}) {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: { claude: true, codex: true, cacheSafeOnly: true, offloadHints: { enabled: offload, classes: ["auxiliary"], agentTypes: ["Explore"], targetModel: "auto" } },
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cheap"] } },
    providers: [{ id: "cheap", dialect: "openai", baseUrl: `http://127.0.0.1:${cheap.address().port}/v1`, apiKeyEnv: "SUB_AUDIT_KEY", model: "mock-cheap", isFree: true, supportsTools: true, enabled: true, inputCostPer1M: 0, outputCostPer1M: 0, ...provider }],
    runtime: {
      host: "127.0.0.1",
      proxyApiKey: "",
      tunnel: false,
      maxBodyBytes: 1e6,
      blobSpilloverDir: path.join(dir, "blobs"),
      dailyBudgetDefault: 1,
      anthropicPassthroughUrl: `http://127.0.0.1:${first.address().port}`,
      codexPassthroughUrl: `http://127.0.0.1:${first.address().port}`,
      ...runtime,
    },
  };
}

async function start(options) {
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

const claudeHeaders = (extra = {}) => ({ authorization: `Bearer ${OAUTH}`, "anthropic-beta": "oauth-2025-04-20", ...extra });
const auxiliary = () => claudeHeaders({ "x-claude-code-request-class": "auxiliary" });
const hello = { model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] };

describe("subscription passthrough audit", () => {
  before(async () => {
    process.env.SUB_AUDIT_KEY = PROVIDER_KEY;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-sub-audit-"));
    setStatePath(path.join(dir, "state.json"));
    first = mock(seen, (req, res) => firstReply(req, res));
    cheap = mock(routed, (req, res) => cheapReply(req, res));
    await listen(first);
    await listen(cheap);
  });

  after(async () => {
    delete process.env.SUB_AUDIT_KEY;
    await close(first);
    await close(cheap);
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    fs.rmSync(path.join(dir, "state.json"), { force: true });
    seen.length = 0;
    routed.length = 0;
    console.log = () => {};
    firstReply = (req, res) => sendJson(res, 200, { id: "native" });
    cheapReply = (req, res) => sendJson(res, 200, chat({ content: "cheap" }));
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
  });

  describe("credentials", () => {
    it("never treats StingyRoute or provider keys as a Claude or ChatGPT login", () => {
      const config = makeConfig();
      const keys = ["sr_0123456789abcdef0123456789abcdef", "sk-or-v1-abcdef", "sk-proj-abcdef", "sk-ant-api03-abcdef", "gsk_abcdef", "AIzaabcdef", PROVIDER_KEY, "two words"];
      for (const key of keys) {
        assert.equal(claudeSubRoute({ method: "POST", headers: claudeHeaders({ authorization: `Bearer ${key}` }) }, "/v1/messages", config), "", key);
        assert.equal(codexSubRoute({ method: "POST", headers: { authorization: `Bearer ${key}`, "chatgpt-account-id": "a" } }, "/v1/responses", config), "", key);
        assert.equal(codexSubRoute({ method: "POST", headers: { "x-inference-authorization": `Bearer ${key}` } }, "/v1/responses", config), "", key);
      }
      assert.equal(claudeSubRoute({ method: "POST", headers: claudeHeaders() }, "/v1/messages", config), "messages");
    });

    it("sends a JWT to ChatGPT only when OpenAI issued it", () => {
      const route = (token, extra = {}) => codexSubRoute({ method: "POST", headers: { authorization: `Bearer ${token}`, ...extra } }, "/v1/responses", makeConfig());
      assert.equal(route(CHATGPT), "responses");
      assert.equal(route(jwt({ iss: "https://auth.openai.com/" })), "responses");
      assert.equal(route(jwt({ iss: "https://sso.corp.example" })), "");
      assert.equal(route(jwt({ iss: "https://auth.openai.com.evil.example" })), "");
      assert.equal(route(jwt({ iss: "https://sso.corp.example" }), { "chatgpt-account-id": "a" }), "");
      assert.equal(route(jwt({ sub: "no issuer" })), "");
    });

    it("hides a provider key that an upstream error quotes", async () => {
      await start();
      for (const status of [401, 422]) {
        cheapReply = (req, res) => sendJson(res, status, { error: { message: `Invalid key ${PROVIDER_KEY}` } });
        for (const stream of [false, true]) {
          const res = await post("/v1/chat/completions", {}, JSON.stringify({ model: "auto", stream, messages: hello.messages }));
          assert.match(res.text, /Invalid key \[REDACTED_SECRET\]/);
          assert.doesNotMatch(res.text, /provider-own-key/);
        }
      }
      assert.doesNotMatch(redactLogText("key sr_0123456789abcdef0123456789abcdef"), /sr_0/);
    });

    it("recognizes more proxies and tunnels as forwarded traffic", () => {
      for (const name of ["via", "x-forwarded", "x-forwarded-server", "true-client-ip", "x-client-ip", "cf-ray", "x-forwarded-for", "forwarded"]) {
        assert.equal(hasForwardingHeaders({ headers: { [name]: "x" } }), true, name);
      }
      assert.equal(hasForwardingHeaders({ headers: { host: "127.0.0.1", "user-agent": "claude-cli" } }), false);
    });
  });

  describe("protocol fidelity", () => {
    it("forwards a compressed Claude body as raw bytes", async () => {
      await start();
      const body = zlib.gzipSync(JSON.stringify(hello));
      await post("/v1/messages", claudeHeaders({ "content-encoding": "gzip" }), body);
      assert.ok(seen[0].bytes.equals(body));
      assert.equal(seen[0].headers["content-encoding"], "gzip");
    });

    it("changes only the trimmed text and keeps every other byte of both protocols", async () => {
      await start();
      const input = '{"id":12345678901234567890, "b":1.0,"1":"\\u00e9 \\"q\\" \\\\"}';
      const output = (text) => `"${text}"`;
      const claude = (text) => `{ "model":"m", "tools":[{"name":"Bash","input_schema":{"b":1,"1":2}}],
        "messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"Bash","input":${input}}]},
        {"role":"user","content":[ {"type":"tool_result","tool_use_id":"t","content":[{"type":"text","text":${output(text)}, "cache_control":{"type":"ephemeral"}}]} ]}] , "max_tokens":1.0}`;
      await post("/v1/messages", claudeHeaders(), claude("\\u001b[31mred\\u001b[0m"));
      assert.equal(seen[0].bytes.toString(), claude("red"));

      const codex = (text) => `{"model":"m","input":[ {"type":"function_call","call_id":"c","name":"shell","arguments":"{}","x":${input}},
        {"type":"function_call_output","call_id":"c","output":${output(text)}} ],"stream":false }`;
      await post("/v1/responses", { authorization: `Bearer ${CHATGPT}` }, codex("\\u001b[31mred\\u001b[0m"));
      assert.equal(seen[1].bytes.toString(), codex("red"));
      assert.ok(loadState().totals.claudeSubTokensStripped >= 0);
    });

    it("gives up on JSON it cannot follow instead of sending something wrong", () => {
      const run = (text, edit) => {
        const value = JSON.parse(text);
        return spliceJson(text, value, edit(value));
      };
      assert.equal(run('{"a":["x", "y\\\\"],"b":[1,{"c":"}]"}]}', (v) => ({ ...v, a: [v.a[0], "z"] })), '{"a":["x", "z"],"b":[1,{"c":"}]"}]}');
      assert.equal(run('{"a":"x","a":"y"}', (v) => ({ ...v, a: "z" })), null);
      assert.equal(run('{"a":"x"}', (v) => ({ ...v, extra: "z" })), null);
      assert.equal(run('{"a":["x"]}', () => ({ a: ["x", "y"] })), null);
      assert.equal(run('{"a":1}', () => ({ a: 2 })), null);
    });

    it("never trims a text block to nothing or cuts an emoji in half", () => {
      const trim = (text, settings = {}) => optimizeNativeAnthropicTrailing({
        messages: [
          { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text }] }] },
        ],
      }, settings, { compression: "light", blobSpilloverDir: path.join(dir, "blobs") }).body.messages[1].content[0].content[0].text;
      assert.equal(trim("\x1b[0m"), "\x1b[0m");
      for (const singleToolMaxChars of [9, 10]) assert.ok(trim("a".repeat(9) + "😀".repeat(9), { singleToolMaxChars }).isWellFormed());

      const messages = [
        { role: "assistant", tool_calls: [{ id: "t", function: { name: "run", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t", content: "a".repeat(9) + "😀".repeat(9) },
      ];
      const routedBody = optimizeRequest({ messages }, { id: "p", isFree: true }, { singleToolMaxChars: 10 }, { compression: "aggressive" }, { blobSpilloverDir: path.join(dir, "blobs") }).body;
      assert.match(routedBody.messages[1].content, /truncated/);
      assert.ok(routedBody.messages[1].content.isWellFormed());
    });

    it("keeps top-level and tool cache_control on the routed Anthropic path", () => {
      const mark = { type: "ephemeral", ttl: "1h" };
      const chatBody = anthropicRequestToOpenAI({ ...hello, max_tokens: 5, cache_control: mark, tools: [{ name: "a", input_schema: {}, cache_control: mark }] });
      const run = (provider) => optimizeRequest(chatBody, { id: "p", model: "m", ...provider }, {}, { compression: "off" }, { blobSpilloverDir: path.join(dir, "blobs") }).body;
      const sent = openaiToAnthropic(run({ dialect: "anthropic" }), { model: "m" });
      assert.deepEqual(sent.cache_control, mark);
      assert.deepEqual(sent.tools[0].cache_control, mark);
      // Providers without cache marks may reject unknown fields.
      assert.doesNotMatch(JSON.stringify(run({ dialect: "openai" })), /cache_control/);
    });

    it("ignores null counts in message_delta", async () => {
      await start();
      firstReply = (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":90}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":5,"input_tokens":null,"cache_read_input_tokens":null}}\n\n');
      };
      await post("/v1/messages", claudeHeaders(), JSON.stringify({ ...hello, stream: true }));
      const { totals } = loadState();
      assert.deepEqual([totals.claudeSubInputTokens, totals.claudeSubCacheReadTokens, totals.claudeSubOutputTokens], [10, 90, 5]);
    });
  });

  describe("offloading", () => {
    it("keeps turns that need Anthropic-only features on the subscription", async () => {
      await start({ offload: true });
      const turns = [
        { ...hello, tools: [{ type: "web_search_20250305", name: "web_search" }] },
        { ...hello, output_config: { format: { type: "json_schema", schema: {} } } },
        { ...hello, mcp_servers: [{ url: "https://x" }] },
        { ...hello, messages: [{ role: "user", content: [{ type: "search_result", content: [] }] }] },
        { ...hello, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "tool_reference" }] }] }] },
        { ...hello, tools: [{ name: "ToolSearch", input_schema: {} }, { name: "mcp__x__y", input_schema: {}, defer_loading: true }] },
      ];
      for (const turn of turns) await post("/v1/messages", auxiliary(), JSON.stringify(turn));
      assert.equal(routed.length, 0);
      assert.equal(seen.length, turns.length);
      assert.equal(canOffload({ ...hello, tools: [{ name: "Read", input_schema: {} }, { type: "custom", name: "x" }], output_config: { effort: "low" } }), true);
      await post("/v1/messages", auxiliary(), JSON.stringify(hello));
      assert.equal(routed.length, 1);
    });

    it("does not block a polling turn whose output keeps changing", async () => {
      await start({ offload: true });
      const messages = [{ role: "user", content: "watch the build" }];
      for (let i = 0; i < 4; i += 1) {
        messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "status" } }] });
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: `step ${i}` }] });
      }
      const res = await post("/v1/messages", auxiliary(), JSON.stringify({ ...hello, messages }));
      assert.equal(JSON.parse(res.text).id, "native");
      assert.equal(loadState().totals.loopsBlocked, 0);
      assert.equal(loadState().totals.subOffloadedCount, 0);
    });

    it("releases the paid budget before the subscription turn runs", async () => {
      await start({ offload: true, provider: { isFree: false, inputCostPer1M: 1, outputCostPer1M: 1 } });
      const call = { id: "x", type: "function", function: { name: "Bash", arguments: '{"command":"status"}' } };
      cheapReply = (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      };
      let held;
      firstReply = (req, res) => {
        held = reservedBudgetKeyCount();
        sendJson(res, 200, { id: "native" });
      };
      const messages = [{ role: "user", content: "go" }];
      for (let i = 0; i < 2; i += 1) {
        messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "status" } }] });
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: `step ${i}` }] });
      }
      const res = await post("/v1/messages", auxiliary(), JSON.stringify({ ...hello, stream: true, messages }));
      assert.equal(routed.length, 1);
      assert.match(res.text, /native/);
      assert.equal(held, 0);
    });
  });

  describe("disconnects", () => {
    it("stops the upstream request when the client leaves, and keeps the usage seen so far", async () => {
      await start();
      let upstreamClosed = false;
      firstReply = (req, res) => {
        res.on("close", () => { upstreamClosed = true; });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n');
      };
      await new Promise((resolve) => {
        const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: "/v1/messages", headers: claudeHeaders(), agent: false }, (res) => {
          res.on("error", () => {});
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => {});
        req.end(JSON.stringify({ ...hello, stream: true }));
      });
      await until(() => upstreamClosed && proxy.activeRequests === 0 && loadState().totals.claudeSubRequests === 1);
      assert.equal(loadState().totals.claudeSubInputTokens, 7);
    });

    it("shows a cut upstream stream as cut, and keeps serving", async () => {
      await start();
      firstReply = (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: {}\n\n", () => res.destroy());
      };
      await assert.rejects(post("/v1/messages", claudeHeaders(), JSON.stringify({ ...hello, stream: true })));
      firstReply = (req, res) => sendJson(res, 200, { id: "native" });
      assert.equal((await post("/v1/messages", claudeHeaders(), JSON.stringify(hello))).status, 200);
    });
  });
});

describe("state lock", () => {
  let home;
  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-lock-audit-"));
  });
  after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Each child reports "ready", takes the lock when told to, and holds it until stdin ends.
  const contender = () => {
    const script = `const s = await import(${JSON.stringify(STATE_URL)}); process.stdin.once("data", () => { try { s.acquireStateLock(); console.log("took"); } catch { console.log("refused"); } }).on("end", () => process.exit(0)); console.log("ready");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, STINGYROUTE_HOME: home }, stdio: ["pipe", "pipe", "inherit"] });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise((resolve) => child.on("exit", resolve));
    return {
      line: async () => (await lines.next()).value,
      go: () => child.stdin.write("go\n"),
      stop: () => { child.stdin.end(); return exited; },
    };
  };

  const race = async (count, seed) => {
    const lock = path.join(home, "state.lock");
    fs.rmSync(lock, { force: true });
    if (seed !== undefined) fs.writeFileSync(lock, seed);
    const children = Array.from({ length: count }, contender);
    try {
      await Promise.all(children.map((child) => child.line()));
      for (const child of children) child.go();
      const answers = await Promise.all(children.map((child) => child.line()));
      assert.deepEqual(answers.sort(), [...Array(count - 1).fill("refused"), "took"]);
      assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith("state.lock")), ["state.lock"]);
    } finally {
      await Promise.all(children.map((child) => child.stop()));
      fs.rmSync(lock, { force: true });
    }
  };

  it("lets only one of several simultaneous starts take the lock", async () => {
    for (let round = 0; round < 5; round += 1) await race(6);
  });

  it("lets only one of several simultaneous starts replace a stale lock", async () => {
    for (let round = 0; round < 5; round += 1) await race(6, "999999999");
  });

  it("replaces a stale lock whose earlier takeover crashed", async () => {
    fs.writeFileSync(path.join(home, "state.lock.takeover0"), "999999999");
    await race(3, "999999999");
  });

  it("does not steal a lock that is still being written", async () => {
    const lock = path.join(home, "state.lock");
    fs.writeFileSync(lock, "");
    const child = contender();
    try {
      await child.line();
      child.go();
      await new Promise((resolve) => setTimeout(resolve, 300));
      fs.writeFileSync(lock, String(process.pid));
      assert.equal(await child.line(), "refused");
    } finally {
      await child.stop();
      fs.rmSync(lock, { force: true });
    }
  });

  it("leaves the running proxy's state.json alone when a second start is refused", () => {
    const file = path.join(home, "state.json");
    const before = '{"version":1,"totals":{"requests":5}}';
    fs.writeFileSync(file, before);
    fs.writeFileSync(path.join(home, "state.lock"), String(process.pid));
    const run = spawnSync(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "start", "--port", "0"], { cwd: home, env: { ...process.env, STINGYROUTE_HOME: home }, encoding: "utf8", timeout: 20000 });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /already writing/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });

  it("releases the lock when the ledger is damaged", () => {
    fs.writeFileSync(path.join(home, "state.json"), "{broken");
    fs.rmSync(path.join(home, "state.lock"), { force: true });
    const run = spawnSync(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "start", "--port", "0"], { cwd: home, env: { ...process.env, STINGYROUTE_HOME: home }, encoding: "utf8", timeout: 20000 });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /is damaged/);
    assert.equal(fs.existsSync(path.join(home, "state.lock")), false);
    assert.equal(fs.readFileSync(path.join(home, "state.json"), "utf8"), "{broken");
  });
});

describe("dashboard plan limits", () => {
  const html = fs.readFileSync(path.join(ROOT, "src", "dashboard.html"), "utf8").replace(/\r\n/g, "\n");
  const source = (name) => new RegExp(`    function ${name}\\([\\s\\S]*?\\n    }\\n`).exec(html)[0];
  const limitsText = new Function(`${source("resetCountdown")}${source("limitsText")}return limitsText;`)();
  const text = (headers) => limitsText({ at: Date.now(), headers });
  const inMinutes = (minutes) => Date.now() + minutes * 60000;

  it("reads fractions with epoch or ISO reset times", () => {
    assert.match(text({ "5h-utilization": "0.42", "5h-reset": String(Math.floor(inMinutes(30) / 1000)) }), /5h 42%, resets in 30m/);
    assert.match(text({ "7d-utilization": "1.02", "7d-reset": new Date(inMinutes(30)).toISOString() }), /7d 102%, resets in 30m/);
    assert.match(text({ "5h-utilization": "0" }), /5h 0% \(as of/);
  });

  it("skips empty values and windows that have already reset", () => {
    assert.equal(text({ "5h-utilization": "", "7d-utilization": "n/a" }), "");
    assert.equal(text({ "5h-utilization": "0.97", "5h-reset": String(Math.floor(inMinutes(-5) / 1000)) }), "");
    assert.equal(text({ status: "rejected", reset: String(Math.floor(inMinutes(-5) / 1000)) }), "");
    assert.match(text({ status: "rejected" }), /status rejected/);
    assert.equal(limitsText(null), "");
  });
});

describe("REFERENCE.md", () => {
  it("describes the shipped ChatGPT passthrough", () => {
    const text = fs.readFileSync(path.join(ROOT, "REFERENCE.md"), "utf8");
    assert.match(text, /chatgpt\.com\/backend-api\/codex/);
    assert.match(text, /src\/passthrough-codex\.js/);
    assert.doesNotMatch(text, /NEVER `chatgpt\.com\/backend-api\/codex`/);
  });
});
