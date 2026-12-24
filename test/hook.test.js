import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/server.js";
import { handleHookEvent, printHookConfig } from "../src/hook.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("hooks", () => {
  let home;
  let config;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-hook-"));
    process.env.STINGYROUTE_HOME = home;
    fs.writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        settings: { singleToolMaxChars: 12000, loopThreshold: 3, loopAllowlist: ["wait"] },
        profiles: { auto: { waterfall: ["mock"] } },
        providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "mock" }],
      }),
    );
    config = {
      settings: { singleToolMaxChars: 12000, loopThreshold: 3, loopAllowlist: ["wait"] },
      runtime: { blobSpilloverDir: path.join(home, "blobs"), port: 8787 },
    };
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("leaves Claude Read HTML, JSX, and braces untouched", () => {
    const source = "<div className=\"x\">{ok}</div>\nfunction a() {\n  if (x) {\n    return 1;\n  }\n}\n";
    const result = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: { tool_name: "Read", tool_input: { path: "a.jsx" }, tool_response: source },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(result.stdout, {});
  });

  it("folds Claude Bash timestamped logs without destroying nearby code", () => {
    const logs = "2026-01-01T12:00:00Z tick\n2026-01-01T12:00:01Z tick\n2026-01-01T12:00:02Z tick\nfunction keep() {\n  return 1;\n}\n";
    const result = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: { tool_name: "Bash", tool_response: { stdout: logs, stderr: "", exitCode: 0 } },
      config,
      persistMetrics: false,
    });
    assert.match(result.stdout.hookSpecificOutput.updatedToolOutput.stdout, /\(\.\.\.repeated 3 times\)/);
    assert.match(result.stdout.hookSpecificOutput.updatedToolOutput.stdout, /function keep/);
    assert.equal(result.stdout.hookSpecificOutput.updatedToolOutput.exitCode, 0);
  });

  it("strips Claude WebFetch script, style, svg, and base64", () => {
    const html = `<html><style>x{}</style><script>alert(1)</script><svg><rect /></svg><p>Hi</p>data:image/png;base64,abcd1234==</html>`;
    const result = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: { tool_name: "WebFetch", tool_response: html },
      config,
      persistMetrics: false,
    });
    const cleaned = result.stdout.hookSpecificOutput.updatedToolOutput;
    assert.doesNotMatch(cleaned, /<script/);
    assert.doesNotMatch(cleaned, /<style/);
    assert.doesNotMatch(cleaned, /<svg/);
    assert.match(cleaned, /\[image-data-removed\]/);
  });

  it("preserves object shape and omits uncutOutputNote when secrets are redacted", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    const result = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: {
        tool_name: "Bash",
        tool_response: { stdout: `token ${secret} ${"ok ".repeat(80)}`, stderr: "", exitCode: 0, uncutOutputNote: "/tmp/raw-secret" },
      },
      config,
      persistMetrics: false,
    });
    const cleaned = result.stdout.hookSpecificOutput.updatedToolOutput;
    assert.equal(typeof cleaned.stdout, "string");
    assert.equal(cleaned.exitCode, 0);
    assert.equal(cleaned.uncutOutputNote, undefined);
    assert.doesNotMatch(cleaned.stdout, /sk-abcdefghijklmnop/);
  });

  it("redacts nested hook secrets outside the known text fields", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    const claude = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: {
        tool_name: "Bash",
        tool_response: {
          stdout: `token ${secret} ${"ok ".repeat(80)}`,
          nested: { token: secret },
          extra: [{ secret }],
          empty: null,
        },
      },
      config,
      persistMetrics: false,
    });
    const cleaned = claude.stdout.hookSpecificOutput.updatedToolOutput;
    assert.equal(JSON.stringify(cleaned).includes(secret), false);
    assert.equal(cleaned.nested.token, "[REDACTED_SECRET]");
    assert.equal(cleaned.extra[0].secret, "[REDACTED_SECRET]");
    assert.equal(cleaned.empty, null);

    const cursor = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: {
        tool_name: "mcp_lookup",
        tool_output: {
          content: [
            { type: "text", text: `token ${secret} ${"ok ".repeat(80)}` },
            { type: "json", data: { token: secret } },
          ],
        },
      },
      config,
      persistMetrics: false,
    });
    assert.equal(JSON.stringify(cursor.stdout).includes(secret), false);
    assert.equal(cursor.stdout.updated_mcp_tool_output.content[1].data.token, "[REDACTED_SECRET]");
  });

  it("emits Copilot modifiedResult camelCase output", () => {
    const html = `<html><script>${"x".repeat(300)}</script><p>Hi</p></html>`;
    const result = handleHookEvent({
      target: "copilot",
      event: "post-tool",
      payload: { toolName: "WebFetch", toolResult: { textResultForLlm: html } },
      config,
      persistMetrics: false,
    });
    assert.equal(result.stdout.modifiedResult.resultType, "success");
    assert.doesNotMatch(result.stdout.modifiedResult.textResultForLlm, /<script/);
    const failed = handleHookEvent({
      target: "copilot",
      event: "post-tool",
      payload: { toolName: "WebFetch", toolResult: { resultType: "failure", textResultForLlm: html } },
      config,
      persistMetrics: false,
    });
    assert.equal(failed.stdout.modifiedResult.resultType, "failure");
  });

  it("rewrites Cursor MCP text parts independently and ignores built-in Read", () => {
    const html = `<html><script>${"x".repeat(300)}</script><p>Hi</p></html>`;
    const mcp = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: {
        tool_name: "mcp_fetch",
        tool_output: { content: [{ type: "text", text: html }, { type: "text", text: "keep" }], isError: false },
      },
      config,
      persistMetrics: false,
    });
    assert.equal(mcp.stdout.updated_mcp_tool_output.content[1].text, "keep");
    assert.doesNotMatch(mcp.stdout.updated_mcp_tool_output.content[0].text, /<script/);
    const builtin = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: { tool_name: "Read", tool_output: html },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(builtin.stdout, {});
  });

  it("returns empty post-tool output for Codex, Antigravity, and Gemini CLI", () => {
    for (const target of ["codex", "antigravity", "gemini-cli"]) {
      const result = handleHookEvent({
        target,
        event: "post-tool",
        payload: { tool_name: "WebFetch", tool_response: `<script>${"x".repeat(300)}</script>` },
        config,
        persistMetrics: false,
      });
      assert.deepEqual(result.stdout, {});
      assert.equal(JSON.stringify(result.stdout).includes("updatedToolOutput"), false);
      assert.equal(JSON.stringify(result.stdout).includes("updated_mcp_tool_output"), false);
    }
  });

  it("emits the target deny format for all six pre-tool loop breakers", () => {
    const payload = { tool_name: "read_file", tool_input: { path: "a.js" } };
    const expected = {
      claude: (out) => out.hookSpecificOutput.permissionDecision === "deny",
      copilot: (out) => out.permissionDecision === "deny",
      cursor: (out) => out.permission === "deny",
      codex: (out) => out.decision === "block",
      antigravity: (out) => out.decision === "deny",
    };
    for (const target of Object.keys(expected)) {
      fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
      handleHookEvent({ target, event: "pre-tool", payload, config, persistMetrics: false });
      handleHookEvent({ target, event: "pre-tool", payload, config, persistMetrics: false });
      const third = handleHookEvent({ target, event: "pre-tool", payload, config, persistMetrics: false });
      assert.equal(expected[target](third.stdout), true);
    }
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    handleHookEvent({ target: "gemini-cli", event: "pre-tool", payload, config, persistMetrics: false });
    handleHookEvent({ target: "gemini-cli", event: "pre-tool", payload, config, persistMetrics: false });
    const gemini = handleHookEvent({ target: "gemini-cli", event: "pre-tool", payload, config, persistMetrics: false });
    assert.equal(gemini.exitCode, 2);
    assert.match(gemini.stderr, /BLOCKED by StingyRoute/);
  });

  it("counts loop streaks per session and resets them on a different call", () => {
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    const call = (session, command) => handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { session_id: session, tool_name: "Bash", tool_input: { command } },
      config,
      persistMetrics: false,
    }).stdout;
    call("A", "npm test");
    call("A", "npm test");
    assert.deepEqual(call("B", "npm test"), {});
    call("A", "npm test");
    call("A", "npm test");
    assert.equal(call("A", "npm test").hookSpecificOutput.permissionDecision, "deny");
    call("C", "npm test");
    call("C", "npm test");
    call("C", "echo edit");
    assert.deepEqual(call("C", "npm test"), {});
    const claude = JSON.parse(printHookConfig("claude").split("\n").slice(2).join("\n"));
    assert.equal(claude.hooks.PreToolUse[0].matcher, "*");
  });

  it("fails open on malformed JSON and does not clobber state.json", () => {
    const stateFile = path.join(home, "state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ totals: { requests: 7 } }));
    const before = fs.readFileSync(stateFile, "utf8");
    const ran = spawnSync(process.execPath, [BIN, "hook", "--target", "claude", "post-tool"], {
      input: "{not json",
      encoding: "utf8",
      shell: false,
      env: { ...process.env, STINGYROUTE_HOME: home },
    });
    assert.equal(ran.status, 0);
    assert.equal(ran.stdout.trim(), "{}");
    assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  });

  it("rejects POST /hook/post-tool on tunnel, bad Origin, and bad Host", async () => {
    const proxy = createProxyServer({
      settings: config.settings,
      profiles: { auto: { waterfall: ["mock"], compression: "off" } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "mock", enabled: true, apiKeyEnv: "K" }],
      runtime: { host: "127.0.0.1", port: 0, tunnel: true, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1024 * 1024 },
    });
    const port = await listen(proxy);
    const tunnel = await fetch(`http://127.0.0.1:${port}/hook/post-tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool_name: "Bash", tool_response: "ok" }),
    });
    assert.equal(tunnel.status, 403);
    await close(proxy);

    const local = createProxyServer({
      settings: config.settings,
      profiles: { auto: { waterfall: ["mock"], compression: "off" } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "mock", enabled: true }],
      runtime: { host: "127.0.0.1", port: 0, tunnel: false, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1024 * 1024 },
    });
    const localPort = await listen(local);
    const badOrigin = await fetch(`http://127.0.0.1:${localPort}/hook/post-tool`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ tool_name: "Bash", tool_response: "ok" }),
    });
    assert.equal(badOrigin.status, 403);
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: localPort,
          path: "/hook/post-tool",
          method: "POST",
          headers: { "content-type": "application/json", host: "evil.example" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ tool_name: "Bash", tool_response: "ok" }));
    });
    assert.equal(badHost, 403);
    await close(local);
  });
});
