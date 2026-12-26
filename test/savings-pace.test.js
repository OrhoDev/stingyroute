import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fallbackPrice, priceFor, routedSavings, savingsSummary, subscriptionSavings } from "../src/pricing.js";
import { autoOffloadActive, computePace } from "../src/pace.js";
import { offloadTarget } from "../src/passthrough-claude.js";
import { DEFAULT_SETTINGS, normalizeSubscriptionPassthrough } from "../src/config.js";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState } from "../src/state.js";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 25, 12);

const limits = (utilization, hoursLeft, extra = {}) => ({
  at: NOW,
  headers: { "5h-utilization": String(utilization), "5h-reset": String((NOW + hoursLeft * HOUR) / 1000), ...extra },
});

describe("pricing", () => {
  it("finds a model under its usual spellings and returns null when unknown", () => {
    const sonnet = { input: 3, output: 15, cacheRead: 0.3 };
    for (const name of ["claude-sonnet-4-5", "anthropic/claude-sonnet-4.5", "claude-sonnet-4-5-20250929", "claude-sonnet-4-5[1m]"]) {
      assert.deepEqual(priceFor(name), sonnet, name);
    }
    assert.equal(priceFor("some-new-model"), null);
    assert.equal(priceFor("auto"), null);
    assert.deepEqual(priceFor("deepseek/x:free"), { input: 0, output: 0, cacheRead: 0 });
    assert.deepEqual(priceFor("m", [{ model: "m", inputCostPer1M: 2, outputCostPer1M: 4 }]), { input: 2, output: 4, cacheRead: 0.2 });
    assert.deepEqual(fallbackPrice({ shadowBillInputPer1M: 1, shadowBillOutputPer1M: 3 }), { input: 1, output: 3, cacheRead: 0.1 });
  });
});

describe("savings math", () => {
  const request = {
    rawTokens: 1_500_000,
    forwardedTokens: 1_000_000,
    completionTokens: 100_000,
    costUsd: 0,
    baseline: { input: 2, output: 10 },
    served: { input: 0, output: 0 },
    fallback: { input: 0.5, output: 2 },
  };

  it("values a free-tier turn against the requested model, or the fallback", () => {
    const known = routedSavings({ ...request, isFree: true });
    near(known.strippedSavedUsd, 1);
    near(known.offloadedSavedUsd, 3);
    assert.equal(known.offloadedTokens, 1_000_000);
    const unknown = routedSavings({ ...request, isFree: true, baseline: null });
    near(unknown.strippedSavedUsd, 0.25);
    near(unknown.offloadedSavedUsd, 0.7);
  });

  it("counts only stripped tokens on a paid turn that stayed on its model", () => {
    const same = routedSavings({ ...request, costUsd: 3, served: { input: 2, output: 10 } });
    near(same.strippedSavedUsd, 1);
    assert.equal(same.offloadedTokens, 0);
    assert.equal(same.offloadedSavedUsd, 0);
  });

  it("counts a switch to a cheaper model, and reports a costlier offload as a loss", () => {
    const cheaper = routedSavings({ ...request, switched: true, costUsd: 0.5 });
    near(cheaper.offloadedSavedUsd, 2.5);
    const dearer = routedSavings({ ...request, offloaded: true, costUsd: 4 });
    near(dearer.offloadedSavedUsd, -1);
  });

  it("values subscription cache reads at the gap to uncached input", () => {
    const value = subscriptionSavings({ model: "claude-sonnet-4-5", tokensStripped: 1_000_000, cacheReadTokens: 2_000_000, fallback: fallbackPrice() });
    // The rest of the prompt was all cache reads, so the stripped tokens would have been too.
    near(value.strippedSavedUsd, 0.3);
    near(value.subCacheSavedUsd, 5.4);
  });

  it("keeps cache reads out of net savings and values untracked history at the fallback", () => {
    const summary = savingsSummary({
      tokensStripped: 1_000_000,
      claudeSubTokensStripped: 1_000_000,
      strippedPricedTokens: 1_000_000,
      strippedSavedUsd: 3,
      offloadedTokens: 500,
      offloadedSavedUsd: 0.25,
      totalCachedTokens: 4000,
      cacheReadSavingsUsd: 0.01,
      claudeSubCacheReadTokens: 1_000_000,
    });
    assert.equal(summary.netSaved.tokens, 2_000_500);
    near(summary.netSaved.usd, 3 + 0.5 + 0.25);
    assert.equal(summary.cachePreserved.tokens, 1_004_000);
    near(summary.cachePreserved.usd, 0.01 + 0.45);
  });
});

describe("pace", () => {
  it("computes burn rate and time to limit from the window reset", () => {
    // 60% used two hours into the window: 30%/h, so the limit is 80 minutes away with 3h left.
    const pace = computePace(limits(0.6, 3), NOW);
    const [window] = pace.windows;
    near(window.burnPerHour, 0.3);
    near(window.msToLimit, (4 / 3) * HOUR);
    near(window.projectedUtilization, 1.5);
    assert.equal(window.limitBeforeReset, true);
    assert.equal(pace.level, "critical");
  });

  it("grades safe, hot and critical", () => {
    assert.equal(computePace(limits(0.2, 2.5), NOW).level, "safe");
    assert.equal(computePace(limits(0.55, 2.5), NOW).level, "hot");
    assert.equal(computePace(limits(0.8, 0.5), NOW).level, "hot");
    assert.equal(computePace(limits(0.92, 0.1), NOW).level, "critical");
  });

  it("does not project from the first minutes of a window", () => {
    const [window] = computePace(limits(0.1, 4.95), NOW).windows;
    assert.equal(window.burnPerHour, null);
    assert.equal(window.msToLimit, null);
    assert.equal(window.level, "safe");
  });

  it("takes the worst of the 5h and 7d windows and drops expired readings", () => {
    const both = computePace(limits(0.1, 2.5, { "7d-utilization": "0.95", "7d-reset": String((NOW + 24 * HOUR) / 1000) }), NOW);
    assert.equal(both.windows.length, 2);
    assert.equal(both.level, "critical");
    assert.equal(computePace(limits(0.9, -1), NOW), null);
    assert.equal(computePace(null, NOW), null);
  });
});

describe("auto-throttle threshold", () => {
  const config = (threshold, utilization, hoursLeft = 2) => ({
    settings: { subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, autoOffloadAtUtilization: threshold } },
    runtime: { claudeRateLimit: limits(utilization, hoursLeft) },
  });
  const req = (requestClass, agent) => ({ headers: { "x-claude-code-request-class": requestClass, "x-claude-code-agent-type": agent } });

  it("turns on at the threshold and not before", () => {
    assert.equal(autoOffloadActive(config(0.75, 0.74), NOW), false);
    assert.equal(autoOffloadActive(config(0.75, 0.75), NOW), true);
    assert.equal(autoOffloadActive(config(null, 0.99), NOW), false);
    assert.equal(autoOffloadActive(config(0.75, 0.99, -1), NOW), false);
  });

  it("offloads only eligible turns", () => {
    const over = config(0.75, 0.8);
    assert.equal(offloadTarget(req("auxiliary"), over, NOW), "auto");
    assert.equal(offloadTarget(req("subagent", "Explore"), over, NOW), "auto");
    assert.equal(offloadTarget(req("subagent", "Plan"), over, NOW), "");
    assert.equal(offloadTarget(req("main"), over, NOW), "");
    assert.equal(offloadTarget(req("auxiliary"), config(0.75, 0.5), NOW), "");
  });

  it("is off by default and rejects bad values", () => {
    assert.equal(normalizeSubscriptionPassthrough({}).autoOffloadAtUtilization, null);
    assert.equal(normalizeSubscriptionPassthrough({ autoOffloadAtUtilization: 0.8 }).autoOffloadAtUtilization, 0.8);
    for (const bad of [0, 1.5, "0.8", true]) {
      assert.throws(() => normalizeSubscriptionPassthrough({ autoOffloadAtUtilization: bad }), /autoOffloadAtUtilization/);
    }
  });
});

describe("GET /api/stats", () => {
  it("throttles past the threshold and prices the offload against the requested model", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-pace-"));
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
    const close = (server) => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
    let anthropicTurns = 0;
    const anthropic = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        anthropicTurns += 1;
        res.writeHead(200, {
          "content-type": "application/json",
          "anthropic-ratelimit-unified-5h-utilization": "0.9",
          "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
        });
        res.end(JSON.stringify({ id: "msg_1", type: "message", content: [], usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 1_000_000 } }));
      });
    });
    const cheap = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
      });
    });
    process.env.PACE_MOCK_KEY = "provider-own-key";
    const proxy = createProxyServer({
      settings: {
        ...DEFAULT_SETTINGS,
        requestTimeoutMs: 5000,
        subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true, autoOffloadAtUtilization: 0.8 },
      },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["cheap"] } },
      providers: [{ id: "cheap", dialect: "openai", baseUrl: `http://127.0.0.1:${await listen(cheap)}/v1`, apiKeyEnv: "PACE_MOCK_KEY", model: "mock-cheap", isFree: true, enabled: true }],
      runtime: { host: "127.0.0.1", proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 1, anthropicPassthroughUrl: `http://127.0.0.1:${await listen(anthropic)}` },
    });
    const origin = `http://127.0.0.1:${await listen(proxy)}`;
    const originalLog = console.log;
    console.log = () => {};
    try {
      const turn = async () => (await fetch(`${origin}/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer oauth-token", "anthropic-beta": "oauth", "content-type": "application/json", "x-claude-code-request-class": "auxiliary" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 16, messages: [{ role: "user", content: "title this" }] }),
      })).text();
      // No reading yet, so the first turn stays on the subscription and brings one back.
      await turn();
      await turn();
      assert.equal(anthropicTurns, 1);
      assert.equal(loadState().totals.subOffloadedCount, 1);

      const stats = await (await fetch(`${origin}/api/stats`)).json();
      assert.deepEqual(stats.autoOffload, { at: 0.8, active: true });
      assert.equal(stats.pace.windows[0].utilization, 0.9);
      assert.equal(stats.pace.level, "critical");
      assert.equal(stats.savings.cachePreserved.tokens, 1_000_000);
      near(stats.savings.cachePreserved.usd, 2.7);
      const net = stats.savings.netSaved;
      assert.ok(net.offloadedTokens > 0);
      near(net.offloadedUsd, (net.offloadedTokens * 3 + 2 * 15) / 1_000_000);
    } finally {
      console.log = originalLog;
      delete process.env.PACE_MOCK_KEY;
      await Promise.all([close(proxy), close(anthropic), close(cheap)]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
