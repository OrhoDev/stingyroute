import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { estimateTokensFromBody } from "../src/optimizer.js";
import { createProxyServer } from "../src/server.js";
import { loadState, resetMemoryForTests, setStatePath } from "../src/state.js";

const DATA = "A".repeat(400_000);
const URL_DATA = `data:image/jpeg;base64,${DATA}`;

describe("base64 images in token estimates", () => {
  it("counts every inline image shape as an image, not as text", () => {
    const shapes = {
      chat: { type: "image_url", image_url: { url: URL_DATA } },
      responses: { type: "input_image", image_url: URL_DATA },
      computer: { type: "computer_call_output", output: { type: "computer_screenshot", image_url: URL_DATA } },
      anthropic: { type: "image", source: { type: "base64", media_type: "image/jpeg", data: DATA } },
      gemini: { inlineData: { mimeType: "image/jpeg", data: DATA } },
      geminiSnake: { inline_data: { mime_type: "image/jpeg", data: DATA } },
    };
    for (const [name, part] of Object.entries(shapes)) {
      const tokens = estimateTokensFromBody({ messages: [{ role: "user", content: [part] }] });
      assert.ok(tokens >= 800 && tokens < 1000, `${name}: ${tokens}`);
    }
    // Long text is still text.
    assert.ok(estimateTokensFromBody({ content: DATA }) > 100_000);
  });

  for (const [title, usage] of [["billed prompt tokens", { prompt_tokens: 1200, completion_tokens: 2 }], ["an estimate when usage is missing", undefined], ["a billed prompt far above the estimate", { prompt_tokens: 2900, completion_tokens: 2 }]]) {
    it(`prices a free vision turn from ${title}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-vision-"));
      resetMemoryForTests();
      setStatePath(path.join(dir, "state.json"));
      const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
      const close = (server) => new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      });
      let received = "";
      const free = http.createServer((req, res) => {
        req.on("data", (chunk) => { received += chunk; });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }));
        });
      });
      process.env.VISION_MOCK_KEY = "provider-own-key";
      const proxy = createProxyServer({
        settings: { ...DEFAULT_SETTINGS, requestTimeoutMs: 5000 },
        profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, waterfall: ["free"] } },
        providers: [{ id: "free", dialect: "openai", baseUrl: `http://127.0.0.1:${await listen(free)}/v1`, apiKeyEnv: "VISION_MOCK_KEY", model: "mock-free", isFree: true, supportsVision: true, enabled: true }],
        runtime: { host: "127.0.0.1", proxyApiKey: "", maxBodyBytes: 1e7, blobSpilloverDir: path.join(dir, "blobs"), dailyBudgetDefault: 1 },
      });
      const origin = `http://127.0.0.1:${await listen(proxy)}`;
      const originalLog = console.log;
      console.log = () => {};
      try {
        const response = await fetch(`${origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: [{ type: "text", text: "what is on screen" }, { type: "image_url", image_url: { url: URL_DATA } }] }] }),
        });
        assert.equal(response.status, 200);
        await response.text();
        assert.ok(received.includes(DATA), "the image reaches the provider intact");

        const { totals } = loadState();
        for (const name of ["rawTokens", "forwardedTokens", "offloadedTokens"]) {
          assert.ok(totals[name] > 0 && totals[name] < 3000, `${name}: ${totals[name]}`);
        }
        if (usage) assert.equal(totals.offloadedTokens, usage.prompt_tokens);
        assert.ok(totals.offloadedSavedUsd > 0 && totals.offloadedSavedUsd < 0.01, `offloadedSavedUsd: ${totals.offloadedSavedUsd}`);
        const saved = totals.offloadedSavedUsd + (totals.strippedSavedUsd || 0);
        assert.ok(saved <= totals.shadowBillUsd + 1e-12, `saved ${saved} > shadow bill ${totals.shadowBillUsd}`);
      } finally {
        console.log = originalLog;
        delete process.env.VISION_MOCK_KEY;
        await Promise.all([close(proxy), close(free)]);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
