import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fallbackPrice, rateCard, routedSavings, savingsSummary, shadowFor } from "../src/pricing.js";
import { cliffOrder, resetAuxOffload } from "../src/aux-offload.js";
import { estimateTokenCost } from "../src/router.js";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { setStatePath, resetMemoryForTests, loadState, recordKeepWarmSpend, recordFailedAttempt } from "../src/state.js";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

describe("price tables", () => {
  it("has write, read and long-context rates", () => {
    const sonnet = rateCard("claude-sonnet-5-6");
    assert.deepEqual([sonnet.input, sonnet.write5m, sonnet.write1h, sonnet.cacheRead], [2, 2.5, 4, 0.1]);
    const small = rateCard("claude-haiku-5-5", [], 100_000);
    assert.deepEqual([small.input, small.output, small.longContext], [0.1, 0.5, false]);
    const large = rateCard("claude-haiku-5-5", [], 100_001);
    near(large.input, 0.5);
    near(large.output, 2.5);
    near(large.cacheRead, 0.05);
    near(large.write5m, 0.625);
    near(large.write1h, 1);
    const sol = rateCard("gpt-6.2-sol", [], 272_001);
    assert.deepEqual([sol.input, sol.output, sol.write30m, sol.write12h], [4, 15, 5, 10]);
    assert.equal(rateCard("some-new-model"), null);
  });

  it("bills Haiku past 100k at the higher tier unless the provider sets its own", () => {
    const provider = { model: "claude-haiku-5-5", inputCostPer1M: 0.1, outputCostPer1M: 0.5 };
    const used = { prompt: 200_000, completion: 0 };
    near(estimateTokenCost(provider, used), 0.1);
    near(estimateTokenCost({ ...provider, longContextThreshold: 500_000 }, used), 0.02);
  });
});

describe("shadow pricing", () => {
  const usage = { rawTokens: 1_000_000, promptTokens: 1_000_000, cacheReadTokens: 900_000, cacheWriteTokens: 50_000, outputTokens: 10_000 };

  it("prices a known model from its own rates, split by cache use", () => {
    const shadow = shadowFor({ model: "claude-sonnet-5-6", ...usage });
    assert.equal(shadow.basis, "model");
    // 50k uncached at $2, 900k read at $0.10, 50k written at $2.50, 10k output at $10.
    near(shadow.usd, 0.1 + 0.09 + 0.125 + 0.1);
  });

  it("scales the split to the prompt the client sent", () => {
    near(shadowFor({ model: "claude-sonnet-5-6", ...usage, rawTokens: 2_000_000, outputTokens: 0 }).usd, 2 * (0.1 + 0.09 + 0.125));
  });

  it("labels an unknown model as a fallback estimate and honors the user's override", () => {
    const unknown = shadowFor({ model: "auto", ...usage });
    assert.equal(unknown.basis, "fallback");
    near(unknown.usd, 0.5 + 0.02);
    const own = shadowFor({ model: "claude-sonnet-5-6", runtime: { shadowBillInputPer1M: 1, shadowBillOutputPer1M: 2 }, ...usage });
    assert.equal(own.basis, "override");
    near(own.usd, 1 + 0.02);
  });

  it("charges an offload baseline for cache reads at the read price", () => {
    const value = routedSavings({
      rawTokens: 1_000_000, forwardedTokens: 1_000_000, completionTokens: 0, costUsd: 0, offloaded: true,
      baseline: rateCard("claude-sonnet-5-6"), served: { input: 0, output: 0 }, fallback: fallbackPrice(),
      parts: { promptTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 },
    });
    near(value.offloadedSavedUsd, 0.1);
  });

  it("subtracts ping cost and failed offload attempts from savings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-net-"));
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    const state = loadState();
    recordKeepWarmSpend(state, { costUsd: 0.25 });
    recordKeepWarmSpend(state, { costUsd: 9, isFree: true });
    recordFailedAttempt(state, { costUsd: 0.1, offloaded: true });
    recordFailedAttempt(state, { costUsd: 5 });
    state.totals.offloadedSavedUsd += 1;
    state.totals.shadowBillUsd = 3;
    state.totals.shadowModelUsd = 2;
    const summary = savingsSummary(state.totals);
    near(summary.netSaved.usd, 1 - 0.1 - 0.25);
    near(summary.netSaved.keepWarmPingUsd, 0.25);
    near(summary.shadowBill.estimatedUsd, 1);
    assert.match(summary.shadowBill.label, /estimates/);
    resetMemoryForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("Haiku 5.5 cliff in offload selection", () => {
  const providers = [
    { id: "haiku", model: "claude-haiku-5-5", inputCostPer1M: 0.1, outputCostPer1M: 0.5 },
    { id: "luna", model: "gpt-6-luna", inputCostPer1M: 0.1, outputCostPer1M: 0.5 },
    { id: "deepseek", model: "deepseek-chat", inputCostPer1M: 0.28, outputCostPer1M: 0.42 },
    { id: "sonnet", model: "claude-sonnet-5-6", inputCostPer1M: 2, outputCostPer1M: 10 },
  ];
  const all = ["haiku", "luna", "deepseek", "sonnet"];

  it("keeps the user's order up to 100k", () => {
    assert.deepEqual(cliffOrder(providers, all, 100_000), all);
  });

  it("moves Haiku behind the targets that are cheaper past 100k, and no further", () => {
    assert.deepEqual(cliffOrder(providers, all, 150_000), ["luna", "deepseek", "haiku", "sonnet"]);
    assert.deepEqual(cliffOrder(providers, ["haiku", "sonnet"], 150_000), ["haiku", "sonnet"]);
  });

  it("decides on the lane's first request and keeps the pin as the prompt grows", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cliff-"));
    const home = process.env.STINGYROUTE_HOME;
    process.env.STINGYROUTE_HOME = dir;
    process.env.CLIFF_MOCK_KEY = "k";
    resetMemoryForTests();
    resetAuxOffload();
    setStatePath(path.join(dir, "state.json"));
    const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
    const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
    const models = [];
    const upstream = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        models.push(JSON.parse(raw).model);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }));
      });
    });
    const baseUrl = `http://127.0.0.1:${await listen(upstream)}/v1`;
    const provider = (id, model, input, output) => ({ id, model, baseUrl, dialect: "openai", apiKeyEnv: "CLIFF_MOCK_KEY", isFree: false, enabled: true, inputCostPer1M: input, outputCostPer1M: output, resetUtcHour: 0 });
    const proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, auxOffload: { enabled: true, target: "cheap", explorer: true, auxiliary: true, compaction: false } },
      profiles: {
        auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 5, waterfall: ["main"] },
        cheap: { compression: "off", outputStyle: "off", dailyBudgetUsd: 5, waterfall: ["haiku", "luna"] },
      },
      providers: [provider("main", "claude-sonnet-5-6", 2, 10), provider("haiku", "claude-haiku-5-5", 0.1, 0.5), provider("luna", "gpt-6-luna", 0.1, 0.5)],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 4e6, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 5 },
    });
    const originalLog = console.log;
    console.log = () => {};
    try {
      const origin = `http://127.0.0.1:${await listen(proxy)}`;
      const send = async (agent, text) => (await fetch(`${origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-claude-code-session-id": "s", "x-claude-code-agent-type": "Explore", "x-claude-code-agent-id": agent },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: text }] }),
      })).text();
      const huge = "word ".repeat(120_000);
      await send("big", huge);
      await send("small", "hi");
      await send("small", huge);
      assert.deepEqual(models, ["gpt-6-luna", "claude-haiku-5-5", "claude-haiku-5-5"]);
    } finally {
      console.log = originalLog;
      delete process.env.CLIFF_MOCK_KEY;
      if (home === undefined) delete process.env.STINGYROUTE_HOME;
      else process.env.STINGYROUTE_HOME = home;
      await Promise.all([close(proxy), close(upstream)]);
      resetAuxOffload();
      resetMemoryForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
