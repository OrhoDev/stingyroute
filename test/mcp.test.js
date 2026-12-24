import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleMcpMessage, assertPublicHttpUrl, readBlobSlice, fetchClean, readImageCached, reviewLocal } from "../src/mcp.js";
import { optimizeText, detectClipKind } from "../src/optimizer.js";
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
      profiles: { auto: { waterfall: ["free"], dailyBudgetUsd: 1 } },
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
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["delegate_cheap", "read_image_cached", "fetch_clean", "read_blob", "review_local"]);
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
    const json = JSON.stringify({ note: "<script>keep-me</script>", html: "<!-- keep -->" });
    assert.equal(detectClipKind(json), "json");
    assert.match(optimizeText(json, { contentKind: "json", redact: false }).text, /keep-me/);
    assert.equal(optimizeText(json, { contentKind: "dom", redact: false }).text.includes("keep-me"), false);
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

  it("review_local rejects ../ path escape, symlink escape, .env, and providers.json", async () => {
    const workspace = fs.mkdtempSync(path.join(process.cwd(), "test-review-local-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-review-out-"));
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "outside secret");
    fs.writeFileSync(path.join(workspace, ".env"), "OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz");
    fs.writeFileSync(path.join(workspace, "providers.json"), "{\"providers\":[]}");
    const linkPath = path.join(workspace, "escape-link.txt");
    let linked = false;
    try {
      fs.symlinkSync(outsideFile, linkPath, "file");
      linked = true;
    } catch {
      try {
        fs.symlinkSync(outsideDir, linkPath, "junction");
        linked = true;
      } catch {
        linked = false;
      }
    }
    try {
      await assert.rejects(() => reviewLocal({ target: "file", path: path.join("..", "package.json") }, config), /escape|workspace|rejected/i);
      await assert.rejects(() => reviewLocal({ target: "file", path: path.join(workspace, "..", "..", "package.json") }, config), /escape|workspace|rejected/i);
      await assert.rejects(() => reviewLocal({ target: "file", path: path.join(workspace, ".env") }, config), /sensitive|rejected/i);
      await assert.rejects(() => reviewLocal({ target: "file", path: path.join(workspace, "providers.json") }, config), /sensitive|rejected/i);
      assert.equal(linked, true, "could not create a symlink or junction for the escape test");
      await assert.rejects(() => reviewLocal({ target: "file", path: linkPath }, config), /escape|workspace|rejected|regular file/i);
      const listed = await handleMcpMessage({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "review_local", arguments: { target: "file", path: path.join("..", "package.json") } },
      }, config);
      assert.equal(listed.result.isError, true);
      assert.match(listed.result.content[0].text, /escape|workspace|rejected/i);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("review_local reads a safe file, redacts secrets, stays free-only, and formats cost", async () => {
    const workspace = fs.mkdtempSync(path.join(process.cwd(), "test-review-local-"));
    const safeFile = path.join(workspace, "plan.md");
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    fs.writeFileSync(safeFile, `Review this plan.\nleaked ${secret}\nmissing tests for null input.\n`);
    let seenHeaders = {};
    let seenBody = "";
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seenHeaders = req.headers;
        seenBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          model: "mock-mini",
          stingyroute: { provider: "free", model: "mock-mini", costUsd: 0.0012 },
          choices: [{ message: { role: "assistant", content: "Add a null-input test." } }],
        }));
      });
    });
    const port = await listen(server);
    const cfg = { ...config, runtime: { ...config.runtime, port } };
    try {
      const text = await reviewLocal({ target: "file", path: safeFile, allowPaid: false }, cfg);
      assert.equal(String(seenHeaders["x-stingy-free-only"] || ""), "1");
      assert.equal(String(seenHeaders["x-stingy-agent"] || ""), "mcp-review");
      assert.equal(seenBody.includes(secret), false);
      assert.match(seenBody, /\[REDACTED_SECRET\]/);
      assert.match(seenBody, /"model":"auto"/);
      assert.match(text, /Add a null-input test/);
      assert.match(text, /\[stingyroute: free\/mock-mini \| \$0\.0012 \| \d+ chars\]/);

      const paid = await reviewLocal({ path: safeFile, allowPaid: true }, cfg);
      assert.equal(String(seenHeaders["x-stingy-free-only"] || ""), "");
      assert.match(paid, /\[stingyroute: free\/mock-mini \| \$0\.0012 \| \d+ chars\]/);

      await reviewLocal({ path: safeFile, allowPaid: "true" }, cfg);
      assert.equal(String(seenHeaders["x-stingy-free-only"] || ""), "1");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
