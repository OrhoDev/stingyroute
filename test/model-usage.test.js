import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadState, recordCompletion, recordSubscriptionTurn, resetMemoryForTests, setStatePath, snapshotHealth } from "../src/state.js";

describe("per-model usage", () => {
  it("adds up routed and subscription turns by provider and model, per day and all time", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-models-"));
    setStatePath(path.join(dir, "state.json"));
    const state = loadState({ persist: false });
    const turn = { provider: "groq", model: "llama", isFree: true, promptTokens: 100, cachedTokens: 40, completionTokens: 5 };
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    recordCompletion(state, turn, yesterday);
    recordCompletion(state, turn);
    recordSubscriptionTurn(state, { mode: "claude-sub", model: "opus", inputTokens: 10, cacheReadTokens: 20, outputTokens: 3 });
    const { today, all } = snapshotHealth(state, { providers: [] }).modelUsage;
    const pick = (rows, provider) => rows.find((row) => row.provider === provider);
    assert.equal(pick(today, "groq").requests, 1);
    assert.equal(pick(all, "groq").requests, 2);
    assert.equal(pick(all, "groq").freeRequests, 2);
    assert.equal(pick(all, "groq").inputTokens, 200);
    assert.equal(pick(today, "claude-sub").inputTokens, 30);
    resetMemoryForTests();
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("counts today's totals from the start of the day", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-today-"));
    setStatePath(path.join(dir, "state.json"));
    const state = loadState({ persist: false });
    const turn = { provider: "groq", model: "llama", isFree: true, promptTokens: 100, rawTokens: 120, forwardedTokens: 100 };
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    recordCompletion(state, turn, yesterday);
    recordCompletion(state, turn);
    recordSubscriptionTurn(state, { mode: "claude-sub", model: "opus", inputTokens: 10 });
    const { todayTotals, totals, today } = snapshotHealth(state, { providers: [] });
    assert.equal(totals.requests, 2);
    assert.equal(todayTotals.requests, 1);
    assert.equal(todayTotals.freeHits, 1);
    assert.equal(todayTotals.tokensStripped, 20);
    assert.equal(todayTotals.claudeSubRequests, 1);
    assert.equal(today.base, undefined);
    assert.equal(Object.values(state.days).filter((day) => day.base).length, 1);
    resetMemoryForTests();
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
