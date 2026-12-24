import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleMcpMessage, reviewLocal, readBlobSlice } from "../src/mcp.js";
import { writeBlob } from "../src/blobs.js";
import {
  imageCachePath,
  loadImageCache,
  lookupCachedImage,
  resetImageCacheForTests,
  setImageCachePath,
  storeCachedImage,
} from "../src/image-cache.js";
import { applyProviderToConfig } from "../src/add-provider.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const MCP_SRC = path.join(ROOT, "src", "mcp.js");
const GROQ_STRIP = ["logprobs", "logit_bias", "top_logprobs", "messages[].name"];

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "wave3",
      GIT_AUTHOR_EMAIL: "wave3@example.test",
      GIT_COMMITTER_NAME: "wave3",
      GIT_COMMITTER_EMAIL: "wave3@example.test",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout || result.error}`);
  }
  return result.stdout;
}

function sampleConfig() {
  return {
    settings: { requestTimeoutMs: 5000 },
    profiles: { auto: { waterfall: ["keep-free"], dailyBudgetUsd: 0.5 } },
    providers: [
      {
        id: "keep-free",
        dialect: "openai",
        baseUrl: "https://example.test/v1",
        apiKeyEnv: "KEEP_API_KEY",
        model: "keep-model",
        isFree: true,
      },
    ],
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function startReviewProxy() {
  const seen = { bodies: [], calls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.calls += 1;
      seen.bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "mock-mini",
        stingyroute: { provider: "free", model: "mock-mini", costUsd: 0 },
        choices: [{ message: { role: "assistant", content: "reviewed" } }],
      }));
    });
  });
  return listen(server).then((port) => ({ server, port, seen }));
}

function holdExclusiveLock(file) {
  if (process.platform === "win32") {
    const child = spawn("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$p = $env:STINGY_LOCK_FILE; $fs = [System.IO.File]::Open($p, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('locked'); [Console]::In.ReadLine() | Out-Null; $fs.Close()",
    ], {
      env: { ...process.env, STINGY_LOCK_FILE: file },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("timed out waiting for exclusive file lock"));
      }, 8000);
      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
        if (out.includes("locked")) {
          clearTimeout(timer);
          resolve({
            release() {
              try { child.stdin.write("\n"); } catch { /* ignore */ }
              child.kill();
            },
          });
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        if (!out.includes("locked")) {
          clearTimeout(timer);
          reject(new Error(`exclusive lock helper exited ${code}`));
        }
      });
    });
  }
  fs.chmodSync(file, 0);
  return Promise.resolve({
    release() {
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    },
  });
}

function runMcpStdio({ home, stdinText, endStdin = true }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "mcp"], {
      env: { ...process.env, STINGYROUTE_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp stdio timed out\nstdout=${stdout}\nstderr=${stderr}`));
    }, 8000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.write(stdinText);
    if (endStdin) child.stdin.end();
  });
}

function parseStdoutJsonLines(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((line) => line.trim());
  return lines.map((line) => JSON.parse(line));
}

describe("fix-wave3 mcp/image-cache/add-provider", () => {
  let home;
  let blobDir;
  let config;
  let previousHome;

  before(() => {
    previousHome = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave3-"));
    process.env.STINGYROUTE_HOME = home;
    blobDir = path.join(home, "blobs");
    fs.mkdirSync(blobDir, { recursive: true });
    setImageCachePath(path.join(home, "image-cache.json"));
    resetImageCacheForTests();
    config = {
      settings: { imageCacheMaxEntries: 50, requestTimeoutMs: 5000 },
      profiles: { auto: { waterfall: ["free"], dailyBudgetUsd: 1 } },
      runtime: { port: 8787, blobSpilloverDir: blobDir, proxyApiKey: "" },
    };
  });

  after(() => {
    if (previousHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetImageCacheForTests();
    fs.rmSync(imageCachePath(), { force: true });
    try { fs.rmSync(`${imageCachePath()}.lock`, { force: true }); } catch { /* ignore */ }
  });

  it("H20 review_local git-diff drops tracked .env hunks so PASSWORD=hunter2-plain is not uploaded", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-h20-diff-"));
    const proxy = await startReviewProxy();
    const cfg = { ...config, runtime: { ...config.runtime, port: proxy.port } };
    try {
      git(repo, ["init"]);
      git(repo, ["config", "user.email", "wave3@example.test"]);
      git(repo, ["config", "user.name", "wave3"]);
      fs.writeFileSync(path.join(repo, ".env"), "FOO=bar\n");
      fs.writeFileSync(path.join(repo, "plan.md"), "safe plan\n");
      git(repo, ["add", ".env", "plan.md"]);
      git(repo, ["commit", "-m", "seed"]);
      fs.writeFileSync(path.join(repo, ".env"), "FOO=bar\nPASSWORD=hunter2-plain\n");
      fs.writeFileSync(path.join(repo, "plan.md"), "safe plan\nadd a null test\n");
      await withCwd(repo, async () => {
        const text = await reviewLocal({ target: "git-diff", allowPaid: false }, cfg);
        assert.match(text, /reviewed|no unstaged diff|sensitive/i);
      });
      const uploaded = proxy.seen.bodies.join("\n");
      assert.equal(uploaded.includes("PASSWORD=hunter2-plain"), false);
      assert.equal(uploaded.includes("hunter2-plain"), false);
      if (proxy.seen.calls > 0) {
        assert.match(uploaded, /add a null test/);
      }
    } finally {
      await close(proxy.server);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("H20 review_local git-staged drops tracked .env hunks so PASSWORD=hunter2-plain is not uploaded", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-h20-staged-"));
    const proxy = await startReviewProxy();
    const cfg = { ...config, runtime: { ...config.runtime, port: proxy.port } };
    try {
      git(repo, ["init"]);
      git(repo, ["config", "user.email", "wave3@example.test"]);
      git(repo, ["config", "user.name", "wave3"]);
      fs.writeFileSync(path.join(repo, ".env"), "FOO=bar\n");
      git(repo, ["add", ".env"]);
      git(repo, ["commit", "-m", "seed"]);
      fs.writeFileSync(path.join(repo, ".env"), "FOO=bar\nPASSWORD=hunter2-plain\n");
      git(repo, ["add", ".env"]);
      await withCwd(repo, async () => {
        const text = await reviewLocal({ target: "git-staged", allowPaid: false }, cfg);
        assert.match(String(text), /no staged diff|sensitive|reviewed/i);
      });
      const uploaded = proxy.seen.bodies.join("\n");
      assert.equal(uploaded.includes("PASSWORD=hunter2-plain"), false);
      assert.equal(uploaded.includes("hunter2-plain"), false);
      assert.equal(proxy.seen.calls, 0);
    } finally {
      await close(proxy.server);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("H22 Trigger A loads image-cache.json rewritten with a UTF-8 BOM", () => {
    storeCachedImage("keep-me", { description: "keep-me-entry", bytes: 4 });
    const file = imageCachePath();
    const original = fs.readFileSync(file);
    resetImageCacheForTests();
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original]));
    const loaded = loadImageCache();
    assert.equal(loaded.entries["keep-me"]?.description, "keep-me-entry");
    const hit = lookupCachedImage("keep-me");
    assert.equal(hit?.description, "keep-me-entry");
    storeCachedImage("after-bom", { description: "after-bom-entry", bytes: 2 });
    resetImageCacheForTests();
    const disk = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    assert.equal(disk.entries["keep-me"]?.description, "keep-me-entry");
    assert.equal(disk.entries["after-bom"]?.description, "after-bom-entry");
  });

  it("H22 Trigger B exclusive lock or EBUSY must not let the next store wipe keep-me entries", async () => {
    storeCachedImage("keep-me", { description: "keep-me-entry", bytes: 4 });
    const file = imageCachePath();
    resetImageCacheForTests();
    const lock = await holdExclusiveLock(file);
    try {
      try {
        loadImageCache();
      } catch {
        // Fail-safe throw is acceptable while the file is unreadable.
      }
      try {
        lookupCachedImage("keep-me");
      } catch {
        // Fail-safe throw is acceptable while the file is unreadable.
      }
    } finally {
      lock.release();
      await sleep(150);
    }
    storeCachedImage("after-lock", { description: "after-lock-entry", bytes: 2 });
    const after = fs.readFileSync(file, "utf8");
    assert.notEqual(after.trim(), "{}");
    assert.notEqual(after.trim(), '{\n  "version": 1,\n  "order": [],\n  "entries": {}\n}');
    resetImageCacheForTests();
    const disk = JSON.parse(after.replace(/^\uFEFF/, ""));
    assert.equal(disk.entries["keep-me"]?.description, "keep-me-entry");
    assert.equal(disk.entries["after-lock"]?.description, "after-lock-entry");
  });

  it("H22 damaged JSON must not overwrite disk with an empty cache", () => {
    storeCachedImage("keep-me", { description: "keep-me-entry", bytes: 4 });
    const file = imageCachePath();
    resetImageCacheForTests();
    fs.writeFileSync(file, "{not-valid-json");
    try {
      storeCachedImage("after-damage", { description: "nope", bytes: 1 });
    } catch {
      // Fail-safe throw is acceptable.
    }
    const after = fs.readFileSync(file, "utf8");
    assert.equal(after.includes("{not-valid-json") || after.includes("keep-me-entry"), true);
    assert.notEqual(after.trim(), "{}");
    const parsedEmpty = after.trim() === '{\n  "version": 1,\n  "order": [],\n  "entries": {}\n}';
    assert.equal(parsedEmpty, false);
  });

  it("M26 read_blob rejects symlink escape and keeps the 16-hex id check", () => {
    const id = writeBlob("blob-body-for-m26", blobDir);
    const slice = readBlobSlice({ id, offset: 0, limit: 4 }, config);
    assert.match(slice, /^blob/);
    assert.throws(() => readBlobSlice({ id: "../etc/passwdxxxx" }, config), /16 hex/);
    assert.throws(() => readBlobSlice({ id: "zzzzzzzzzzzzzzzz" }, config), /16 hex/);

    const outside = path.join(home, "outside-secret.txt");
    fs.writeFileSync(outside, "SYMLINK-SECRET-SHOULD-NOT-LEAK");
    const linkId = "aaaaaaaaaaaaaaaa";
    const linkPath = path.join(blobDir, `${linkId}.txt`);
    let linked = false;
    try {
      fs.symlinkSync(outside, linkPath, "file");
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.throws(() => readBlobSlice({ id: linkId }, config), /reject|symlink|path/i);
      return;
    }

    // Windows often denies symlink creation without elevation. Fall back to a
    // hardlink plus a source-level check that read_blob uses lstat/realpath.
    try {
      fs.linkSync(outside, linkPath);
    } catch {
      // Hardlink may also be denied across volumes; the source check still applies.
    }
    const source = fs.readFileSync(MCP_SRC, "utf8");
    const fnStart = source.indexOf("export function readBlobSlice");
    assert.ok(fnStart >= 0, "readBlobSlice must exist");
    const fnBody = source.slice(fnStart, source.indexOf("const TOOLS", fnStart));
    assert.match(fnBody, /lstatSync/);
    assert.match(fnBody, /isSymbolicLink/);
    assert.match(fnBody, /realpathSync/);
    if (fs.existsSync(linkPath)) {
      const stat = fs.lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        assert.throws(() => readBlobSlice({ id: linkId }, config), /reject|symlink|path/i);
      }
    }
  });

  it("M27 malformed stdin JSON lines emit JSON-RPC Parse error and keep stdout JSON-only", async () => {
    const result = await runMcpStdio({
      home,
      stdinText: "{not-json\n{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n",
    });
    const messages = parseStdoutJsonLines(result.stdout);
    assert.ok(messages.length >= 2, `expected parse error plus ping, got ${result.stdout}`);
    assert.deepEqual(messages[0], {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    assert.equal(messages[1].id, 7);
    assert.deepEqual(messages[1].result, {});
    for (const line of result.stdout.split(/\r?\n/).filter((row) => row.trim())) {
      JSON.parse(line);
    }
  });

  it("M28 server/discover returns dual-era MCP 2026-07-28 metadata alongside legacy initialize", async () => {
    const discover = await handleMcpMessage({
      jsonrpc: "2.0",
      id: "discover-1",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "wave3", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }, config);
    assert.equal(discover.jsonrpc, "2.0");
    assert.equal(discover.id, "discover-1");
    assert.ok(Array.isArray(discover.result.supportedVersions));
    assert.equal(discover.result.supportedVersions.includes("2026-07-28"), true);
    assert.deepEqual(discover.result.capabilities.tools, {});
    assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "stingyroute");
    assert.equal(typeof discover.result._meta["io.modelcontextprotocol/serverInfo"].version, "string");

    const init = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    }, config);
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "stingyroute");
    const ping = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, config);
    assert.deepEqual(ping.result, {});
  });

  it("M29 process A load then process B store from-b then process A store from-a keeps both entries", () => {
    storeCachedImage("seed", { description: "seed-entry", bytes: 1 });
    resetImageCacheForTests();
    loadImageCache();
    const cacheFile = imageCachePath();
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import { setImageCachePath, storeCachedImage } from ${JSON.stringify(pathToFileUrl(path.join(ROOT, "src", "image-cache.js")))};
       setImageCachePath(${JSON.stringify(cacheFile)});
       storeCachedImage("from-b", { description: "from-b", bytes: 2 });`,
    ], {
      encoding: "utf8",
      env: { ...process.env, STINGYROUTE_HOME: home },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    storeCachedImage("from-a", { description: "from-a", bytes: 3 });
    resetImageCacheForTests();
    const disk = JSON.parse(fs.readFileSync(cacheFile, "utf8").replace(/^\uFEFF/, ""));
    assert.equal(disk.entries.seed?.description, "seed-entry");
    assert.equal(disk.entries["from-b"]?.description, "from-b");
    assert.equal(disk.entries["from-a"]?.description, "from-a");
  });

  it("L16 default Groq stripFields when adding Groq URLs", () => {
    const raw = sampleConfig();
    applyProviderToConfig(raw, {
      id: "groq-added",
      dialect: "openai",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKeyEnv: "GROQ_API_KEY",
      model: "openai/gpt-oss-120b",
      isFree: true,
    });
    const added = raw.providers.find((item) => item.id === "groq-added");
    assert.deepEqual(added.stripFields, GROQ_STRIP);

    const other = sampleConfig();
    applyProviderToConfig(other, {
      id: "cerebras-added",
      dialect: "openai",
      baseUrl: "https://api.cerebras.ai/v1",
      apiKeyEnv: "CEREBRAS_API_KEY",
      model: "llama",
      isFree: true,
    });
    assert.deepEqual(other.providers.find((item) => item.id === "cerebras-added").stripFields, []);
  });

  it("L20 processes a final stdin line with no trailing newline", async () => {
    const result = await runMcpStdio({
      home,
      stdinText: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
    });
    const messages = parseStdoutJsonLines(result.stdout);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, 42);
    assert.deepEqual(messages[0].result, {});
  });

  it("L21 looksSensitiveReviewPath blocks credentials.json, id_rsa*, *.p12, *.pfx, *.jks, .npmrc, .netrc", async () => {
    const workspace = fs.mkdtempSync(path.join(process.cwd(), "test-wave3-l21-"));
    const names = [
      "credentials.json",
      "id_rsa",
      "id_rsa.pub",
      "id_rsa_backup",
      "client.p12",
      "client.pfx",
      "store.jks",
      ".npmrc",
      ".netrc",
    ];
    try {
      for (const name of names) {
        const file = path.join(workspace, name);
        fs.writeFileSync(file, `secret-in-${name}\n`);
        await assert.rejects(
          () => reviewLocal({ target: "file", path: file }, config),
          /sensitive|rejected/i,
          name,
        );
      }
      const safe = path.join(workspace, "notes.md");
      fs.writeFileSync(safe, "safe notes\n");
      const proxy = await startReviewProxy();
      try {
        const text = await reviewLocal(
          { target: "file", path: safe },
          { ...config, runtime: { ...config.runtime, port: proxy.port } },
        );
        assert.match(text, /reviewed/);
      } finally {
        await close(proxy.server);
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

function pathToFileUrl(file) {
  const resolved = path.resolve(file).replace(/\\/g, "/");
  return resolved.startsWith("/") ? `file://${resolved}` : `file:///${resolved}`;
}
