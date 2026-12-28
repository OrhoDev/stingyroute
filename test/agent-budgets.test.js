// Named agent budgets, the total limit, pausing, /a/<agent> addresses, alerts and the budget command.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/server.js";
import { mergeAgentBudgets, normalizeAgentBudgets } from "../src/agent-budget-config.js";
import { budgetOverview, parseWebhook, sendAlert } from "../src/agent-budgets.js";
import { budgetEdit } from "../src/budget-cli.js";
import { mergeEditableConfig, validateConfig } from "../src/config.js";
import { flushStateSync, loadState, reconcileRecentCost, resetMemoryForTests, setStatePath, spendDay } from "../src/state.js";

const BIN = fileURLToPath(new URL("../bin/stingyroute.js", import.meta.url));
const today = () => new Date().toISOString().slice(0, 10);
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
};
const until = async (check) => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check());
};

let dir;
let paid;
let hook;
let proxy;
let port;
let delayMs;
let active;
let peak;
const alerts = [];
const originalLog = console.log;
const originalHome = process.env.STINGYROUTE_HOME;

function read(req, done) {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
}

// Every request costs one dollar: 1,000 output tokens at $1,000 per 1M.
function config(agentBudgets, { budget = 3, webhook = false } = {}) {
  const made = validateConfig({
    settings: { loopThreshold: 99, historyTruncation: "off", requestTimeoutMs: 3000, ...(agentBudgets ? { agentBudgets } : {}) },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: budget, waterfall: ["paid"] } },
    providers: [{
      id: "paid", dialect: "openai", baseUrl: `http://127.0.0.1:${paid.address().port}/v1`, apiKeyEnv: "AB_PAID_KEY", model: "mock-paid",
      isFree: false, supportsTools: true, supportsVision: true, supportsSystemRole: true, enabled: true, inputCostPer1M: 0, outputCostPer1M: 1000, resetUtcHour: 0,
    }],
  });
  // validateConfig drops the runtime part. Without providersPath a save would go to the user's own config.
  return {
    ...made,
    runtime: {
      host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 3,
      providersPath: path.join(dir, "providers.json"), alertWebhook: webhook ? `http://127.0.0.1:${hook.address().port}/x` : "",
    },
  };
}

async function start(agentBudgets, options) {
  proxy = createProxyServer(config(agentBudgets, options));
  port = await listen(proxy);
}

async function ask(agent, { url = "/v1/chat/completions", headers = {}, ...body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(agent ? { "x-stingy-agent": agent } : {}), ...headers },
    body: JSON.stringify({ model: "auto", max_tokens: 1000, messages: [{ role: "user", content: "hi" }], ...body }),
  });
  return { status: res.status, retry: res.headers.get("x-should-retry"), text: await res.text() };
}

const health = async () => (await fetch(`http://127.0.0.1:${port}/health`)).json();
const statuses = async (agent, count) => {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push((await ask(agent)).status);
  return out;
};

describe("agent budgets", () => {
  before(async () => {
    process.env.AB_PAID_KEY = "test";
    paid = http.createServer((req, res) => read(req, () => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 1000 } }));
      }, delayMs);
    }));
    hook = http.createServer((req, res) => read(req, (text) => {
      alerts.push(JSON.parse(text));
      res.end("ok");
    }));
    await listen(paid);
    await listen(hook);
  });

  after(async () => {
    delete process.env.AB_PAID_KEY;
    if (originalHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = originalHome;
    await close(paid);
    await close(hook);
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-budgets-"));
    process.env.STINGYROUTE_HOME = dir;
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    delayMs = 0;
    active = 0;
    peak = 0;
    alerts.length = 0;
    console.log = () => {};
  });

  afterEach(async () => {
    console.log = originalLog;
    if (proxy) await close(proxy);
    proxy = null;
    flushStateSync();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gives a named agent its own limit, above or below the profile's, and keeps its spend out of the shared one", async () => {
    await start({ agents: { big: { dailyUsd: 5 }, small: { dailyUsd: 1 } } }, { budget: 2 });
    assert.deepEqual(await statuses("big", 6), [200, 200, 200, 200, 200, 429]);
    assert.deepEqual(await statuses("small", 2), [200, 429]);
    // Nobody else lost anything to them, and the two others share the profile's $2.
    assert.deepEqual([...await statuses("one", 1), ...await statuses("two", 2)], [200, 200, 429]);
    const stop = await ask("small");
    assert.equal(stop.retry, "false");
    assert.match(stop.text, /agent \\"small\\" has used its \$1\.00/);
    const { agentBudgets, budgetCaps } = await health();
    assert.deepEqual(agentBudgets.agents.map((row) => [row.agent, row.spentUsd, row.budgetUsd, row.status]),
      [["big", 5, 5, "stopped"], ["small", 1, 1, "stopped"], ["one", 1, null, "shared"], ["two", 1, null, "shared"]]);
    assert.equal(budgetCaps.filter((cap) => cap.own).length, 2);
  });

  it("does not switch the dashboard to free-only when one named agent is at its limit", async () => {
    await start({ agents: { small: { dailyUsd: 1 } } });
    await ask("small");
    assert.equal((await health()).freeOnly, false);
  });

  it("keeps spend and limits across a restart", async () => {
    await start({ agents: { small: { dailyUsd: 1 } } });
    await ask("small");
    flushStateSync();
    await close(proxy);
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    await start({ agents: { small: { dailyUsd: 1 } } });
    assert.equal((await ask("small")).status, 429);
  });

  it("stops everyone at the total, and parallel agents cannot pass it together", async () => {
    await start({ totalDailyUsd: 3, agents: { a: { dailyUsd: 5 }, b: { dailyUsd: 5 } } });
    delayMs = 60;
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(i % 2 ? "a" : "b")));
    assert.equal(replies.filter((res) => res.status === 200).length, 3);
    assert.ok(peak > 1);
    assert.match(replies.find((res) => res.status === 429).text, /all agents together have used the \$3\.00/);
    assert.equal((await ask("someone")).status, 429);
  });

  it("does not let an agent's own limit open a profile that is locked to free models", async () => {
    await start({ agents: { a: { dailyUsd: 5 } } }, { budget: 0 });
    assert.equal((await ask("a")).status, 429);
  });

  it("pauses an agent in every format and resumes it, without touching the others", async () => {
    await start({ agents: { a: { paused: true } } });
    for (const url of ["/v1/chat/completions", "/v1/messages", "/v1/responses"]) {
      const res = await ask("a", { url, ...(url === "/v1/responses" ? { input: "hi" } : {}) });
      assert.equal(res.status, 429, url);
      assert.equal(res.retry, "false", url);
      assert.match(res.text, /paused the agent/, url);
    }
    assert.equal((await ask("b")).status, 200);
    const save = (agents) => fetch(`http://127.0.0.1:${port}/api/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { agentBudgets: { agents } } }) });
    assert.equal((await save({ a: { paused: false } })).status, 200);
    assert.equal((await ask("a")).status, 200);
    assert.equal((await save({ "bad name": { dailyUsd: 1 } })).status, 400);
  });

  it("takes the agent's name from /a/<agent>, over a header, and with a profile", async () => {
    await start({ agents: { small: { dailyUsd: 1 } } });
    assert.equal((await ask("", { url: "/a/small/v1/chat/completions" })).status, 200);
    assert.equal((await ask("other", { url: "/a/small/v1/messages" })).status, 429);
    assert.equal((await ask("", { url: "/a/other/p/auto/v1/chat/completions" })).status, 200);
    for (const url of ["/a/small/api/config", "/a/small/health", "/a/bad%20name/v1/chat/completions", "/a/..%2f/v1/messages", "/a/small", "/a/small/v1x"]) {
      assert.equal((await ask("", { url })).status, 404, url);
    }
    assert.deepEqual(spendDay(loadState()).byAgent, { small: 1, other: 1 });
  });

  it("warns once near a limit, once at it, and again after it is raised", async () => {
    await start({ alertAt: 0.5, agents: { a: { dailyUsd: 2 } } }, { webhook: true, budget: 100 });
    await ask("a");
    await until(() => alerts.length === 1);
    await ask("a");
    await until(() => alerts.length === 2);
    await ask("a");
    await ask("a");
    assert.deepEqual(alerts.map((row) => [row.event, row.id, row.spentUsd, row.budgetUsd]), [["budget_warning", "a", 1, 2], ["budget_stopped", "a", 2, 2]]);
    await fetch(`http://127.0.0.1:${port}/api/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { agentBudgets: { agents: { a: { extra: { day: today(), usd: 1 } } } } } }) });
    assert.equal((await ask("a")).status, 200);
    await until(() => alerts.length === 3);
    assert.deepEqual([alerts[2].event, alerts[2].budgetUsd], ["budget_stopped", 3]);
  });

  it("answers requests when the webhook is down, and never shows its address", async () => {
    await start({ agents: { a: { dailyUsd: 1 } } }, { webhook: true });
    const errors = [];
    const originalError = console.error;
    console.error = (line) => errors.push(line);
    try {
      const gone = http.createServer();
      const deadPort = await listen(gone);
      await close(gone);
      await assert.rejects(sendAlert(`http://127.0.0.1:${deadPort}/secret-path`, { text: "x" }), (err) => /could not be reached/.test(err.message) && !/secret-path/.test(err.message));
      assert.equal((await ask("a")).status, 200);
    } finally {
      console.error = originalError;
    }
    const shown = JSON.stringify([await health(), await (await fetch(`http://127.0.0.1:${port}/api/config`)).json(), errors]);
    // As a whole number: the same digits can turn up inside a timestamp, a fraction or a session id. A failure shows what was found.
    assert.deepEqual(shown.match(new RegExp(`.{0,60}(?<![\\w.])${hook.address().port}(?!\\w).{0,20}`)), null);
  });

  it("only posts to https, or to this computer", () => {
    assert.equal(parseWebhook("https://hooks.slack.com/services/x").hostname, "hooks.slack.com");
    assert.throws(() => parseWebhook("http://example.com/x"), /must start with https/);
    assert.throws(() => parseWebhook("nonsense"), (err) => /not a valid URL/.test(err.message) && !/nonsense/.test(err.message));
  });

  it("counts a corrected cost against the right agent", async () => {
    const live = config({ agents: { a: { dailyUsd: 5 } } });
    const state = loadState();
    const day = spendDay(state);
    Object.assign(day, { paidSpendUsd: 1, byAgent: { a: 1 }, byProfile: { auto: 1 }, byProfileAgent: { auto: { a: 1 } } });
    state.costLedger = { g1: { dayKey: today(), agent: "a", profile: "auto", estimatedUsd: 1, reconciled: false, atMs: Date.now() } };
    reconcileRecentCost(state, { generationId: "g1", actualCost: 3 });
    const { agents, profiles } = budgetOverview(state, live);
    assert.deepEqual([agents[0].spentUsd, profiles[0].spentUsd], [3, 0]);
  });

  it("checks settings and merges an edit into the agents already there", () => {
    const live = normalizeAgentBudgets({ totalDailyUsd: 9, agents: { a: { dailyUsd: 1 }, b: { dailyUsd: 2 } } });
    const next = mergeAgentBudgets(live, { agents: { a: { paused: true }, b: null } });
    assert.deepEqual(next, { totalDailyUsd: 9, alertAt: 0.8, agents: { a: { dailyUsd: 1, paused: true } } });
    assert.deepEqual(mergeEditableConfig(config(live), { settings: {} }).settings.agentBudgets, live);
    for (const bad of [[], { totalDailyUsd: -1 }, { alertAt: 0 }, { agents: { a: { dailyUsd: "2" } } }, { agents: { constructor: { dailyUsd: 1 } } }, { agents: { a: 1 } }]) {
      assert.throws(() => normalizeAgentBudgets(bad), /agentBudgets/);
    }
  });

  it("reads the command's arguments", () => {
    const now = new Date("2026-12-28T10:00:00Z");
    const live = { agents: { a: { dailyUsd: 1, extra: { day: "2026-12-28", usd: 1 } }, old: { dailyUsd: 1, extra: { day: "2026-12-27", usd: 7 } } } };
    const edit = (...words) => budgetEdit({ _: ["budget", ...words] }, live, now);
    assert.equal(edit(), null);
    assert.deepEqual(edit("a", "2.50"), { agents: { a: { dailyUsd: 2.5 } } });
    assert.deepEqual(edit("a", "+1"), { agents: { a: { extra: { day: "2026-12-28", usd: 2 } } } });
    assert.deepEqual(edit("old", "+1"), { agents: { old: { extra: { day: "2026-12-28", usd: 1 } } } });
    assert.deepEqual(edit("a", "off"), { agents: { a: null } });
    assert.deepEqual(budgetEdit({ _: ["budget"], total: "off" }, live), { totalDailyUsd: null });
    for (const words of [["a"], ["a", "lots"], ["a", "-1"], ["bad name", "1"], ["new", "+1"], ["a", "1", "2"]]) assert.throws(() => edit(...words));
    assert.throws(() => budgetEdit({ _: ["budget"], total: "" }, live), /not an amount/);
  });

  it("changes the running proxy, and the config file when none is running", async () => {
    await start();
    const env = { ...process.env, STINGYROUTE_HOME: dir, PROXY_API_KEY: "" };
    delete env.STINGYROUTE_ALERT_WEBHOOK;
    const cli = (cliPort, ...args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, "--port", String(cliPort), "budget", ...args], { env, cwd: dir });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { out += chunk; });
      child.on("close", (code) => resolve({ code, out }));
    });
    const live = await cli(port, "researcher", "2");
    assert.equal(live.code, 0, live.out);
    assert.match(live.out, /researcher\s+\$0\.00\s+of \$2\.00/);
    assert.match(live.out, /\/a\/researcher/);
    assert.deepEqual(await statuses("researcher", 3), [200, 200, 429]);

    const spare = http.createServer();
    const freePort = await listen(spare);
    await close(spare);
    const offline = await cli(freePort, "writer", "4");
    assert.equal(offline.code, 0, offline.out);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "providers.json"), "utf8")).settings.agentBudgets.agents;
    assert.deepEqual(Object.keys(saved).sort(), ["researcher", "writer"]);
    const wrong = await cli(freePort, "writer", "lots");
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /not an amount/);
  });
});
