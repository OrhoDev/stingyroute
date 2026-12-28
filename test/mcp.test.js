import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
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
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["delegate_cheap", "read_image_cached", "fetch_clean", "read_blob", "plan_usage", "review_local"]);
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

function gitIn(cwd, args, extraEnv = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "mcp-test",
      GIT_AUTHOR_EMAIL: "mcp-test@example.test",
      GIT_COMMITTER_NAME: "mcp-test",
      GIT_COMMITTER_EMAIL: "mcp-test@example.test",
      ...extraEnv,
    },
  });
  if (result.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || result.stdout || result.error));
  }
  return result.stdout;
}

async function withCwd(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(previous);
  }
}

function startCaptureProxy() {
  const seen = { bodies: [], headers: [], calls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.calls += 1;
      seen.headers.push(req.headers);
      seen.bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", choices: [{ message: { role: "assistant", content: "reviewed" } }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

describe("mcp audit fixes", () => {
  let home;
  let config;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-mcp-audit-"));
    config = {
      settings: { imageCacheMaxEntries: 50, requestTimeoutMs: 5000 },
      profiles: { auto: { waterfall: ["free"], dailyBudgetUsd: 1 } },
      runtime: { port: 8787, blobSpilloverDir: path.join(home, "blobs"), proxyApiKey: "" },
    };
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function reviewRepo(setup, target, extraEnv = {}) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-mcp-review-"));
    const proxy = await startCaptureProxy();
    const cfg = { ...config, runtime: { ...config.runtime, port: proxy.port } };
    const saved = {};
    for (const [key, value] of Object.entries(extraEnv)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      gitIn(repo, ["init", "-q"]);
      gitIn(repo, ["config", "user.email", "mcp-test@example.test"]);
      gitIn(repo, ["config", "user.name", "mcp-test"]);
      fs.writeFileSync(path.join(repo, ".env"), "DB_HOST=db.internal.example\nPASSWORD=hunter2-plain\nSERVICE_TOKEN=zzz999secret\n");
      fs.writeFileSync(path.join(repo, "plan.md"), "safe plan\n");
      gitIn(repo, ["add", "-f", ".env", "plan.md"]);
      gitIn(repo, ["commit", "-q", "-m", "seed"]);
      setup(repo);
      let text;
      await withCwd(repo, async () => {
        text = await reviewLocal({ target, allowPaid: false }, cfg);
      });
      return { text: String(text), uploaded: proxy.seen.bodies.join("\n"), calls: proxy.seen.calls };
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await new Promise((resolve) => proxy.server.close(resolve));
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  function assertNoEnvSecrets(result) {
    for (const secret of ["hunter2-plain", "zzz999secret", "db.internal.example"]) {
      assert.equal(result.uploaded.includes(secret), false, "uploaded diff leaked " + secret + ": " + result.uploaded);
    }
  }

  it("review_local git-staged does not leak .env lines after git mv .env leaked.txt plus an added line", async () => {
    const setup = (repo) => {
      gitIn(repo, ["mv", ".env", "leaked.txt"]);
      fs.appendFileSync(path.join(repo, "leaked.txt"), "EXTRA=1\n");
      gitIn(repo, ["add", "leaked.txt"]);
    };
    assertNoEnvSecrets(await reviewRepo(setup, "git-staged"));
    // Same move when rename detection is turned off in the user's git config.
    assertNoEnvSecrets(await reviewRepo(setup, "git-staged", {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.renames",
      GIT_CONFIG_VALUE_0: "false",
    }));
  });

  it("review_local git-staged does not leak .env lines copied into a plain filename", async () => {
    const unchanged = (repo) => {
      fs.copyFileSync(path.join(repo, ".env"), path.join(repo, "copied.txt"));
      fs.appendFileSync(path.join(repo, "copied.txt"), "EXTRA=1\n");
      gitIn(repo, ["add", "copied.txt"]);
    };
    assertNoEnvSecrets(await reviewRepo(unchanged, "git-staged"));

    const modifiedSource = (repo) => {
      fs.copyFileSync(path.join(repo, ".env"), path.join(repo, "copied.txt"));
      fs.appendFileSync(path.join(repo, ".env"), "NEW_VALUE=1\n");
      gitIn(repo, ["add", "-f", ".env", "copied.txt"]);
    };
    assertNoEnvSecrets(await reviewRepo(modifiedSource, "git-staged"));
  });

  it("review_local still uploads ordinary staged changes next to untouched secrets", async () => {
    const result = await reviewRepo((repo) => {
      fs.appendFileSync(path.join(repo, "plan.md"), "add a null test\n");
      gitIn(repo, ["add", "plan.md"]);
    }, "git-staged");
    assert.equal(result.calls, 1);
    assert.match(result.uploaded, /add a null test/);
  });

  it("initialize negotiates protocolVersion against the supported list", async () => {
    for (const version of ["2025-03-26", "2025-11-25", "2026-07-28"]) {
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } }, config);
      assert.equal(res.result.protocolVersion, version);
    }
    for (const version of ["1999-01-01", "2024-11-05", "", 42, undefined]) {
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: version } }, config);
      assert.equal(res.result.protocolVersion, "2025-11-25", "unsupported version " + String(version));
    }
    const missing = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "initialize" }, config);
    assert.equal(missing.result.protocolVersion, "2025-11-25");
  });

  it("ignores requests without an id and does not run tools", async () => {
    const proxy = await startCaptureProxy();
    const cfg = { ...config, runtime: { ...config.runtime, port: proxy.port } };
    try {
      const note = await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, cfg);
      assert.equal(note, null);
      const call = await handleMcpMessage({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "delegate_cheap", arguments: { task: "x", input: "y" } },
      }, cfg);
      assert.equal(call, null);
      const ping = await handleMcpMessage({ jsonrpc: "2.0", method: "ping" }, cfg);
      assert.equal(ping, null);
      assert.equal(proxy.seen.calls, 0);
    } finally {
      await new Promise((resolve) => proxy.server.close(resolve));
    }
  });

  it("returns -32600 Invalid Request for wrong jsonrpc versions, batch arrays, and non-objects", async () => {
    const wrong = await handleMcpMessage({ jsonrpc: "1.0", id: 5, method: "ping" }, config);
    assert.deepEqual(wrong, { jsonrpc: "2.0", id: 5, error: { code: -32600, message: "Invalid Request" } });
    const noId = await handleMcpMessage({ id: "abc", method: "ping" }, config);
    assert.equal(noId.error.code, -32600);
    assert.equal(noId.id, "abc");
    const batch = await handleMcpMessage([{ jsonrpc: "2.0", id: 6, method: "ping" }], config);
    assert.deepEqual(batch, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    for (const bad of [null, "ping", 7]) {
      const res = await handleMcpMessage(bad, config);
      assert.equal(res.error.code, -32600);
      assert.equal(res.id, null);
    }
  });

  it("read_blob reports a missing blob without leaking the local disk path", async () => {
    const missingId = "0123456789abcdef";
    assert.throws(() => readBlobSlice({ id: missingId }, config), (err) => {
      assert.match(err.message, /blob not found/);
      assert.equal(err.message.includes(home), false);
      assert.equal(err.message.includes(missingId), false);
      return true;
    });
    const res = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "read_blob", arguments: { id: missingId } },
    }, config);
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /blob not found/);
    assert.equal(res.result.content[0].text.includes(home), false);
    assert.equal(res.result.content[0].text.includes(os.tmpdir()), false);
  });

  it("forwards Authorization: Bearer <proxyApiKey> on MCP proxy calls", async () => {
    const proxy = await startCaptureProxy();
    const cfg = { ...config, runtime: { ...config.runtime, port: proxy.port, proxyApiKey: "sr_mcp_secret" } };
    const file = path.join(process.cwd(), "test-mcp-audit-review.md");
    try {
      const { delegateCheap } = await import("../src/mcp.js");
      await delegateCheap({ task: "summarize", input: "hello" }, cfg);
      assert.equal(proxy.seen.calls, 1);
      assert.equal(proxy.seen.headers[0].authorization, "Bearer sr_mcp_secret");
      fs.writeFileSync(file, "review this\n");
      await reviewLocal({ target: "file", path: file }, cfg);
      assert.equal(proxy.seen.calls, 2);
      assert.equal(proxy.seen.headers[1].authorization, "Bearer sr_mcp_secret");
    } finally {
      fs.rmSync(file, { force: true });
      await new Promise((resolve) => proxy.server.close(resolve));
    }
  });
});
