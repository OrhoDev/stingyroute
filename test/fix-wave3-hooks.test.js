import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleHookEvent,
  printHookConfig,
  loopScope,
  identifyHookCall,
  readHookState,
  recordHookMetrics,
  recordHookLoop,
} from "../src/hook.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");

function parsePrintedConfig(target) {
  return JSON.parse(printHookConfig(target).split("\n").slice(2).join("\n"));
}

function htmlPayload() {
  return `<html><script>${"x".repeat(300)}</script><p>Hi</p></html>`;
}

function runHookCli(home, target, event, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "hook", "--target", target, event], {
      env: { ...process.env, STINGYROUTE_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe("fix wave 3 hooks", () => {
  let home;
  let config;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave3-hooks-"));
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
  });

  beforeEach(() => {
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    fs.rmSync(path.join(home, "hook-loops.json.lock"), { force: true });
    fs.rmSync(path.join(home, "hook-state.json"), { force: true });
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("H16 Cursor --print-config includes required version 1", () => {
    const printed = printHookConfig("cursor");
    const parsed = parsePrintedConfig("cursor");
    assert.equal(parsed.version, 1);
    assert.equal(Array.isArray(parsed.hooks.postToolUse), true);
    assert.equal(Array.isArray(parsed.hooks.preToolUse), true);
    assert.match(printed, /"version": 1/);
  });

  it("H17 Gemini CLI --print-config uses matcher and nested command hooks", () => {
    const parsed = parsePrintedConfig("gemini-cli");
    const group = parsed.hooks.BeforeTool[0];
    assert.equal(group.matcher, "*");
    assert.equal(Array.isArray(group.hooks), true);
    assert.equal(group.hooks[0].type, "command");
    assert.equal(typeof group.hooks[0].command, "string");
    assert.match(group.hooks[0].command, /hook --target gemini-cli pre-tool/);
    assert.equal(group.command, undefined);
  });

  it("H18 Cursor post-tool parses JSON-string tool_output and returns an object", () => {
    const html = htmlPayload();
    const stringified = JSON.stringify({
      content: [{ type: "text", text: html }],
      isError: false,
    });
    const result = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: { tool_name: "MCP:fetch", tool_output: stringified },
      config,
      persistMetrics: false,
    });
    assert.equal(typeof result.stdout.updated_mcp_tool_output, "object");
    assert.equal(Array.isArray(result.stdout.updated_mcp_tool_output), false);
    assert.equal(result.stdout.updated_mcp_tool_output.isError, false);
    assert.equal(typeof result.stdout.updated_mcp_tool_output.content[0].text, "string");
    assert.doesNotMatch(result.stdout.updated_mcp_tool_output.content[0].text, /<script/);

    const failed = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: { tool_name: "MCP:fetch", tool_output: "{not-json" },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(failed.stdout, {});

    const objectForm = handleHookEvent({
      target: "cursor",
      event: "post-tool",
      payload: {
        tool_name: "mcp_fetch",
        tool_output: { content: [{ type: "text", text: html }], isError: false },
      },
      config,
      persistMetrics: false,
    });
    assert.equal(typeof objectForm.stdout.updated_mcp_tool_output, "object");
    assert.doesNotMatch(objectForm.stdout.updated_mcp_tool_output.content[0].text, /<script/);
  });

  it("H19 loopScope prefers Copilot sessionId and Antigravity conversation IDs over cwd", () => {
    assert.equal(loopScope({ sessionId: "abc", cwd: "/proj" }), "abc");
    assert.equal(loopScope({ conversationId: "conv-1", cwd: "/proj" }), "conv-1");
    assert.equal(loopScope({ rootConversationId: "root-1", cwd: "" }), "root-1");
    assert.equal(loopScope({ conversationId: "child", rootConversationId: "root-1", cwd: "/proj" }), "child");
    assert.equal(loopScope({ session_id: "snake", sessionId: "camel", cwd: "/proj" }), "snake");

    const copilotCall = (sessionId) => handleHookEvent({
      target: "copilot",
      event: "pre-tool",
      payload: {
        sessionId,
        cwd: "/repo",
        toolName: "bash",
        toolArgs: JSON.stringify({ command: "npm test" }),
      },
      config,
      persistMetrics: false,
    }).stdout;
    copilotCall("session-a");
    copilotCall("session-a");
    assert.deepEqual(copilotCall("session-b"), {});
    copilotCall("session-a");
    assert.equal(copilotCall("session-a").permissionDecision, "deny");

    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    const antigravityCall = (conversationId) => handleHookEvent({
      target: "antigravity",
      event: "pre-tool",
      payload: {
        conversationId,
        cwd: "",
        toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      },
      config,
      persistMetrics: false,
    }).stdout;
    antigravityCall("conv-a");
    antigravityCall("conv-a");
    assert.deepEqual(antigravityCall("conv-b"), {});
    antigravityCall("conv-a");
    assert.equal(antigravityCall("conv-a").decision, "deny");
  });

  it("M24 missing args with a known tool name still trip the loop breaker", () => {
    assert.deepEqual(identifyHookCall("claude", { tool_name: "Bash" }), { name: "Bash", input: {} });
    assert.equal(identifyHookCall("claude", { note: "no tool identity" }), null);
    assert.equal(identifyHookCall("copilot", { toolArgs: "{}" }), null);
    assert.deepEqual(identifyHookCall("antigravity", { toolCall: { name: "run_command" } }), {
      name: "run_command",
      input: {},
    });

    const payload = { tool_name: "Bash" };
    handleHookEvent({ target: "claude", event: "pre-tool", payload, config, persistMetrics: false });
    handleHookEvent({ target: "claude", event: "pre-tool", payload, config, persistMetrics: false });
    const third = handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload,
      config,
      persistMetrics: false,
    });
    assert.equal(third.stdout.hookSpecificOutput.permissionDecision, "deny");

    const open = handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { note: "no tool identity" },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(open.stdout, {});
  });

  it("M25 concurrent identical pre-tool calls cannot exceed loopThreshold", async () => {
    const payload = {
      session_id: "concurrent-session",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => runHookCli(home, "claude", "pre-tool", payload)));
    const allowed = results.filter((item) => item.stdout.trim() === "{}").length;
    const denied = results.filter((item) => item.stdout.includes("\"permissionDecision\":\"deny\"") || item.stdout.includes("\"permissionDecision\": \"deny\"")).length;
    assert.equal(results.every((item) => item.code === 0), true);
    assert.equal(allowed <= 3, true, `allowed ${allowed} calls with loopThreshold 3`);
    assert.equal(allowed <= 2, true, `lock failed: ${allowed} allows, ${denied} denies`);
    assert.equal(denied >= 4, true, `expected the breaker to deny extras, got ${denied}`);
    const stored = JSON.parse(fs.readFileSync(path.join(home, "hook-loops.json"), "utf8"));
    const counts = stored.entries.map((entry) => Number(entry.count || 0));
    assert.equal(Math.max(...counts) >= 3, true);
    assert.equal(stored.entries.length, 6);
  });

  it("L22 --print-config prints absolute node and bin/stingyroute.js", () => {
    for (const target of ["claude", "copilot", "cursor", "codex", "antigravity", "gemini-cli"]) {
      const printed = printHookConfig(target);
      assert.match(printed, /stingyroute\.js/);
      assert.equal(printed.includes(process.execPath) || /node(\.exe)?/i.test(printed), true);
      assert.equal(printed.includes(`"stingyroute hook --target ${target}`), false);
      assert.match(printed, /node/i);
    }
    const claude = parsePrintedConfig("claude");
    const command = claude.hooks.PreToolUse[0].hooks[0].command;
    assert.match(command, /stingyroute\.js/);
    assert.match(command, /hook --target claude pre-tool/);
    assert.equal(command.includes(BIN) || command.includes(BIN.replace(/\\/g, "/")), true);
    assert.equal(command.startsWith("stingyroute "), false);
  });

  it("L27 BOM does not reset hook counters and IO errors do not wipe state", () => {
    const stateFile = path.join(home, "hook-state.json");
    const loopsFile = path.join(home, "hook-loops.json");

    fs.writeFileSync(stateFile, `\uFEFF${JSON.stringify({ hookCallsCount: 5, hookTokensSaved: 9 })}`);
    assert.equal(readHookState().hookCallsCount, 5);
    assert.equal(readHookState().hookTokensSaved, 9);
    const next = recordHookMetrics({ calls: 1, tokensSaved: 2 });
    assert.equal(next.hookCallsCount, 6);
    assert.equal(next.hookTokensSaved, 11);

    handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { session_id: "bom", tool_name: "Bash", tool_input: { command: "npm test" } },
      config,
      persistMetrics: false,
    });
    handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { session_id: "bom", tool_name: "Bash", tool_input: { command: "npm test" } },
      config,
      persistMetrics: false,
    });
    const loopsRaw = fs.readFileSync(loopsFile, "utf8");
    fs.writeFileSync(loopsFile, `\uFEFF${loopsRaw}`);
    const third = handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { session_id: "bom", tool_name: "Bash", tool_input: { command: "npm test" } },
      config,
      persistMetrics: false,
    });
    assert.equal(third.stdout.hookSpecificOutput.permissionDecision, "deny");

    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile);
    assert.throws(() => readHookState(), /Cannot read|EISDIR|illegal operation/i);
    assert.throws(() => recordHookMetrics({ calls: 1, tokensSaved: 0 }), /Cannot read|EISDIR|illegal operation/i);
    assert.equal(fs.statSync(stateFile).isDirectory(), true);

    fs.rmSync(stateFile, { recursive: true, force: true });
    fs.writeFileSync(stateFile, "{broken");
    assert.throws(() => readHookState(), /damaged|JSON|parse/i);
    assert.throws(() => recordHookMetrics({ calls: 1, tokensSaved: 0 }), /damaged|JSON|parse/i);
    assert.equal(fs.readFileSync(stateFile, "utf8"), "{broken");

    fs.rmSync(loopsFile, { force: true });
    fs.writeFileSync(loopsFile, "{broken-loops");
    // A damaged file must not switch the loop stop off. It is kept aside, and counting goes on.
    const counts = [1, 2, 3].map(() => recordHookLoop("Bash", { command: "npm test" }, config.settings, Date.now(), "bom").blocked);
    assert.deepEqual(counts, [false, false, true]);
    assert.equal(fs.readFileSync(`${loopsFile}.damaged`, "utf8"), "{broken-loops");
  });
});
