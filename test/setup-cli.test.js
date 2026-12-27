import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROVIDER_KEY_NAMES, loadConfig } from "../src/config.js";
import { codexUsesChatgpt, hasManualHooks } from "../src/setup-cli.js";
import { handleHookEvent } from "../src/hook.js";
import { optimizeNativeAnthropicTrailing } from "../src/optimizer.js";
import { offerSubscription } from "../src/wrapper.js";
import { findBinary } from "../src/find-binary.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const FAKE = `const fs = require("fs");
fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.FAKE_SAY) console.error(process.env.FAKE_SAY);
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

let dir;
let env;
let saved;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy setup-"));
  for (const name of ["bin", "home", "claude"]) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, "bin", "fake.cjs"), FAKE);
  for (const name of ["claude", "codex"]) {
    const file = path.join(dir, "bin", name);
    if (process.platform === "win32") fs.writeFileSync(`${file}.cmd`, `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
    else fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "bin", "fake.cjs")}" "$@"\n`, { mode: 0o755 });
  }
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|port|host|proxy_api_key|fake_.*|.*_api_key)$/i.test(key)));
  Object.assign(env, { PATH: path.join(dir, "bin"), STINGYROUTE_HOME: path.join(dir, "home"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"), FAKE_OUT: path.join(dir, "out") });
  saved = Object.fromEntries([...PROVIDER_KEY_NAMES, "STINGYROUTE_HOME"].map((name) => [name, process.env[name]]));
  for (const name of PROVIDER_KEY_NAMES) delete process.env[name];
  process.env.STINGYROUTE_HOME = env.STINGYROUTE_HOME;
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, cwd: dir, encoding: "utf8", input: "" });
const calls = () => (fs.existsSync(env.FAKE_OUT) ? fs.readFileSync(env.FAKE_OUT, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const offer = (tool, extra = {}, ask = null) => offerSubscription({ tool, binary: findBinary(tool, env), env: { ...env, ...extra }, local: false, config: loadConfig(), ask });

describe("setup claude", () => {
  it("installs the plugin through Claude Code and writes no StingyRoute config", () => {
    const result = run(["setup", "claude"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls(), [["plugin", "marketplace", "add", "OrhoDev/stingyroute"], ["plugin", "install", "stingyroute@stingyroute"]]);
    assert.match(result.stdout, /Restart Claude Code/);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME), []);
  });

  it("does not add a second copy of hooks that are already in settings.json", () => {
    const file = path.join(env.CLAUDE_CONFIG_DIR, "settings.json");
    const hook = (command) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }] } });
    fs.writeFileSync(file, hook("other-tool hook --target claude"));
    assert.equal(hasManualHooks(env), false);
    fs.writeFileSync(file, hook('& "C:\\node.exe" "D:\\stingyroute\\bin\\stingyroute.js" hook --target claude pre-tool'));
    const result = run(["setup", "claude"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /already in your Claude Code settings/);
    assert.deepEqual(calls(), []);
  });

  it("stops with an error when Claude Code is missing or refuses", () => {
    const refused = run(["setup", "claude"], { FAKE_EXIT: "1" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /plugin marketplace add .*failed/);
    assert.equal(calls().length, 1);
    const missing = run(["setup", "claude"], { PATH: path.join(dir, "home") });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /not found on PATH/);
  });
});

describe("first run with no keys", () => {
  it("points Claude Code users at the plugin", async () => {
    await assert.rejects(offer("claude"), /stingyroute setup claude[\s\S]*No providers\.json and no provider API key/);
  });

  it("recognises only a ChatGPT login", () => {
    const binary = findBinary("codex", env);
    const says = (text) => codexUsesChatgpt(binary, { ...env, FAKE_SAY: text });
    assert.equal(says("Logged in using ChatGPT"), true);
    for (const text of ["Not logged in", "API key configured - sk-***", "Logged in using access token", ""]) assert.equal(says(text), false, text);
    assert.deepEqual(calls()[0], ["login", "status"]);
  });

  it("turns Codex passthrough on only after a yes", async () => {
    const chatgpt = { FAKE_SAY: "Logged in using ChatGPT" };
    const file = path.join(env.STINGYROUTE_HOME, "providers.json");
    await assert.rejects(offer("codex", { FAKE_SAY: "Not logged in" }, async () => true), /codex login/);
    await assert.rejects(offer("codex", chatgpt), /setup codex/);
    await assert.rejects(offer("codex", chatgpt, async () => false), /Nothing was changed/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(await offer("codex", chatgpt, async () => true), true);
    const passthrough = loadConfig().settings.subscriptionPassthrough;
    assert.equal(passthrough.codex, true);
    assert.equal(passthrough.claude, false);
  });
});

describe("Claude Code plugin files", () => {
  const plugin = JSON.parse(read(".claude-plugin", "plugin.json"));

  it("matches the names and version that setup and npm use", () => {
    const market = JSON.parse(read(".claude-plugin", "marketplace.json"));
    assert.equal(`${market.plugins[0].name}@${market.name}`, "stingyroute@stingyroute");
    assert.equal(market.plugins[0].name, plugin.name);
    assert.equal(plugin.version, JSON.parse(read("package.json")).version);
  });

  it("runs hooks that trim real output", () => {
    const { hooks } = JSON.parse(read("hooks", "hooks.json"));
    assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "PreCompact", "PreToolUse"]);
    const { command, args } = hooks.PostToolUse[0].hooks[0];
    assert.equal(command, "node");
    const input = JSON.stringify({
      session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "make" },
      tool_response: { stdout: Array.from({ length: 4000 }, (_, i) => `building part ${i} of the project`).join("\n"), stderr: "", interrupted: false, isImage: false },
    });
    const result = spawnSync(process.execPath, args.map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", ROOT)), { env, input, encoding: "utf8" });
    const output = JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput;
    assert.ok(output.stdout.length < input.length / 2);
    // The marker points at read_blob, so the plugin has to bring the MCP server that provides it.
    assert.match(output.stdout, /read_blob/);
    assert.ok(plugin.mcpServers.stingyroute.args.includes("mcp"));
  });
});

describe("long command output", () => {
  const stdout = [...Array.from({ length: 900 }, (_, i) => `building part ${i} of the project`), "AssertionError: expected 1 to equal 2"].join("\n");
  const post = (extra) => handleHookEvent({
    target: "claude", event: "post-tool", persistMetrics: false,
    payload: { session_id: "s", tool_name: "Bash", tool_input: { command: "make" }, tool_response: { stdout, stderr: "", ...extra } },
  });

  it("keeps the start and the end, where failures are printed", () => {
    const { stdout: result, stats } = post({});
    const text = result.hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(stats.savedChars > 5000);
    assert.match(text, /^building part 0 [\s\S]*\[truncated; blob:[0-9a-f]{16};[\s\S]*expected 1 to equal 2$/);
  });

  it("claims nothing for output that Claude Code has already moved to a file", () => {
    assert.deepEqual(post({ persistedOutputPath: "/tmp/full.txt", persistedOutputSize: 150000 }).stdout, {});
  });

  it("does the same in the proxy, without splitting an emoji", () => {
    const messages = (content) => [
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "make" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] },
    ];
    for (const pad of ["", "x"]) {
      const body = { messages: messages(`${"\u{1F600}".repeat(9000)}${pad}\nfinal error`) };
      const result = JSON.stringify(optimizeNativeAnthropicTrailing(body, { singleToolMaxChars: 12000 }, { compression: "light", writeBlobs: false }));
      assert.match(result, /final error/);
      assert.match(result, /truncated; full raw output saved/);
      assert.doesNotMatch(result, /\\ud[89a-f]/i);
    }
  });
});

describe("agent setup prompt", () => {
  it("is the same on the site and in the README, and leads to the subscription steps", () => {
    const prompt = /<div class="cmd prompt">\s*<pre>([^<]+)<\/pre>/.exec(read("docs", "index.html"))[1];
    assert.ok(read("README.md").includes(prompt));
    assert.match(prompt, /install\.txt/);
    const guide = read("docs", "install.txt");
    for (const text of ["node --version", "setup claude", "setup codex", "stingyroute connect"]) assert.ok(guide.includes(text), text);
    assert.ok(guide.indexOf("setup claude") < guide.indexOf("claude-sub"));
  });
});
