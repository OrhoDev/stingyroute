import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setStatePath, loadState, resetMemoryForTests, quotaBucket, dailyResetStart } from "../src/state.js";
import { skipReason, selectCandidates, computeCost, computeShadow, resolveAgent } from "../src/router.js";
import { checkHistoryLoop } from "../src/loop-guard.js";
import { estimateInputTokens } from "../src/state.js";
import { parseRetryAfter, looksLikeDailyQuota } from "../src/adapters/http.js";

function baseConfig(providers, waterfall) {
  return {
    settings: { defaultCooldownSeconds: 60, dailyQuotaCooldownSeconds: 3600 },
    profiles: { auto: { waterfall, dailyBudgetUsd: 0.5, excludeTrainingFree: false } },
    providers,
    runtime: { dailyBudgetDefault: 0.5, shadowBillInputPer1M: 0.5, shadowBillOutputPer1M: 2 },
  };
}

describe("router", () => {
  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-state-"));
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
  });

  it("skips providers over rolling RPM and shares quotaGroup pools", () => {
    const state = loadState();
    const now = Date.now();
    const sharedA = { id: "a", quotaGroup: "pool", rpmLimit: 2, resetUtcHour: 0, enabled: true, isFree: true, apiKeyEnv: "K" };
    const sharedB = { id: "b", quotaGroup: "pool", rpmLimit: 2, resetUtcHour: 0, enabled: true, isFree: true, apiKeyEnv: "K" };
    process.env.K = "test-key";
    const bucket = quotaBucket(state, "pool", 0, now);
    bucket.rpm = [now - 1000, now - 500];
    const ctx = {
      profile: {},
      profileName: "auto",
      agent: "default",
      state,
      now,
      estimatedTokens: 10,
      hasImages: false,
      hasTools: false,
      config: { runtime: { dailyBudgetDefault: 0.5 } },
    };
    assert.equal(skipReason(sharedA, ctx), "rpm");
    assert.equal(skipReason(sharedB, ctx), "rpm");
  });

  it("rolls daily TPD/RPD windows at resetUtcHour including half hours", () => {
    const reset = 18.5;
    const before = Date.UTC(2026, 11, 22, 18, 0, 0);
    const after = Date.UTC(2026, 11, 22, 19, 0, 0);
    assert.equal(dailyResetStart(reset, after) - dailyResetStart(reset, before), 24 * 60 * 60 * 1000);
    const state = loadState();
    const bucket = quotaBucket(state, "vaaya-free", reset, after);
    bucket.tpd = 195000;
    bucket.rpd = 10;
    const rolled = quotaBucket(state, "vaaya-free", reset, after + 24 * 60 * 60 * 1000);
    assert.equal(rolled.tpd, 0);
    assert.equal(rolled.rpd, 0);
  });

  it("parses Retry-After seconds and HTTP dates and detects daily quota text", () => {
    assert.equal(parseRetryAfter("12"), 12);
    const future = new Date(Date.now() + 5000).toUTCString();
    const seconds = parseRetryAfter(future);
    assert.equal(seconds >= 3 && seconds <= 6, true);
    assert.equal(looksLikeDailyQuota("You exceeded your tokens_per_day TPD quota"), true);
    assert.equal(looksLikeDailyQuota("slow down"), false);
  });

  it("filters vision, max body is handled by caller, and excludeTrainingFree skips logging free tiers", () => {
    process.env.K = "test-key";
    const providers = [
      { id: "text", enabled: true, isFree: true, mayLogOrTrain: false, supportsVision: false, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 0 },
      { id: "train", enabled: true, isFree: true, mayLogOrTrain: true, supportsVision: true, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 0 },
      { id: "paid", enabled: true, isFree: false, mayLogOrTrain: false, supportsVision: true, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 0 },
      { id: "vaaya", enabled: true, isFree: true, mayLogOrTrain: true, supportsVision: false, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 18.5, maxBodyBytes: 524288 },
    ];
    const config = baseConfig(providers, ["text", "train", "paid"]);
    const state = loadState();
    const visionBody = {
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,xx" } }] }],
    };
    const vision = selectCandidates(config, visionBody, config.profiles.auto, "auto", "default", state);
    assert.deepEqual(vision.selected.map((p) => p.id), ["train", "paid"]);

    const coding = { ...config.profiles.auto, excludeTrainingFree: true, waterfall: ["text", "train", "paid"] };
    const filtered = selectCandidates(config, { messages: [{ role: "user", content: "hi" }] }, coding, "coding", "default", state);
    assert.deepEqual(filtered.selected.map((p) => p.id), ["text", "paid"]);

    const huge = { messages: [{ role: "user", content: "x".repeat(530000) }] };
    const sized = selectCandidates(
      { ...config, profiles: { auto: { ...config.profiles.auto, waterfall: ["vaaya", "paid"] } } },
      huge,
      { ...config.profiles.auto, waterfall: ["vaaya", "paid"] },
      "auto",
      "default",
      state,
    );
    assert.deepEqual(sized.selected.map((p) => p.id), ["paid"]);
    assert.equal(sized.skipped.some((s) => s.id === "vaaya" && s.reason === "max-body"), true);
  });

  it("blocks paid fallbacks after the daily budget while keeping free providers", () => {
    process.env.K = "test-key";
    const providers = [
      { id: "free", enabled: true, isFree: true, mayLogOrTrain: false, supportsVision: true, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 0 },
      { id: "paid", enabled: true, isFree: false, mayLogOrTrain: false, supportsVision: true, supportsTools: true, apiKeyEnv: "K", resetUtcHour: 0 },
    ];
    const config = baseConfig(providers, ["free", "paid"]);
    const state = loadState();
    const day = new Date().toISOString().slice(0, 10);
    state.days[day] = { paidSpendUsd: 0.5, shadowBillUsd: 1, byAgent: { default: 0.5 }, byProfile: { auto: 0.5 } };
    const picked = selectCandidates(config, { messages: [{ role: "user", content: "hi" }] }, config.profiles.auto, "auto", "default", state);
    assert.deepEqual(picked.selected.map((p) => p.id), ["free"]);
  });

  it("computes cached-token pricing and the shadow bill", () => {
    const provider = { inputCostPer1M: 0.1, cachedInputCostPer1M: 0.014, outputCostPer1M: 0.4 };
    const cost = computeCost(provider, { prompt: 1_000_000, cached: 400_000, completion: 500_000 });
    const expected = (600_000 * 0.1 + 400_000 * 0.014 + 500_000 * 0.4) / 1_000_000;
    assert.equal(Number(cost.toFixed(6)), Number(expected.toFixed(6)));
    const shadow = computeShadow({ shadowBillInputPer1M: 0.5, shadowBillOutputPer1M: 2 }, 1_000_000, 500_000);
    assert.equal(shadow, 0.5 + 1);
  });

  it("never treats PROXY_API_KEY as an agent name", () => {
    assert.equal(resolveAgent({ authorization: "Bearer sr_not_an_agent" }), "default");
    assert.equal(resolveAgent({ "x-stingy-agent": "browser-agent" }), "browser-agent");
    assert.equal(resolveAgent({ "x-stingy-agent": "__proto__" }), "default");
    assert.equal(resolveAgent({ "x-stingy-agent": "toString" }), "default");
    assert.equal(resolveAgent({ "x-stingy-agent": "constructor" }), "default");
  });

  it("stops counting a tool loop after a new user turn and treats threshold 0 as off", () => {
    const call = (id) => ({ role: "assistant", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] });
    const looped = [
      { role: "user", content: "go" },
      call("1"),
      { role: "tool", tool_call_id: "1", content: "x" },
      call("2"),
      { role: "tool", tool_call_id: "2", content: "x" },
      call("3"),
      { role: "tool", tool_call_id: "3", content: "x" },
    ];
    assert.equal(checkHistoryLoop(looped, { loopThreshold: 3, loopAllowlist: [] }).blocked, true);
    assert.equal(checkHistoryLoop([...looped, { role: "assistant", content: "stopped" }, { role: "user", content: "stop and do something else" }], { loopThreshold: 3, loopAllowlist: [] }).blocked, false);
    assert.equal(checkHistoryLoop([{ role: "user", content: "hi" }], { loopThreshold: 0, loopAllowlist: [] }).blocked, false);
    const reminder = [...looped, { role: "user", content: "continue" }];
    assert.equal(checkHistoryLoop(reminder, { loopThreshold: 3, loopAllowlist: [] }).blocked, true);
  });

  it("checks TPM and max body against the optimized payload, not the raw DOM dump", () => {
    process.env.K = "test-key";
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-blobs-"));
    const noisy = `<html><head><style>${"x".repeat(2000)}</style><script>${"y".repeat(2000)}</script></head><body>${"<div>noise</div>".repeat(40000)}</body></html>`;
    const body = {
      messages: [
        { role: "user", content: "read the page" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read_page", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: noisy },
      ],
    };
    const rawTokens = estimateInputTokens(body, 1);
    assert.equal(rawTokens > 180000, true);

    const providers = [
      {
        id: "gemini",
        enabled: true,
        isFree: true,
        mayLogOrTrain: true,
        supportsVision: true,
        supportsTools: true,
        apiKeyEnv: "K",
        resetUtcHour: 0,
        tpmLimit: 180000,
      },
      {
        id: "vaaya",
        enabled: true,
        isFree: true,
        mayLogOrTrain: true,
        supportsVision: false,
        supportsTools: true,
        apiKeyEnv: "K",
        resetUtcHour: 18.5,
        maxBodyBytes: 524288,
      },
    ];
    const config = {
      ...baseConfig(providers, ["gemini", "vaaya"]),
      settings: {
        redactSecretsOnFreeTiers: true,
        historyTruncation: "free-only",
        keepRecentToolMessages: 2,
        olderToolMaxChars: 600,
        singleToolMaxChars: 12000,
      },
      runtime: { dailyBudgetDefault: 0.5, blobSpilloverDir: blobDir },
    };
    config.profiles.auto.compression = "aggressive";
    const state = loadState();
    const picked = selectCandidates(config, body, config.profiles.auto, "auto", "default", state);
    assert.deepEqual(picked.selected.map((p) => p.id), ["gemini", "vaaya"]);
    assert.equal(picked.skipped.length, 0);

    const huge = {
      messages: [
        { role: "user", content: "read the page" },
        { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read_page", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: `${noisy}${"Z".repeat(600 * 1024)}` },
      ],
    };
    assert.equal(Buffer.byteLength(JSON.stringify(huge)) > 524288, true);
    const sized = selectCandidates(config, huge, config.profiles.auto, "auto", "default", state);
    assert.equal(sized.selected.some((p) => p.id === "vaaya"), true);
    assert.equal(sized.skipped.some((s) => s.id === "vaaya" && s.reason === "max-body"), false);
    fs.rmSync(blobDir, { recursive: true, force: true });
  });
});
