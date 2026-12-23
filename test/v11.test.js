import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  stripLogNoise,
  collapseProgressBars,
  optimizeRequest,
  decideCacheControl,
  staticPrefixTokens,
} from "../src/optimizer.js";
import { resetMemoryForTests, setStatePath, resetPrefixCache } from "../src/state.js";
import { cacheRoi, computeCost, skipReason, cliffMultipliers, worstCaseInputCost, selectCandidates } from "../src/router.js";

const settings = {
  redactSecretsOnFreeTiers: false,
  historyTruncation: "always",
  keepRecentToolMessages: 0,
  olderToolMaxChars: 40,
  singleToolMaxChars: 12000,
};

describe("v1.1 savings pack", () => {
  let blobDir;

  before(() => {
    blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-v11-"));
    setStatePath(path.join(blobDir, "state.json"));
  });

  after(() => {
    fs.rmSync(blobDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetPrefixCache();
  });

  it("strips ANSI, collapses CR progress bars, keeps CRLF, folds repeated logs, and leaves diffs untouched", () => {
    const noisy = "\u001b[31mERROR\u001b[0m start\rDownloading 10%\rDownloading 100%\nkeep-crlf\r\n2026-01-01T12:00:00Z tick\n2026-01-01T12:00:01Z tick\n12:00:02 tick\nok";
    const cleaned = stripLogNoise(noisy, "light");
    assert.doesNotMatch(cleaned.text, /\u001b\[/);
    assert.match(cleaned.text, /Downloading 100%/);
    assert.doesNotMatch(cleaned.text, /Downloading 10%/);
    assert.match(cleaned.text, /keep-crlf\r\n/);
    assert.match(cleaned.text, /^2026-01-01T12:00:00Z tick$/m);
    assert.match(cleaned.text, /\(\.\.\.repeated 3 times\)/);
    assert.equal(collapseProgressBars("a\r\nb"), "a\r\nb");

    const diff = ["diff --git a/x b/x", "@@ -1,3 +1,3 @@", " keep", "-old", "+new", "+new", "+new"].join("\n");
    const diffOut = stripLogNoise(diff, "aggressive");
    assert.equal(diffOut.text, diff);

    const off = stripLogNoise(noisy, "off");
    assert.equal(off.text, noisy);
  });

  it("dedups only newer tool text and images, keeps earlier turns identical, and skips stubs or long gaps", () => {
    const payload = "duplicate-tool-output-" + "x".repeat(420);
    const image = "data:image/png;base64," + "A".repeat(80);
    const paid = { isFree: false, mayLogOrTrain: false, explicitCacheControl: false };
    const first = optimizeRequest(
      {
        messages: [
          { role: "user", content: "go" },
          { role: "tool", content: payload },
          { role: "user", content: [{ type: "image_url", image_url: { url: image } }] },
          { role: "tool", content: payload },
          { role: "user", content: [{ type: "image_url", image_url: { url: image } }] },
        ],
      },
      paid,
      { ...settings, historyTruncation: "off", keepRecentToolMessages: 5 },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(first.body.messages[1].content, payload);
    assert.match(first.body.messages[3].content, /\[Unchanged from earlier turn #1 — sha256:[0-9a-f]{12}\]/);
    assert.equal(first.body.messages[2].content[0].image_url.url, image);
    assert.match(first.body.messages[4].content[0].text, /\[Same image as earlier turn #2, unchanged — sha256:[0-9a-f]{12}\]/);

    const stubbed = optimizeRequest(
      {
        messages: [
          { role: "tool", content: payload },
          { role: "tool", content: "recent" },
          { role: "tool", content: payload },
        ],
      },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, keepRecentToolMessages: 1 },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(stubbed.body.messages[0].content, payload);
    assert.match(stubbed.body.messages[2].content, /\[Unchanged from earlier turn #0 — sha256:[0-9a-f]{12}\]/);

    const far = [{ role: "tool", content: payload }];
    for (let i = 0; i < 17; i += 1) far.push({ role: "user", content: "pad-" + i });
    far.push({ role: "tool", content: payload });
    const gapped = optimizeRequest(
      { messages: far },
      paid,
      { ...settings, historyTruncation: "off", keepRecentToolMessages: 20 },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(gapped.body.messages[0].content, payload);
    assert.equal(gapped.body.messages[gapped.body.messages.length - 1].content, payload);
  });

  it("leaves image data strings inside text untouched, across turns and within one message", () => {
    const uri = "data:image/png;base64," + "A".repeat(400);
    const code = `fix this: const a = "${uri}";`;
    const both = `a = "${uri}"; b = "${uri}";`;
    const image = { role: "user", content: [{ type: "image_url", image_url: { url: uri } }] };
    const result = optimizeRequest(
      {
        messages: [
          { role: "user", content: code },
          { role: "assistant", content: "ok" },
          { role: "user", content: code },
          { role: "user", content: both },
          image,
          { role: "assistant", content: "seen" },
          image,
        ],
      },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, historyTruncation: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(result.body.messages[2].content, code);
    assert.equal(result.body.messages[3].content, both);
    assert.match(result.body.messages[6].content[0].text, /Same image as earlier turn #4/);
  });

  it("gates cache_control by min tokens and reuse, then keeps it sticky", () => {
    const provider = { explicitCacheControl: true, minCacheTokens: 1024 };
    const small = { messages: [{ role: "system", content: "short" }, { role: "user", content: "hi" }] };
    assert.equal(decideCacheControl(provider, small).reason, "below_min_cache");

    const prefix = "S".repeat(4000);
    const oneShot = {
      messages: [
        { role: "system", content: prefix },
        { role: "user", content: "hi" },
      ],
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    };
    assert.ok(staticPrefixTokens(oneShot) >= 1024);
    const first = decideCacheControl(provider, oneShot, 1_000);
    assert.equal(first.attach, false);
    assert.equal(first.reason, "one_shot_skip_cache");

    const second = decideCacheControl(provider, oneShot, 2_000);
    assert.equal(second.attach, true);

    const third = decideCacheControl(provider, { ...oneShot, messages: [...oneShot.messages, { role: "assistant", content: "ok" }] }, 3_000);
    assert.equal(third.attach, true);

    resetPrefixCache();
    const multi = {
      messages: [
        { role: "system", content: prefix },
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "user", content: "three" },
      ],
    };
    assert.equal(decideCacheControl(provider, multi, 4_000).attach, true);

    const implicit = decideCacheControl({ explicitCacheControl: false, minCacheTokens: 1 }, multi, 5_000);
    assert.equal(implicit.attach, false);

    const roi = cacheRoi(
      { inputCostPer1M: 1, cachedInputCostPer1M: 0.1, cacheWriteMultiplier: 1.25, cacheReadMultiplier: 0.1 },
      { cached: 1_000_000, cacheWrite: 1_000_000 },
    );
    assert.equal(roi.cacheReadSavingsUsd, 0.9);
    assert.equal(roi.cacheWritePremiumUsd, 0.25);
    assert.equal(roi.netCacheRoiUsd, 0.65);
  });

  it("flags long-context cliffs, applies multipliers, and enforces uncached maxRequestCostUsd", () => {
    process.env.K = "test-key";
    const provider = {
      id: "paid",
      enabled: true,
      isFree: false,
      apiKeyEnv: "K",
      inputCostPer1M: 1,
      cachedInputCostPer1M: 0.1,
      outputCostPer1M: 2,
      longContextThreshold: 100,
      longContextInputMultiplier: 2,
      longContextOutputMultiplier: 2,
      supportsTools: true,
      supportsVision: true,
      resetUtcHour: 0,
    };
    assert.equal(cliffMultipliers(provider, 100).nearCliff, false);
    assert.equal(cliffMultipliers(provider, 101).nearCliff, true);
    const cheap = computeCost(provider, { prompt: 100, cached: 0, completion: 50, promptIncludesCached: true });
    const cliff = computeCost(provider, { prompt: 101, cached: 0, completion: 50, promptIncludesCached: true });
    assert.equal(Number(cheap.toFixed(8)), Number(((100 * 1 + 50 * 2) / 1e6).toFixed(8)));
    assert.equal(Number(cliff.toFixed(8)), Number(((101 * 2 + 50 * 4) / 1e6).toFixed(8)));

    const state = { quotas: {}, days: {}, calibration: {} };
    const ctx = {
      profile: { maxRequestCostUsd: 0.00005 },
      profileName: "auto",
      agent: "browser-agent",
      state,
      now: Date.now(),
      estimatedTokens: 101,
      bodyBytes: 10,
      config: { runtime: { dailyBudgetDefault: 1 }, settings: {} },
    };
    assert.equal(skipReason(provider, ctx), "max-request-cost");
    assert.ok(worstCaseInputCost(provider, 101) > 0.00005);

    const config = {
      settings: { maxRequestCostUsd: 0.00005 },
      profiles: { auto: { waterfall: ["paid"], dailyBudgetUsd: 1 } },
      providers: [{ ...provider, dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "x" }],
      runtime: { dailyBudgetDefault: 1, blobSpilloverDir: blobDir },
    };
    const picked = selectCandidates(config, { messages: [{ role: "user", content: "x".repeat(400) }] }, config.profiles.auto, "auto", "browser-agent", state);
    assert.equal(picked.selected.length, 0);
    assert.equal(picked.skipped[0].reason, "max-request-cost");
  });
});
