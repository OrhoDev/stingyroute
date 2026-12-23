import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyVisionOffload,
  imageCacheKey,
  imageCachePath,
  resetImageCacheForTests,
  setImageCachePath,
  storeCachedImage,
} from "../src/image-cache.js";

const IMAGE = "data:image/png;base64,QUJDREVGR0g=";
const paid = { isFree: false };
const profile = { visionOffload: "sidecar" };

function bodyWithImage() {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is on screen?" },
          { type: "image_url", image_url: { url: IMAGE } },
        ],
      },
    ],
  };
}

describe("vision sidecar image cache", () => {
  let home;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-img-"));
    process.env.STINGYROUTE_HOME = home;
    setImageCachePath(path.join(home, "image-cache.json"));
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetImageCacheForTests();
    fs.rmSync(imageCachePath(), { force: true });
  });

  it("reuses a SHA-256 cache hit and skips the sidecar", async () => {
    const key = imageCacheKey(IMAGE);
    storeCachedImage(key, { description: "login form with Sign in", sidecarModel: "mock-vision", bytes: 8, hits: 0 });
    let calls = 0;
    const result = await applyVisionOffload(bodyWithImage(), {
      provider: paid,
      profile,
      settings: { imageCacheMaxEntries: 500 },
      headers: {},
      sidecar: async () => {
        calls += 1;
        return { description: "should not run" };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.imageCacheHits, 1);
    assert.match(result.body.messages[0].content[1].text, /\[Cached image \([0-9a-f]{12}\): login form with Sign in\]/);
  });

  it("calls the sidecar once on a miss and persists the cache atomically", async () => {
    let calls = 0;
    const result = await applyVisionOffload(bodyWithImage(), {
      provider: paid,
      profile,
      settings: { imageCacheMaxEntries: 500 },
      headers: {},
      sidecar: async (payload) => {
        calls += 1;
        assert.equal(payload.maxTokens, 300);
        assert.match(payload.prompt, /Describe this image tersely/);
        return { description: "settings panel, Save button", sidecarModel: "mock-vision" };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.imageCacheMisses, 1);
    assert.match(result.body.messages[0].content[1].text, /settings panel, Save button/);
    const file = imageCachePath();
    assert.equal(fs.existsSync(file), true);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const key = imageCacheKey(IMAGE);
    assert.equal(saved.entries[key].description, "settings panel, Save button");
    assert.equal(fs.readdirSync(home).some((name) => name.endsWith(".tmp")), false);
  });

  it("bypasses offload when X-Stingy-Raw-Vision is 1", async () => {
    let calls = 0;
    const input = bodyWithImage();
    const result = await applyVisionOffload(input, {
      provider: paid,
      profile,
      settings: {},
      headers: { "x-stingy-raw-vision": "1" },
      sidecar: async () => {
        calls += 1;
        return { description: "nope" };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.body.messages[0].content[1].image_url.url, IMAGE);
  });

  it("falls back to the raw image when the sidecar fails", async () => {
    const result = await applyVisionOffload(bodyWithImage(), {
      provider: paid,
      profile,
      settings: {},
      headers: {},
      sidecar: async () => {
        throw new Error("sidecar timeout");
      },
    });
    assert.equal(result.body.messages[0].content[1].image_url.url, IMAGE);
  });

  it("blocks nested vision offload on internal sidecar calls", async () => {
    let calls = 0;
    const result = await applyVisionOffload(bodyWithImage(), {
      provider: paid,
      profile,
      settings: {},
      headers: { "x-stingy-sidecar": "1" },
      runtime: { sidecar: true },
      sidecar: async () => {
        calls += 1;
        return { description: "nested" };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.body.messages[0].content[1].image_url.url, IMAGE);
  });
});
