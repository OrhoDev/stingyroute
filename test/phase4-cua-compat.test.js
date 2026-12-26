// Phase 4, Workload Q: OpenAI Responses computer use forwarded natively, and computer-use safety hardening.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, flushStateSync, resetMemoryForTests, loadState } from "../src/state.js";
import { DEFAULT_SETTINGS, validateConfig } from "../src/config.js";
import { applyComputerUse, checkVisualLoop, resetComputerUse } from "../src/computer-use.js";
import { agentGuardSnapshot, resetAgentGuard } from "../src/agent-guard.js";
import { planNativeResponses } from "../src/native-responses.js";
import { responsesRequestToChat } from "../src/adapters/responses-front.js";
import { runtimeIdentity } from "../src/runtimes.js";
import { shapeStop } from "../src/stop-shape.js";

let dir;
let blobDir;
let upstream;
let proxy;
let port;
let seen;
let reply;
const originalLog = console.log;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
};

const png = (name) => `data:image/png;base64,${Buffer.from(`png-${name}`.repeat(50)).toString("base64")}`;
const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 100 };
const computerCall = (callId, ...types) => ({ type: "computer_call", call_id: callId, actions: types.map((type) => ({ type, x: 1, y: 2 })), status: "completed" });
const screenshot = (callId, frame) => ({ type: "computer_call_output", call_id: callId, output: { type: "computer_screenshot", image_url: png(frame), detail: "original" } });
const tools = [{ type: "computer" }];
const response = (id, output) => ({ id, object: "response", status: "completed", output, usage });

function makeConfig({ provider = {}, settings = {}, budget = 100 } = {}) {
  return {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    profiles: { auto: { waterfall: ["oa"], dailyBudgetUsd: budget, compression: "off", outputStyle: "off" } },
    providers: [{
      id: "oa", dialect: "openai", model: "gpt-test", apiKeyEnv: "MOCK_OA_KEY", isFree: false, enabled: true,
      nativeResponses: true, inputCostPer1M: 2, cachedInputCostPer1M: 0.2, outputCostPer1M: 10,
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, ...provider,
    }],
    runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 5e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 100 },
  };
}

async function start(options) {
  if (proxy) await close(proxy);
  proxy = createProxyServer(makeConfig(options));
  port = await listen(proxy);
}

// Sends a string as is, so tests can compare bytes.
const send = (body, headers = {}, path = "/v1/responses") => new Promise((resolve, reject) => {
  const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path, headers: { "content-type": "application/json", ...headers }, agent: false }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(typeof body === "string" ? body : JSON.stringify(body));
});

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-p4q-"));
  blobDir = path.join(dir, "blobs");
  process.env.MOCK_OA_KEY = "mock-oa-secret";
  setStatePath(path.join(dir, "state.json"));
  resetMemoryForTests();
  resetComputerUse();
  resetAgentGuard();
  console.log = () => {};
  seen = [];
  reply = (n) => ({ json: response(`resp_${n}`, []) });
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      const next = reply(seen.length, seen.at(-1));
      res.writeHead(next.status || 200, { "content-type": next.sse ? "text/event-stream" : "application/json", "openai-organization": "org-secret" });
      res.end(next.sse ?? JSON.stringify(next.json));
    });
  });
  await listen(upstream);
});

afterEach(async () => {
  console.log = originalLog;
  if (proxy) await close(proxy);
  proxy = null;
  await close(upstream);
  flushStateSync();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("native /v1/responses forwarding", () => {
  it("forwards a previous_response_id request byte for byte and meters the reply", async () => {
    await start({ settings: { computerUse: { dedupScreenshots: true, filterDom: true, keepScreenshots: 1, coldAfterMs: 0 } } });
    const raw = `{ "model":"gpt-test",  "previous_response_id":"resp_abc","big":12345678901234567890,"tools":[{"type":"computer"}],"input":[${JSON.stringify(screenshot("c1", "a"))}]}`;
    const res = await send(raw, { authorization: "Bearer client-token" });
    assert.equal(res.status, 200);
    assert.equal(seen[0].url, "/v1/responses");
    assert.equal(seen[0].body, raw);
    assert.equal(seen[0].headers.authorization, "Bearer mock-oa-secret");
    assert.equal(res.headers["openai-organization"], undefined);
    assert.equal(JSON.parse(res.text).id, "resp_1");
    const state = loadState();
    assert.equal(state.totals.requests, 1);
    assert.equal(state.totals.totalPromptTokens, 1000);
    assert.equal(state.totals.totalCachedTokens, 400);
    assert.ok(Math.abs(state.totals.paidSpendUsd - (600 * 2 + 400 * 0.2 + 100 * 10) / 1e6) < 1e-12);
    assert.equal(fs.existsSync(blobDir), false);
  });

  it("bills cache writes once", async () => {
    await start();
    reply = () => ({ json: { ...response("resp_w", []), usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 500 }, output_tokens: 100 } } });
    await send({ model: "gpt-test", previous_response_id: "resp_abc", input: "go on" });
    const { totals } = loadState();
    assert.equal(totals.totalPromptTokens, 1000);
    assert.ok(Math.abs(totals.paidSpendUsd - (100 * 2 + 400 * 0.2 + 500 * 2.5 + 100 * 10) / 1e6) < 1e-12);
  });

  it("changes only the model name when the proxy picked the model", async () => {
    await start();
    const raw = `{"model":"auto", "previous_response_id":"resp_abc","input":"go on"}`;
    await send(raw);
    assert.equal(seen[0].body, raw.replace('"auto"', '"gpt-test"'));
  });

  it("relays a stream as it came, keeps computer_call items and meters it", async () => {
    await start();
    const done = response("resp_s", [computerCall("c1", "click", "type")]);
    const sse = `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: done.output[0] })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: done })}\n\n`;
    reply = () => ({ sse });
    const body = JSON.stringify({ model: "gpt-test", stream: true, tools, input: [{ role: "user", content: "go" }] });
    const res = await send(body);
    assert.equal(res.text, sse);
    assert.equal(seen[0].body, body);
    assert.equal(loadState().totals.totalPromptTokens, 1000);
  });

  it("sends stored computer_call history intact and only rewrites what may be rewritten", async () => {
    await start({ settings: { computerUse: { dedupScreenshots: true } } });
    const input = [computerCall("c1", "click"), screenshot("c1", "a"), computerCall("c2", "click"), screenshot("c2", "a")];
    const body = JSON.stringify({ model: "gpt-test", tools, input });
    await send(body);
    assert.equal(seen[0].body, body);
  });

  it("keeps the 400 when no provider of the route serves Responses", async () => {
    await start({ provider: { nativeResponses: false } });
    const chained = await send({ model: "auto", input: "hi", previous_response_id: "resp_1" });
    assert.equal(chained.status, 400);
    assert.match(chained.text, /previous_response_id/);
    for (const type of ["computer", "computer_use_preview"]) {
      const res = await send({ model: "auto", input: "hi", tools: [{ type }] });
      assert.equal(res.status, 400);
      assert.match(res.text, /natively/);
    }
    assert.equal(seen.length, 0);
    assert.throws(() => responsesRequestToChat({ model: "auto", input: [computerCall("c1", "click")] }), /computer_call/);
    assert.throws(() => responsesRequestToChat({ model: "auto", input: [screenshot("c1", "a")] }), /computer_call_output/);
  });

  it("plans natively for api.openai.com and leaves ordinary requests translated", () => {
    const config = makeConfig({ provider: { nativeResponses: undefined, baseUrl: "https://api.openai.com/v1" } });
    assert.ok(planNativeResponses(config, { model: "auto", input: "hi", previous_response_id: "r" }, {}));
    assert.ok(planNativeResponses(config, { model: "auto", input: "hi", tools }, {}));
    assert.equal(planNativeResponses(config, { model: "auto", input: "hi" }, {}), null);
    config.providers[0].nativeResponses = "always";
    assert.ok(planNativeResponses(config, { model: "auto", input: "hi" }, {}));
  });

  it("does not relay the upstream's words about a refused key", async () => {
    await start();
    reply = () => ({ status: 401, json: { error: { message: "Incorrect API key provided: mock-***ret" } } });
    const res = await send({ model: "auto", input: "hi", previous_response_id: "r" });
    assert.equal(res.status, 401);
    assert.doesNotMatch(res.text, /mock-/);
  });

  it("stops at the daily budget without reaching the upstream, in a shape that is not retried", async () => {
    await start({ budget: 0.000001 });
    const body = { model: "auto", input: "hi", previous_response_id: "r" };
    assert.equal((await send(body)).status, 200);
    const stopped = await send(body);
    assert.equal(stopped.status, 429);
    assert.equal(stopped.headers["x-should-retry"], "false");
    for (const agent of ["freefall/0.1", "browser-use/1.0.12"]) {
      const shaped = await send(body, { "user-agent": agent });
      assert.equal(shaped.status, 402);
      assert.equal(shaped.headers["x-should-retry"], "false");
    }
    assert.equal(seen.length, 1);
  });
});

describe("maxRequestCostUsd on a stored chain", () => {
  // Every reply reports 1,000 input tokens and 100 output tokens, at $2 per million input.
  const settings = { maxRequestCostUsd: 0.0015 };

  it("counts the history the upstream bills again", async () => {
    await start({ settings });
    assert.equal((await send({ model: "gpt-test", tools, input: "go" })).status, 200);
    const stopped = await send({ model: "gpt-test", tools, previous_response_id: "resp_1", input: "next" });
    assert.equal(stopped.status, 429);
    assert.match(stopped.text, /max_request_cost_exceeded/);
    assert.equal(stopped.headers["x-should-retry"], "false");
    assert.equal(seen.length, 1);
    assert.equal((await send({ model: "gpt-test", tools, previous_response_id: "resp_unknown", input: "next" })).status, 200);
  });

  it("follows a conversation by its id, and leaves reasoning out", async () => {
    await start({ settings: { maxRequestCostUsd: 0.0022 } });
    reply = (n) => ({ json: { ...response(`resp_${n}`, []), usage: { input_tokens: 1000, output_tokens: 900, output_tokens_details: { reasoning_tokens: 880 } } } });
    const body = { model: "gpt-test", conversation: { id: "conv_1" }, input: "hi" };
    assert.deepEqual([(await send(body)).status, (await send(body)).status], [200, 200]);
    reply = (n) => ({ json: { ...response(`resp_${n}`, []), usage: { input_tokens: 1000, output_tokens: 900 } } });
    assert.deepEqual([(await send(body)).status, (await send({ ...body, conversation: "conv_1" })).status], [200, 429]);
  });
});

describe("nativeResponses setting", () => {
  it("accepts only true, false and always", () => {
    const raw = (nativeResponses) => ({
      settings: {}, profiles: { auto: { waterfall: ["oa"] } },
      providers: [{ id: "oa", dialect: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-test", apiKeyEnv: "OPENAI_API_KEY", inputCostPer1M: 2, outputCostPer1M: 10, nativeResponses }],
    });
    for (const value of [true, false, "always", undefined]) assert.equal(validateConfig(raw(value)).providers[0].nativeResponses, value);
    for (const value of ["false", "true", 1]) assert.throws(() => validateConfig(raw(value)), /nativeResponses must be/);
  });
});

describe("loop breaker across a previous_response_id chain", () => {
  const settings = { computerUse: { frameLoopThreshold: 3 } };

  // Each turn answers the call of the last response with one screenshot.
  async function drive(steps, call = (n) => computerCall(`c${n}`, "click"), answer = (n, frame) => screenshot(`c${n}`, frame)) {
    reply = (n) => ({ json: response(`resp_${n}`, [call(n)]) });
    const statuses = [(await send({ model: "gpt-test", tools, input: "open settings" })).status];
    for (let i = 0; i < steps.length; i += 1) {
      const res = await send({ model: "gpt-test", tools, previous_response_id: `resp_${i + 1}`, input: [answer(i + 1, steps[i])] });
      statuses.push(res.status);
    }
    return statuses;
  }

  it("stops identical screenshots, and stays stopped on a retry", async () => {
    await start({ settings });
    assert.deepEqual(await drive(["a", "a", "a"]), [200, 200, 200, 429]);
    const again = await send({ model: "gpt-test", tools, previous_response_id: "resp_3", input: [screenshot("c3", "a")] });
    assert.equal(again.status, 429);
    assert.equal(again.headers["x-should-retry"], "false");
    assert.equal(seen.length, 3);
  });

  it("does not count intentional waits", async () => {
    await start({ settings });
    assert.deepEqual(await drive(["a", "a", "a", "a", "a"], (n) => computerCall(`c${n}`, "wait")), [200, 200, 200, 200, 200, 200]);
  });

  it("counts a batch that clicks and then waits", async () => {
    await start({ settings });
    assert.deepEqual(await drive(["a", "a", "a"], (n) => computerCall(`c${n}`, "click", "wait")), [200, 200, 200, 429]);
  });

  it("reads input_image in a function_call_output as a screenshot", async () => {
    await start({ settings });
    const call = (n) => ({ type: "function_call", call_id: `c${n}`, name: "exec_js", arguments: "{}" });
    const answer = (n, frame) => ({ type: "function_call_output", call_id: `c${n}`, output: [{ type: "input_image", image_url: png(frame) }] });
    assert.deepEqual(await drive(["a", "a", "a"], call, answer), [200, 200, 200, 429]);
  });

  it("starts over after a message sent as a plain string", async () => {
    await start({ settings });
    assert.deepEqual(await drive(["a", "a"]), [200, 200, 200]);
    assert.equal((await send({ model: "gpt-test", tools, previous_response_id: "resp_3", input: "try the other button" })).status, 200);
    assert.equal((await send({ model: "gpt-test", tools, previous_response_id: "resp_4", input: [screenshot("c4", "a")] })).status, 200);
  });

  it("follows a conversation object, which has no previous_response_id", async () => {
    await start({ settings });
    reply = (n) => ({ json: response(`resp_${n}`, [computerCall(`c${n}`, "click")]) });
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await send({ model: "gpt-test", tools, conversation: "conv_loop", input: [screenshot(`c${i}`, "a")] })).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    assert.equal((await send({ model: "gpt-test", tools, conversation: "conv_other", input: [screenshot("c9", "a")] })).status, 200);
  });

  it("starts over when the screen changes or the user says something", async () => {
    await start({ settings });
    assert.deepEqual(await drive(["a", "a", "b", "b"]), [200, 200, 200, 200, 200]);
    reply = (n) => ({ json: response(`resp_${n}`, [computerCall(`c${n}`, "click")]) });
    const res = await send({ model: "gpt-test", tools, previous_response_id: "resp_5", input: [screenshot("c5", "b"), { role: "user", content: "try the other button" }] });
    assert.equal(res.status, 200);
  });
});

const image = (name) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: png(name).split(",")[1] } });
const headers = { "x-claude-code-session-id": "s1" };
const HOUR = 3600_000;

// One tool call and result per step. A string frame gives a screenshot, null a plain "OK".
function history(steps, extra = {}) {
  const messages = [{ role: "user", content: "open the settings page" }];
  steps.forEach(({ name = "computer", action = "screenshot", frame = null, toolset }, i) => {
    const set = toolset ? { toolset_name: toolset } : {};
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name, input: toolset ? {} : { action }, ...set }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [frame ? image(frame) : { type: "text", text: "OK" }], ...set }] });
  });
  return { model: "claude-sonnet-5-6", messages, ...extra };
}

const shots = (...frames) => frames.map((frame) => ({ frame }));
const sent = (body) => body.messages.filter((m, i) => i && m.role === "user").map((m) => m.content[0].content[0]);

describe("screenshot pruning and dedup safety", () => {
  const run = (body, computerUse, now) => applyComputerUse(body, { headers, settings: { computerUse }, blobDir, now });

  it("never prunes a request with preserved thinking", () => {
    const keep = { keepScreenshots: 1 };
    const thinking = { type: "thinking", thinking: "hm", signature: "sig" };
    for (const make of [
      () => history(shots("a", "b", "c"), { thinking: { type: "adaptive" } }),
      () => {
        const body = history(shots("a", "b", "c"));
        body.messages[1].content.unshift(thinking);
        return body;
      },
    ]) {
      resetComputerUse();
      run(make(), keep, 1000);
      const body = make();
      assert.equal(run(body, keep, 1000 + HOUR), body);
    }
  });

  it("never leaves a stub naming a screenshot that was pruned", () => {
    const settings = { keepScreenshots: 1, dedupScreenshots: true };
    run(history(shots("a", "a", "b")), settings, 1000);
    const out = sent(run(history(shots("a", "a", "b", "b")), settings, 1000 + HOUR));
    assert.match(out[0].text, /^\[old screenshot pruned, turn 1,/);
    assert.match(out[1].text, /^\[old screenshot pruned, turn 2,/);
    assert.equal(out[2].type, "image");
    assert.match(out[3].text, /same as turn 3,/);
  });
});

describe("loop breaker and intentional waits", () => {
  const check = (steps) => checkVisualLoop(history(steps), { headers, settings: { computerUse: { frameLoopThreshold: 3 } } });

  it("skips unchanged screens after a wait action", () => {
    assert.equal(check([{ frame: "a" }, { action: "wait", frame: "a" }, { action: "wait", frame: "a" }, { action: "wait", frame: "a" }]), null);
  });

  it("skips the screenshot that follows a toolset wait, but still sees toolset clicks", () => {
    const member = (name, frame = null) => ({ name, frame, toolset: "computer" });
    const waits = [member("screenshot", "a")];
    const clicks = [member("screenshot", "a")];
    for (let i = 0; i < 3; i += 1) {
      waits.push(member("wait"), member("screenshot", "a"));
      clicks.push(member("left_click"), member("screenshot", "a"));
    }
    assert.equal(check(waits), null);
    assert.equal(check(clicks).kind, "visual_loop");
  });

  it("skips playwright's browser_wait_for", () => {
    const step = (name) => ({ name, frame: "a" });
    assert.equal(check([step("browser_take_screenshot"), step("browser_wait_for"), step("browser_wait_for"), step("browser_wait_for")]), null);
  });
});

describe("stop shapes for browser-use and Freefall", () => {
  it("answers 402, which neither retries", () => {
    for (const agent of ["freefall/0.1", "browser-use/1.0.12"]) {
      assert.equal(shapeStop({ "user-agent": agent }, { kind: "session_budget", message: "stop" }, "anthropic").status, 402);
    }
    assert.equal(runtimeIdentity({ "x-stingyroute-client": "browser-use" }).client, "browser-use");
    assert.equal(shapeStop({ "user-agent": "OpenAI/Python 2" }, { kind: "session_budget", message: "stop" }, "openai"), null);
  });
});

describe("loopsBlocked counts visual-loop stops", () => {
  const settings = { computerUse: { frameLoopThreshold: 3 } };
  const session = { "x-claude-code-session-id": "loops" };
  const looping = () => history(shots("a", "a", "a"));

  // More stops than maxLoopBlocks, then a fresh screen on the same lane: counting must not start a cooldown.
  async function assertCounted(stop, fresh) {
    for (let i = 1; i <= 4; i += 1) {
      assert.equal((await stop()).status, 429);
      assert.equal(loadState().totals.loopsBlocked, i);
    }
    assert.equal(agentGuardSnapshot().stops[0].kind, "visual_loop");
    assert.equal((await fresh()).status, 200);
    assert.equal(loadState().totals.loopsBlocked, 4);
  }

  it("on the Anthropic API-key route", async () => {
    await start({ settings, provider: { supportsVision: true } });
    const post = (body) => send(body, session, "/v1/messages");
    reply = () => ({ json: { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
    await assertCounted(() => post({ ...looping(), model: "auto", max_tokens: 64 }), () => post({ ...history(shots("a", "b")), model: "auto", max_tokens: 64 }));
  });

  it("on Chat Completions", async () => {
    await start({ settings, provider: { supportsVision: true } });
    reply = () => ({ json: { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
    const chat = (...frames) => ({
      model: "auto",
      messages: [{ role: "user", content: "go" }, ...frames.flatMap((frame, i) => [
        { role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "computer", arguments: '{"action":"screenshot"}' } }] },
        { role: "tool", tool_call_id: `c${i}`, content: [{ type: "image_url", image_url: { url: png(frame) } }] },
      ])],
    });
    const post = (body) => send(body, session, "/v1/chat/completions");
    await assertCounted(() => post(chat("a", "a", "a")), () => post(chat("a", "b")));
  });

  it("along a previous_response_id chain", async () => {
    await start({ settings, provider: { supportsVision: true } });
    reply = (n) => ({ json: response(`resp_${n}`, [computerCall(`c${n}`, "screenshot")]) });
    const turn = (previous, call, frame) => send({ model: "gpt-test", tools, previous_response_id: previous, input: [screenshot(call, frame)] }, session);
    assert.equal((await turn("resp_0", "c0", "a")).status, 200);
    assert.equal((await turn("resp_1", "c1", "a")).status, 200);
    assert.equal(loadState().totals.loopsBlocked, 0);
    await assertCounted(() => turn("resp_2", "c2", "a"), () => turn("resp_2", "c2", "b"));
  });
});
