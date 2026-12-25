import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OUTPUT_ROW_MAX, emptyOutput, outputStats, recordOutputTurn, resetOutputRows } from "../src/output-waste.js";
import { replyCost } from "../src/pricing.js";
import { flushStateSync, loadState, recordOutput, resetMemoryForTests, setStatePath, snapshotHealth } from "../src/state.js";

const who = (session, agentType = "") => ({ session, agentType, agentId: "", requestClass: "" });
const turn = (outputTokens, extra = {}) => ({ model: "claude-sonnet-5-6", inputTokens: 100, cacheReadTokens: 900, outputTokens, ...extra });

beforeEach(() => resetOutputRows());

describe("output token telemetry", () => {
  it("prices output apart from fresh input and cache traffic", () => {
    const cost = replyCost({ model: "claude-sonnet-5-6", inputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6, outputTokens: 1e6 });
    assert.equal(cost.outputUsd, 10);
    assert.ok(Math.abs(cost.totalUsd - (10 + 2 + 0.1 + 2.5)) < 1e-9);
    assert.deepEqual(replyCost({ model: "claude-sonnet-5-6", isFree: true, outputTokens: 1e6 }), { outputUsd: 0, totalUsd: 0 });
  });

  it("tracks ratio and cost per session and agent", () => {
    const totals = emptyOutput();
    recordOutputTurn(totals, who("a"), turn(500));
    recordOutputTurn(totals, who("a", "Explore"), turn(100));
    recordOutputTurn(totals, null, turn(100));
    const stats = outputStats(totals);
    assert.equal(stats.sessions.length, 2);
    assert.equal(stats.sessions[0].outputPerInput, 0.5);
    assert.equal(stats.totals.outputTokens, 700);
    assert.ok(stats.totals.outputCostShare > 0 && stats.totals.outputCostShare < 1);
    assert.equal(recordOutputTurn(totals, who("a"), {}), null);
  });

  it("flags a spike only after a baseline, and only for large replies", () => {
    const totals = emptyOutput();
    assert.equal(recordOutputTurn(totals, who("a"), turn(9000)).spike, false);
    for (let i = 0; i < 3; i += 1) recordOutputTurn(totals, who("b"), turn(100));
    assert.equal(recordOutputTurn(totals, who("b"), turn(1500)).spike, false);
    assert.equal(recordOutputTurn(totals, who("b"), turn(8000)).spike, true);
    assert.equal(totals.spikes, 1);
  });

  it("bounds the session rows", () => {
    const totals = emptyOutput();
    for (let i = 0; i < OUTPUT_ROW_MAX + 30; i += 1) recordOutputTurn(totals, who(`s${i}`), turn(10));
    assert.equal(outputStats(totals).sessions.length, OUTPUT_ROW_MAX);
    assert.equal(totals.turns, OUTPUT_ROW_MAX + 30);
  });

  it("keeps totals across a restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-output-"));
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    recordOutput(loadState(), who("a"), turn(250), {});
    flushStateSync();
    const stats = snapshotHealth(loadState({ reload: true }), { providers: [] }).output;
    assert.equal(stats.totals.outputTokens, 250);
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shows the metrics on the dashboard without em dashes", () => {
    const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
    const added = html.slice(html.indexOf("<h2>Output Tokens</h2>"), html.indexOf("<h2>Subscription Mode</h2>"))
      + html.slice(html.indexOf("function renderOutput"), html.indexOf("function renderDiagnostics"));
    assert.match(added, /Est\. output cost/);
    assert.doesNotMatch(added, /—/);
  });
});
