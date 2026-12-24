import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startTunnel, stopTunnel, findCloudflared } from "../src/tunnel.js";
import { createProxyServer } from "../src/server.js";

const isWin = process.platform === "win32";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

describe("tunnel", () => {
  let root;
  let binDir;
  let workDir;
  let savedCwd;
  let savedPath;
  let savedNodeOptions;
  let savedMode;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-tunnel-"));
    binDir = path.join(root, "bin");
    workDir = path.join(root, "cwd");
    fs.mkdirSync(binDir);
    fs.mkdirSync(workDir);
    // startTunnel runs "cloudflared tunnel --url ...". A copy of the node binary stands in for
    // cloudflared on every OS, and the preload below decides how the fake behaves. Node treats
    // the "tunnel" argument as a script, so cwd holds a harmless long-running "tunnel" file.
    const fake = path.join(binDir, isWin ? "cloudflared.exe" : "cloudflared");
    fs.copyFileSync(process.execPath, fake);
    if (!isWin) fs.chmodSync(fake, 0o755);
    fs.writeFileSync(path.join(workDir, "tunnel"), "setInterval(() => {}, 1000);\n");
    fs.writeFileSync(path.join(binDir, "preload.cjs"), [
      "const mode = process.env.FAKE_CF_MODE || 'url';",
      "if (mode === 'ignore-term') process.on('SIGTERM', () => {});",
      "if (mode === 'url' || mode === 'ignore-term') {",
      "  process.stderr.write('INF Requesting new quick Tunnel on trycloudflare.com...\\n');",
      "  process.stderr.write('INF |  https://api.trycloudflare.com  |\\n');",
      "  process.stderr.write('INF |  https://brave-fake-tunnel-42.trycloudflare.com  |\\n');",
      "} else if (mode === 'exit') {",
      "  process.stderr.write('ERR failed to request quick Tunnel\\n');",
      "  process.exit(3);",
      "}",
      "",
    ].join("\n"));
    savedCwd = process.cwd();
    savedPath = process.env.PATH;
    savedNodeOptions = process.env.NODE_OPTIONS;
    savedMode = process.env.FAKE_CF_MODE;
    process.chdir(workDir);
    process.env.PATH = binDir + path.delimiter + (savedPath || "");
    const preload = path.join(binDir, "preload.cjs").replace(/\\/g, "/");
    process.env.NODE_OPTIONS = (savedNodeOptions ? savedNodeOptions + " " : "") + "--require \"" + preload + "\"";
  });

  after(() => {
    process.chdir(savedCwd);
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions;
    if (savedMode === undefined) delete process.env.FAKE_CF_MODE; else process.env.FAKE_CF_MODE = savedMode;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("finds cloudflared on PATH and parses the trycloudflare URL, skipping api.trycloudflare.com", async () => {
    process.env.FAKE_CF_MODE = "url";
    assert.equal(findCloudflared(), true);
    const { child, url } = await startTunnel(8787);
    try {
      assert.equal(url, "https://brave-fake-tunnel-42.trycloudflare.com");
    } finally {
      child.kill("SIGKILL");
      await waitFor(() => exited(child));
    }
  });

  it("rejects when cloudflared exits before printing a URL", async () => {
    process.env.FAKE_CF_MODE = "exit";
    await assert.rejects(() => startTunnel(8787), /cloudflared exited with code/);
  });

  it("rejects with an error when cloudflared is missing", async () => {
    const emptyDir = path.join(root, "empty");
    fs.mkdirSync(emptyDir);
    const current = process.env.PATH;
    process.env.PATH = emptyDir;
    try {
      assert.equal(findCloudflared(), false);
      await assert.rejects(() => startTunnel(8787), /ENOENT|not found/i);
    } finally {
      process.env.PATH = current;
    }
  });

  it("times out and stops cloudflared when no URL appears", async () => {
    process.env.FAKE_CF_MODE = "hang";
    const started = Date.now();
    await assert.rejects(() => startTunnel(8787), /Timed out waiting for cloudflared URL/);
    assert.ok(Date.now() - started >= 29000, "should wait for the 30 second timeout");
  });

  it("stopTunnel sends SIGTERM and cleans up the child", async () => {
    process.env.FAKE_CF_MODE = "url";
    const { child } = await startTunnel(8787);
    stopTunnel(child);
    assert.equal(await waitFor(() => exited(child)), true, "child should exit after stopTunnel");
    stopTunnel(child);
    stopTunnel(null);
  });

  it("stopTunnel falls back to SIGKILL when the child ignores SIGTERM", { skip: isWin ? "Windows terminates the process on kill" : false }, async () => {
    process.env.FAKE_CF_MODE = "ignore-term";
    const { child } = await startTunnel(8787);
    await sleep(300);
    stopTunnel(child);
    await sleep(500);
    assert.equal(exited(child), false, "fake cloudflared should ignore SIGTERM");
    assert.equal(child.killed, true);
    assert.equal(await waitFor(() => exited(child), 5000), true, "SIGKILL fallback should stop the child");
    assert.equal(child.signalCode, "SIGKILL");
  });
});

describe("tunnel dashboard auth", () => {
  it("requires PROXY_API_KEY for /dashboard.html in tunnel mode, like / and /health", async () => {
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-tunnel-dash-"));
    const config = {
      settings: {},
      profiles: { auto: { waterfall: [] } },
      providers: [],
      runtime: {
        host: "127.0.0.1",
        port: 0,
        proxyApiKey: "sr_tunnel_key",
        tunnel: true,
        maxBodyBytes: 1024 * 1024,
        blobSpilloverDir: blobDir,
        dailyBudgetDefault: 1,
      },
    };
    const server = createProxyServer(config);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      for (const route of ["/", "/dashboard.html", "/health"]) {
        const anon = await fetch("http://127.0.0.1:" + port + route);
        assert.equal(anon.status, 401, route + " without auth");
        const wrong = await fetch("http://127.0.0.1:" + port + route, { headers: { authorization: "Bearer nope" } });
        assert.equal(wrong.status, 401, route + " with wrong key");
        const ok = await fetch("http://127.0.0.1:" + port + route, { headers: { authorization: "Bearer sr_tunnel_key" } });
        assert.equal(ok.status, 200, route + " with auth");
      }
      const header = await fetch("http://127.0.0.1:" + port + "/dashboard.html", { headers: { "x-api-key": "sr_tunnel_key" } });
      assert.equal(header.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(blobDir, { recursive: true, force: true });
    }
  });

  it("still serves /dashboard.html without auth when tunnel mode is off", async () => {
    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-local-dash-"));
    const config = {
      settings: {},
      profiles: { auto: { waterfall: [] } },
      providers: [],
      runtime: {
        host: "127.0.0.1",
        port: 0,
        proxyApiKey: "sr_tunnel_key",
        tunnel: false,
        maxBodyBytes: 1024 * 1024,
        blobSpilloverDir: blobDir,
        dailyBudgetDefault: 1,
      },
    };
    const server = createProxyServer(config);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch("http://127.0.0.1:" + server.address().port + "/dashboard.html");
      assert.equal(res.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(blobDir, { recursive: true, force: true });
    }
  });
});
