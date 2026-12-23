import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleMcpMessage, assertPublicHttpUrl, readBlobSlice, fetchClean, readImageCached } from "../src/mcp.js";
import { writeBlob } from "../src/blobs.js";
import { storeCachedImage, sha256Hex, setImageCachePath, resetImageCacheForTests } from "../src/image-cache.js";
import { selectCandidates } from "../src/router.js";
import { setStatePath, loadState, resetMemoryForTests } from "../src/state.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

describe("mcp", () => {
  let home;
  let blobDir;
  let config;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-mcp-"));
    process.env.STINGYROUTE_HOME = home;
    blobDir = path.join(home, "blobs");
    setImageCachePath(path.join(home, "image-cache.json"));
    resetImageCacheForTests();
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
    config = {
      settings: { imageCacheMaxEntries: 50, requestTimeoutMs: 5000 },
      runtime: { port: 8787, blobSpilloverDir: blobDir, proxyApiKey: "" },
    };
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("handles initialize, tools/list, and ping", async () => {
    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, config);
    assert.equal(init.result.protocolVersion, "2025-03-26");
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, config);
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["delegate_cheap", "read_image_cached", "fetch_clean", "read_blob"]);
    const ping = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "ping" }, config);
    assert.deepEqual(ping.result, {});
  });

  it("slices a blob and rejects invalid ids and path traversal", () => {
    const id = writeBlob("abcdefghijklmnopqrstuvwxyz", blobDir);
    const slice = readBlobSlice({ id, offset: 2, limit: 4 }, config);
    assert.match(slice, /^cdef/);
    assert.match(slice, /showing 2..6 of 26 chars/);
    assert.throws(() => readBlobSlice({ id: "../etc/passwd" }, config), /16 hex/);
    assert.throws(() => readBlobSlice({ id: "zzzzzzzzzzzzzzzz" }, config), /16 hex/);
  });

  it("blocks fetch_clean SSRF targets including mapped loopback", async () => {
    for (const url of ["http://localhost/", "http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/"]) {
      await assert.rejects(() => assertPublicHttpUrl(url), /blocked|http/);
    }
    await assert.rejects(() => fetchClean("http://127.0.0.1/redirect", { config }), /blocked/);
  });

  it("skips paid providers when X-Stingy-Free-Only is set", () => {
    process.env.K = "test-key";
    const providers = [
      { id: "paid", enabled: true, isFree: false, apiKeyEnv: "K", resetUtcHour: 0 },
      { id: "free", enabled: true, isFree: true, apiKeyEnv: "K", resetUtcHour: 0 },
    ];
    const cfg = {
      settings: {},
      profiles: { auto: { waterfall: ["paid", "free"], dailyBudgetUsd: 1 } },
      providers,
      runtime: { dailyBudgetDefault: 1, blobSpilloverDir: blobDir, freeOnly: true },
    };
    const picked = selectCandidates(cfg, { messages: [{ role: "user", content: "hi" }] }, cfg.profiles.auto, "auto", "mcp-delegate", loadState());
    assert.deepEqual(picked.selected.map((provider) => provider.id), ["free"]);
    assert.equal(picked.skipped.some((item) => item.id === "paid" && item.reason === "free_only"), true);
  });

  it("reads a local image from cache and rejects URLs", async () => {
    const file = path.join(home, "dot.png");
    const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    fs.writeFileSync(file, bytes);
    storeCachedImage(sha256Hex(bytes), { description: "a cached dot", bytes: bytes.length });
    const hit = await readImageCached({ path: file }, config);
    assert.match(hit, /a cached dot/);
    assert.match(hit, /cache HIT/);
    await assert.rejects(() => readImageCached({ path: "https://example.com/a.png" }, config), /local files only/);
  });

  it("sends X-Stingy-Free-Only from delegate_cheap", async () => {
    let seen = "";
    const server = http.createServer((req, res) => {
      seen = String(req.headers["x-stingy-free-only"] || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", choices: [{ message: { role: "assistant", content: "done" } }] }));
    });
    const port = await listen(server);
    const { delegateCheap } = await import("../src/mcp.js");
    const text = await delegateCheap(
      { task: "summarize", input: "hello", allowPaid: false },
      { ...config, runtime: { ...config.runtime, port } },
    );
    assert.equal(seen, "1");
    assert.match(text, /done/);
    await new Promise((resolve) => server.close(resolve));
  });
});
