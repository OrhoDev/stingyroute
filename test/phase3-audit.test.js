// Regressions found by the Phase 3 audit.
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filterArrivals, filterResult, resetArrivalFilters } from "../src/arrival-filters.js";
import { createTtlAdvisor } from "../src/ttl-advisor.js";
import { mcpFindings } from "../src/mcp-bloat.js";
import { checkPort } from "../src/doctor.js";
import { replyCost, savingsSummary, shadowBasis } from "../src/pricing.js";
import { estimateTokenCost } from "../src/router.js";
import { parseUsage } from "../src/adapters/openai.js";
import { anthropicToOpenAI } from "../src/adapters/anthropic-up.js";
import { recordToolTurn, resetToolCost } from "../src/tool-cost.js";
import { loadExtraFixtures } from "../bench/compare.js";
import { inputCost } from "../bench/harness.js";

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const MIN = 60_000;
const sample = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/phase3/o/${name}.json`, import.meta.url), "utf8"));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-audit3-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("TTL advisor after a warm read", () => {
  const hour = { type: "ephemeral", ttl: "1h" };
  const body = (extra = {}) => ({ model: "claude-sonnet-5-6", tools: [{ name: "Read" }], system: [{ type: "text", text: "s", cache_control: hour }], messages: [{ role: "user", content: "hi" }], ...extra });
  const usage = (read, w5, w1) => ({ cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 } });
  const setup = () => {
    let clock = 1_000_000;
    const advisor = createTtlAdvisor({ now: () => clock, env: {}, log: () => {} });
    const begin = (gap, sent) => {
      clock += gap * MIN;
      return advisor.begin({ key: "k", mode: "api", body: sent, identity: { session: "s", agentId: "" } });
    };
    return { advisor, begin };
  };

  it("keeps a 5m entry at 5m when a 1h marker only reads it", () => {
    const { begin } = setup();
    const short = body({ system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] });
    begin(0, short).done(usage(0, 5000, 0), short);
    begin(1, body()).done(usage(5000, 0, 0), body());
    assert.equal(begin(10, body()).cold, true);
  });

  it("keeps an entry written at 1h warm past five minutes", () => {
    const { begin } = setup();
    begin(0, body()).done(usage(0, 0, 5000), body());
    assert.equal(begin(30, body()).cold, false);
  });

  it("counts a safeguards request as activity on the lane", () => {
    const { begin } = setup();
    const short = body({ system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] });
    begin(0, short).done(usage(0, 5000, 0), short);
    begin(4, { ...short, safeguards: {} });
    assert.equal(begin(4, short).cold, false);
  });

  it("prices a Haiku cold resume at the tier of its prompt", () => {
    const { advisor, begin } = setup();
    const short = body({ model: "claude-haiku-5-5", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] });
    begin(0, short).done(usage(0, 200_000, 0), short);
    begin(10, short).done(usage(0, 200_000, 0), short);
    const [report] = advisor.stats().recentColdResumes;
    const small = setup();
    small.begin(0, short).done(usage(0, 50_000, 0), short);
    small.begin(10, short).done(usage(0, 50_000, 0), short);
    // Four times the tokens at five times the rate.
    close(report.extraUsd, small.advisor.stats().recentColdResumes[0].extraUsd * 20);
  });
});

describe("1h cache writes", () => {
  it("cost 2x input in every estimate, and survive the Anthropic adapter", () => {
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } };
    const parsed = parseUsage(anthropicToOpenAI({ id: "m", content: [], usage }, "claude-sonnet-5-6").usage);
    assert.equal(parsed.cacheWrite1h, 1_000_000);
    close(estimateTokenCost({ inputCostPer1M: 2, outputCostPer1M: 10 }, parsed), 4);
    close(replyCost({ model: "claude-sonnet-5-6", cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 1_000_000 }).totalUsd, 4);
    close(replyCost({ model: "claude-sonnet-5-6", cacheWriteTokens: 1_000_000 }).totalUsd, 2.5);
  });
});

describe("shadow bill and savings", () => {
  it("does not present the fallback as one flat rate", () => {
    const plain = shadowBasis({ shadowBillInputPer1M: 0.5, shadowBillOutputPer1M: 2 });
    assert.deepEqual([plain.basis, plain.inputPer1M, plain.fallbackInputPer1M], ["model", null, 0.5]);
    const set = shadowBasis({ shadowBillInputPer1M: 3, shadowBillOutputPer1M: 15 });
    assert.deepEqual([set.basis, set.inputPer1M, set.outputPer1M], ["override", 3, 15]);
  });

  it("subtracts read_blob results from net savings", () => {
    resetToolCost();
    const body = { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "b", name: "mcp__stingyroute__read_blob", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "x".repeat(4000) }] }] };
    const { calls } = recordToolTurn({ session: "s" }, { model: "claude-sonnet-5-6", inputTokens: 2000 }, {}, body);
    assert.ok(calls[0].directUsd > 0);
    const totals = { keepWarmSpendUsd: 0 };
    const net = (retrievalUsd) => JSON.stringify(savingsSummary({ ...totals, retrievalUsd }));
    assert.notEqual(net(0), net(0.5));
  });
});

describe("arrival filters", () => {
  const ON = { STINGYROUTE_ARRIVAL_FILTERS: "1" };
  const gradle = sample("gradle").output;
  beforeEach(resetArrivalFilters);

  it("keep a session whose cache marker moved off the opening message", () => {
    const blobDir = fs.mkdtempSync(path.join(dir, "b-"));
    const turns = (opening, extra = []) => ({ model: "claude-sonnet-5-6", messages: [
      { role: "user", content: opening },
      { role: "assistant", content: [{ type: "tool_use", id: "t0", name: "Bash", input: { command: "./gradlew build" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: gradle }] },
      ...extra,
    ] });
    const first = filterArrivals(turns([{ type: "text", text: "go", cache_control: { type: "ephemeral" } }]), { blobDir, env: ON }).body;
    const later = filterArrivals(turns("go", [{ role: "assistant", content: "ok" }, { role: "user", content: "more" }]), { blobDir, env: ON }).body;
    assert.notEqual(first.messages[2].content[0].content, gradle);
    assert.equal(later.messages[2].content[0].content, first.messages[2].content[0].content);
  });

  it("keep failure lines that look like progress", () => {
    const noise = Array.from({ length: 60 }, (_, i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg-${i} 12ms`);
    const bad = ["npm http fetch GET 404 https://registry.npmjs.org/nope 9ms", "npm verb request timed out for left-pad", "npm http fetch attempt 1 ECONNRESET"];
    const { text } = filterResult([...noise, ...bad, ...noise].join("\n"), { name: "Bash", arguments: { command: "npm install" } });
    for (const line of bad) assert.ok(text.includes(line), line);
    assert.doesNotMatch(text, /pkg-5 /);
  });
});

describe("diagnostics", () => {
  it("only reports a tool-search fallback when the rejected request deferred tools", () => {
    const stats = (rejectedUsedDeferral) => ({ lanes: [], totals: {}, fallbacks: [{ session: "s", status: 400, rejectedUsedDeferral }] });
    const mentions = (value) => JSON.stringify(mcpFindings(value)).includes("1 sessions sent");
    assert.equal(mentions(stats(false)), false);
    assert.equal(mentions(stats(true)), true);
  });

  it("passes the running proxy's MCP advice to doctor", async () => {
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ totals: {}, quotas: {}, budgetCaps: {}, mcp: { findings: [{ level: "warn", message: "too many tools" }, { level: "warn" }] } }));
    });
    const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
    try {
      const found = await checkPort(port);
      assert.equal(found.state, "stingyroute");
      assert.deepEqual(found.findings.map((row) => row.message), ["too many tools"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("bench", () => {
  it("replays every Phase 3 fixture file", async () => {
    const { fixtures, skipped } = await loadExtraFixtures();
    assert.deepEqual(skipped, []);
    assert.deepEqual([...new Set(fixtures.map((item) => item.phase3))].sort(), ["M", "N", "O"]);
  });

  it("does not let a 1h marker extend a 5m entry on a read", () => {
    const body = (ttl) => ({ system: [{ type: "text", text: "x".repeat(8000), cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }], messages: [] });
    const cost = inputCost([{ at: 0, body: body() }, { at: 60, body: body("1h") }, { at: 660, body: body("1h") }], "claude-sub");
    assert.equal(cost.write, 4000);
    assert.equal(cost.read, 2000);
  });
});
