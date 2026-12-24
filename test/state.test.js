import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setStatePath, stateFilePath, loadState, resetMemoryForTests, flushStateSync, recordCompletion, snapshotHealth, cacheMetrics } from "../src/state.js";

describe("state cache metrics", () => {
  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cache-"));
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
  });

  it("reports token-weighted paid cacheHitRate instead of request-count percent", () => {
    const state = loadState();
    recordCompletion(state, {
      isFree: true,
      promptTokens: 1000,
      cachedTokens: 0,
      completionTokens: 10,
      rawTokens: 1000,
      forwardedTokens: 1000,
      costUsd: 0,
      shadowUsd: 0.001,
      agent: "browser-agent",
      profile: "browser",
      provider: "gemini-free",
    });
    for (let i = 0; i < 4; i += 1) {
      recordCompletion(state, {
        isFree: false,
        promptTokens: 10000,
        cachedTokens: 9000,
        completionTokens: 20,
        rawTokens: 10000,
        forwardedTokens: 10000,
        costUsd: 0.001,
        shadowUsd: 0.01,
        agent: "browser-agent",
        profile: "browser",
        provider: "openrouter-paid",
      });
    }

    const metrics = cacheMetrics(state.totals);
    const requestCountRate = state.totals.cacheHits / state.totals.requests;
    assert.equal(state.totals.requests, 5);
    assert.equal(state.totals.cacheHits, 4);
    assert.equal(Number(requestCountRate.toFixed(2)), 0.8);
    assert.equal(metrics.totalPaidPromptTokens, 40000);
    assert.equal(metrics.totalPaidCachedTokens, 36000);
    assert.equal(metrics.totalCachedTokens, 36000);
    assert.equal(metrics.allPromptTokens, 41000);
    assert.equal(metrics.cachedRequestCount, 4);
    assert.equal(Number(metrics.cacheHitRate.toFixed(2)), 0.9);
    assert.notEqual(Number(metrics.cacheHitRate.toFixed(2)), Number(requestCountRate.toFixed(2)));

    const snap = snapshotHealth(state, { providers: [{ id: "openrouter-paid", resetUtcHour: 0 }] });
    assert.equal(Number(snap.totals.cacheHitRate.toFixed(2)), 0.9);
    assert.equal(snap.totals.totalPaidPromptTokens, 40000);
    assert.equal(snap.totals.cachedRequestCount, 4);
  });

  it("repairs null state fields instead of crashing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-null-state-"));
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, JSON.stringify({ quotas: null, days: null, recent: null, calibration: null, totals: null }));
    setStatePath(file);
    resetMemoryForTests();
    const state = loadState({ reload: true });
    assert.equal(typeof state.quotas, "object");
    assert.equal(Array.isArray(state.recent), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps spend from a state file saved with a UTF-8 BOM", () => {
    const file = stateFilePath();
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ totals: { paidSpendUsd: 42 } }));
    resetMemoryForTests();
    assert.equal(loadState({ reload: true }).totals.paidSpendUsd, 42);
  });

  it("refuses a damaged state file and leaves it untouched", () => {
    const file = stateFilePath();
    const damaged = '{"totals":{"paidSpe';
    fs.writeFileSync(file, damaged);
    resetMemoryForTests();
    assert.throws(() => loadState({ reload: true }), /damaged/);
    flushStateSync();
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
    fs.writeFileSync(file, "[1,2]");
    resetMemoryForTests();
    assert.throws(() => loadState({ reload: true }), /damaged/);
  });

  it("starts empty when the state file is missing", () => {
    resetMemoryForTests();
    assert.equal(fs.existsSync(stateFilePath()), false);
    assert.equal(loadState({ reload: true }).totals.paidSpendUsd, 0);
  });

  it("lets one process hold the state lock and replaces a stale lock", async () => {
    const { acquireStateLock, releaseStateLock, stateLockPath } = await import("../src/state.js");
    const { spawn } = await import("node:child_process");
    acquireStateLock();
    acquireStateLock();
    assert.equal(fs.readFileSync(stateLockPath(), "utf8").split(/\r?\n/)[0], String(process.pid));
    const rival = `const s = await import(${JSON.stringify(new URL("../src/state.js", import.meta.url).href)}); s.setStatePath(${JSON.stringify(stateFilePath())}); try { s.acquireStateLock(); console.log("took"); } catch (err) { console.log(err.message); }`;
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", rival], { env: { ...process.env } });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.on("exit", () => resolve(text));
    });
    assert.match(out, new RegExp(`pid ${process.pid}`));
    releaseStateLock();
    assert.equal(fs.existsSync(stateLockPath()), false);
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => dead.on("exit", resolve));
    fs.writeFileSync(stateLockPath(), String(dead.pid));
    acquireStateLock();
    assert.equal(fs.readFileSync(stateLockPath(), "utf8").split(/\r?\n/)[0], String(process.pid));
    releaseStateLock();
  });

  it("fills missing day spend maps and replaces a lock whose live PID is not the original writer", async () => {
    const { acquireStateLock, releaseStateLock, stateLockPath, paidSpendToday, recordCompletion } = await import("../src/state.js");
    const { spawn } = await import("node:child_process");
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(stateFilePath(), JSON.stringify({ days: { [today]: { paidSpendUsd: 1.25 } }, totals: { paidSpendUsd: 1.25 } }));
    resetMemoryForTests();
    const loaded = loadState({ reload: true });
    assert.equal(paidSpendToday(loaded, "alice", "auto"), 0);
    assert.deepEqual(loaded.days[today].byAgent, {});
    recordCompletion(loaded, {
      isFree: false,
      promptTokens: 10,
      cachedTokens: 0,
      completionTokens: 2,
      rawTokens: 10,
      forwardedTokens: 10,
      costUsd: 0.5,
      shadowUsd: 0,
      agent: "alice",
      profile: "auto",
      provider: "paid",
    });
    assert.equal(loaded.days[today].byAgent.alice, 0.5);
    assert.equal(paidSpendToday({ days: { [today]: null } }, "alice", "auto"), 0);

    const dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore" });
    try {
      fs.writeFileSync(stateLockPath(), `${dummy.pid}\nnot-the-original-start`);
      acquireStateLock();
      assert.equal(fs.readFileSync(stateLockPath(), "utf8").split(/\r?\n/)[0], String(process.pid));
      releaseStateLock();
      fs.writeFileSync(stateLockPath(), String(dummy.pid));
      assert.throws(() => acquireStateLock(), /already writing/);
    } finally {
      dummy.kill();
      try { releaseStateLock(); } catch { /* already released */ }
      try { fs.unlinkSync(stateLockPath()); } catch { /* gone */ }
    }
  });

  it("converges calibration to the true ratio between actual and raw estimate", async () => {
    const { updateCalibration, calibrationFactor } = await import("../src/state.js");
    const state = { calibration: {} };
    for (let i = 0; i < 80; i += 1) {
      const estimated = 100 * calibrationFactor(state, "p");
      updateCalibration(state, "p", estimated, 160);
    }
    assert.equal(Math.abs(state.calibration.p - 1.6) < 0.01, true, String(state.calibration.p));
  });

  it("returns a null cacheHitRate when there are no paid prompt tokens", () => {
    const metrics = cacheMetrics({ totalPaidCachedTokens: 0, totalPaidPromptTokens: 0 });
    assert.equal(metrics.cacheHitRate, null);
    assert.equal(metrics.allCacheHitRate, null);
  });
});
