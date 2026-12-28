import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWrapperArgv, gatewayLaunch, findBinary, buildSpawn, probeHealth } from "../src/wrapper.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const WINDOWS = process.platform === "win32";

// The fake CLI records what it received and exits with FAKE_EXIT.
const FAKE = `const fs = require("fs");
const keys = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_GATEWAY_HINT_HEADERS", "OPENAI_BASE_URL", "STINGYROUTE_API_KEY", "GROQ_API_KEY"];
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ args: process.argv.slice(2), env: Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null])) }));
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

function installFake(dir, name) {
  fs.writeFileSync(path.join(dir, "fake.cjs"), FAKE);
  if (WINDOWS) {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
  } else {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.cjs")}" "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Keep the developer's own keys, port and PATH casing out of the run.
function cleanEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|port|host|proxy_api_key|fake_.*|anthropic_.*|openai_.*|.*_api_key)$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("wrapper helpers", () => {
  it("passes everything after the tool name through untouched", () => {
    assert.deepEqual(parseWrapperArgv(["--port", "9000", "claude", "--port", "1", "--local", "-p", "x"]), {
      tool: "claude", local: false, port: 9000, args: ["--port", "1", "--local", "-p", "x"],
    });
    assert.equal(parseWrapperArgv(["clean-memory", "claude"]), null);
    assert.equal(parseWrapperArgv(["start"]), null);
    assert.equal(parseWrapperArgv([]), null);
  });

  it("builds a child env without touching the source env", () => {
    const baseEnv = { ANTHROPIC_API_KEY: "real", KEEP: "1" };
    const claude = gatewayLaunch("claude", { baseEnv, args: ["a"], port: 9000, proxyApiKey: "", platform: "linux" });
    assert.equal(claude.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:9000");
    assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, "stingyroute");
    assert.equal(claude.env.ANTHROPIC_API_KEY, undefined);
    assert.deepEqual(claude.args, ["a"]);
    assert.deepEqual(baseEnv, { ANTHROPIC_API_KEY: "real", KEEP: "1" });
    const win = gatewayLaunch("claude", { baseEnv: { Anthropic_Api_Key: "real" }, args: [], port: 1, platform: "win32" });
    assert.equal(win.env.Anthropic_Api_Key, undefined);
  });

  it("leaves Claude Code's own login in place with subscription passthrough", () => {
    const baseEnv = { Anthropic_Auth_Token: "stale", ANTHROPIC_API_KEY: "real" };
    const { env } = gatewayLaunch("claude", { baseEnv, args: [], port: 9000, proxyApiKey: "sr_test", claudeSub: true, platform: "win32" });
    assert.deepEqual(env, { ANTHROPIC_BASE_URL: "http://127.0.0.1:9000", CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1" });
  });

  it("drops ANTHROPIC_MODEL=auto only in subscription mode", () => {
    const model = (value, claudeSub) => gatewayLaunch("claude", { baseEnv: { ANTHROPIC_MODEL: value }, args: [], port: 1, claudeSub, platform: "linux" }).env.ANTHROPIC_MODEL;
    assert.equal(model("auto", true), undefined);
    assert.equal(model("claude-opus-5-6", true), "claude-opus-5-6");
    assert.equal(model("auto", false), "auto");
  });

  it("lets codex keep its ChatGPT login with subscription passthrough", () => {
    const run = (codexSub) => gatewayLaunch("codex", { baseEnv: { STINGYROUTE_API_KEY: "stale" }, args: ["exec"], port: 9000, proxyApiKey: "sr_test", codexSub, platform: "linux" });
    const sub = run(true);
    assert.equal(sub.env.STINGYROUTE_API_KEY, undefined);
    assert.ok(sub.args.includes("model_providers.stingyroute.requires_openai_auth=true"));
    assert.equal(sub.args.some((arg) => arg.includes("env_key")), false);
    const routed = run(false);
    assert.equal(routed.env.STINGYROUTE_API_KEY, "sr_test");
    assert.equal(routed.args.some((arg) => arg.includes("requires_openai_auth")), false);
  });

  it("finds nothing on an empty PATH", () => {
    assert.equal(findBinary("claude", { PATH: "" }), null);
  });

  it("runs npm shim targets directly so multi-line arguments survive", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-shim-"));
    try {
      fs.writeFileSync(path.join(dir, "cli.js"), "");
      fs.writeFileSync(path.join(dir, "tool.exe"), "");
      const js = path.join(dir, "js.cmd");
      fs.writeFileSync(js, '@ECHO off\r\nendLocal & "%_prog%"  "%dp0%\\cli.js" %*\r\n');
      const exe = path.join(dir, "exe.cmd");
      fs.writeFileSync(exe, '@ECHO off\r\n"%dp0%\\tool.exe"   %*\r\n');
      assert.deepEqual(buildSpawn(js, ["a\nb"], {}, "win32").args, [path.join(dir, "cli.js"), "a\nb"]);
      assert.equal(buildSpawn(exe, ["a\nb"], {}, "win32").command, path.join(dir, "tool.exe"));
      const other = path.join(dir, "other.cmd");
      fs.writeFileSync(other, "@echo %*\r\n");
      assert.throws(() => buildSpawn(other, ["a\nb"], {}, "win32"), /newlines/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// net.Server has no closeAllConnections, and close() waits for every open socket.
async function listenTracked(server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return () => new Promise((resolve) => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  });
}

describe("health probe", () => {
  const probe = async (server, timeoutMs) => {
    const close = await listenTracked(server);
    try {
      return await probeHealth(server.address().port, "sr_test", timeoutMs);
    } finally {
      await close();
    }
  };
  const healthy = JSON.stringify({ ok: true, totals: {}, quotas: {} });

  it("settles for every way a port can answer", async () => {
    assert.equal(await probe(http.createServer((req, res) => res.end(healthy))), "up");
    assert.equal(await probe(http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer sr_test") res.writeHead(401);
      res.end(healthy);
    })), "up");
    assert.equal(await probe(http.createServer((req, res) => res.writeHead(302, { location: "/x" }).end())), "foreign");
    assert.equal(await probe(http.createServer((req, res) => res.write("{")), 200), "foreign");
    assert.equal(await probe(net.createServer((socket) => socket.on("error", () => {}).end("SSH-2.0-x\r\n"))), "foreign");
    assert.equal(await probe(net.createServer((socket) => socket.destroy())), "down");
    assert.equal(await probe(http.createServer(() => {}), 200), "down");
    assert.equal(await probeHealth(await freePort(), "sr_test"), "down");
  });

  it("keeps the process alive until a dropped connection is reported", async () => {
    const blocker = net.createServer((socket) => socket.destroy());
    const close = await listenTracked(blocker);
    const file = new URL("../src/wrapper.js", import.meta.url).href;
    const code = `const { probeHealth } = await import(${JSON.stringify(file)}); process.exit((await probeHealth(${blocker.address().port}, "")) === "down" ? 0 : 1);`;
    const run = () => new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", code]).on("exit", resolve));
    try {
      assert.deepEqual(await Promise.all([run(), run(), run(), run()]), [0, 0, 0, 0]);
    } finally {
      await close();
    }
  });
});

describe("wrapper commands", () => {
  let root;
  let home;
  let binDir;
  let out;
  let port;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "stingy wrap-"));
    home = path.join(root, "home");
    binDir = path.join(root, "bin dir");
    out = path.join(root, "out.json");
    fs.mkdirSync(home);
    fs.mkdirSync(binDir);
    installFake(binDir, "claude");
    installFake(binDir, "codex");
    fs.writeFileSync(path.join(home, ".env"), "PROXY_API_KEY=sr_test\nGROQ_API_KEY=provider-secret\n");
    port = await freePort();
  });

  after(async () => {
    const pidLine = fs.existsSync(path.join(root, "pid")) ? fs.readFileSync(path.join(root, "pid"), "utf8") : "";
    const pid = Number(pidLine);
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best-effort temp dir cleanup on slow OS shutdown.
    }
  });

  const env = (extra = {}) => cleanEnv({ PATH: binDir, STINGYROUTE_HOME: home, FAKE_OUT: out, ...extra });
  const received = () => JSON.parse(fs.readFileSync(out, "utf8"));

  it("auto-starts the proxy, scopes env to the child, and forwards the exit code", async () => {
    const args = ["-p", "hello world", 'say "hi" & echo %PATH% ^ | > <', "--port", "1", "trail\\"];
    const result = await runCli(["--port", String(port), "claude", ...args], env({ FAKE_EXIT: "7" }), root);
    const pid = result.stderr.match(/pid (\d+)/)?.[1];
    if (pid) fs.writeFileSync(path.join(root, "pid"), pid);
    assert.equal(result.code, 7, result.stderr);
    assert.ok(pid, result.stderr);
    const seen = received();
    assert.deepEqual(seen.args, args);
    assert.equal(seen.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${port}`);
    assert.equal(seen.env.ANTHROPIC_AUTH_TOKEN, "sr_test");
    assert.equal(seen.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS, "1");
    assert.equal(seen.env.GROQ_API_KEY, null, "provider keys from .env must not reach the child");
    assert.equal(await probeHealth(port, "sr_test"), "up", "proxy outlives the wrapper");
  });

  it("reuses a running proxy and points codex at it", async () => {
    const result = await runCli(["--port", String(port), "codex", "exec", "hi"], env(), root);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /started in the background/);
    assert.doesNotMatch(result.stderr, /v1\/responses/);
    const seen = received();
    assert.ok(seen.args.includes(`model_providers.stingyroute.base_url=http://127.0.0.1:${port}/v1`));
    assert.deepEqual(seen.args.slice(-2), ["exec", "hi"]);
    assert.equal(seen.env.OPENAI_BASE_URL, `http://127.0.0.1:${port}/v1`);
    assert.equal(seen.env.STINGYROUTE_API_KEY, "sr_test");
  });

  it("does not give Claude Code a token when the config enables subscription passthrough", async () => {
    const subHome = path.join(root, "sub");
    fs.mkdirSync(subHome);
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, "providers.json.example"), "utf8"));
    fs.writeFileSync(path.join(subHome, ".env"), "PROXY_API_KEY=sr_test\n");
    fs.writeFileSync(path.join(subHome, "providers.json"), JSON.stringify({ ...example, settings: { ...example.settings, subscriptionPassthrough: { claude: true } } }));
    // The proxy from the first test does not have this setting, so it would refuse the login.
    const stale = await runCli(["--port", String(port), "claude"], env({ STINGYROUTE_HOME: subHome }), root);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /older setting for your Claude subscription/);
    const subPort = await freePort();
    const result = await runCli(["--port", String(subPort), "claude"], env({ STINGYROUTE_HOME: subHome }), root);
    const pid = Number(result.stderr.match(/pid (\d+)/)?.[1]);
    if (pid) process.kill(pid);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(received().env.ANTHROPIC_AUTH_TOKEN, null);
    assert.equal(received().env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${subPort}`);
  });

  it("fails clearly when the CLI is missing", async () => {
    const result = await runCli(["claude"], env({ PATH: home }), root);
    assert.equal(result.code, 127);
    assert.match(result.stderr, /"claude" was not found on PATH/);
  });

  it("fails clearly when another service holds the port", async () => {
    const server = http.createServer((req, res) => res.end("nope"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    fs.rmSync(out, { force: true });
    try {
      const result = await runCli(["--port", String(server.address().port), "claude"], env(), root);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /not a usable StingyRoute proxy/);
      assert.equal(fs.existsSync(out), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("fails clearly when the proxy cannot start", async () => {
    const broken = path.join(root, "broken");
    fs.mkdirSync(broken);
    // The port answers no HTTP, so the wrapper tries to start and the bind fails.
    const blocker = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    fs.rmSync(out, { force: true });
    try {
      const result = await runCli(["--port", String(blocker.address().port), "claude"], env({ STINGYROUTE_HOME: broken, GROQ_API_KEY: "gsk_test" }), root);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Could not start StingyRoute/);
      assert.match(result.stderr, /Port already in use/);
      assert.equal(fs.existsSync(out), false);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
