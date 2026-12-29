import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { PROVIDER_KEY_NAMES, loadConfig } from "../src/config.js";
import { codexNode, codexUsesChatgpt, hasManualHooks, nodeCommand, setupClaude } from "../src/setup-cli.js";
import { handleHookEvent } from "../src/hook.js";
import { optimizeNativeAnthropicTrailing } from "../src/optimizer.js";
import { offerSubscription } from "../src/wrapper.js";
import { findBinary, missingInWsl } from "../src/find-binary.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const FAKE = `const fs = require("fs");
fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.FAKE_SAY) console.error(process.env.FAKE_SAY);
if (process.env.npm_config_package) console.error("leaked");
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
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|port|host|proxy_api_key|wsl_distro_name|fake_.*|.*_api_key)$/i.test(key)));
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

const pluginDir = () => path.join(env.STINGYROUTE_HOME, "claude-plugin");
const steps = () => [["plugin", "marketplace", "add", pluginDir()], ["plugin", "install", "stingyroute@stingyroute"]];

describe("setup claude", () => {
  it("uses Anthropic's npm package when only the desktop app is installed", () => {
    const ext = process.platform === "win32" ? ".cmd" : "";
    fs.renameSync(path.join(dir, "bin", `claude${ext}`), path.join(dir, "bin", `npx${ext}`));
    const result = run(["setup", "claude"], { npm_config_package: "stingyroute" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls(), steps().map((step) => ["-y", "@anthropic-ai/claude-code", ...step]));
    assert.match(result.stdout, /reopen the Claude desktop app/);
    assert.doesNotMatch(result.stderr, /leaked/, "npx must not inherit --package from the npx that started this");
  });

  it("installs a local copy through Claude Code, so no Git is needed, and writes no StingyRoute config", () => {
    const result = run(["setup", "claude"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls(), steps());
    assert.match(result.stdout, /Restart Claude Code/);
    assert.doesNotMatch(result.stdout, /npm package/);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME), ["claude-plugin"]);
    // The copy has to work on its own: every file it names is there, and its hook runs.
    const { hooks } = JSON.parse(fs.readFileSync(path.join(pluginDir(), "hooks", "hooks.json"), "utf8"));
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir(), ".claude-plugin", "plugin.json"), "utf8"));
    const inCopy = (arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", pluginDir());
    assert.ok(fs.existsSync(inCopy(manifest.mcpServers.stingyroute.args[0])));
    const hook = spawnSync(process.execPath, hooks.PreToolUse[0].hooks[0].args.map(inCopy), { env, input: "{}", encoding: "utf8" });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout.trim(), "{}");
    const pkg = JSON.parse(read("package.json"));
    for (const name of [".claude-plugin", "hooks", "skills", "src", "providers.json.example", "LICENSE"]) assert.ok(pkg.files.includes(name), `${name} is in the npm package`);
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
    assert.match(missing.stderr, /Neither "claude" nor "npx" was found/);
  });
});

describe("which Node.js the plugin starts", () => {
  const link = (...parts) => {
    const file = path.join(dir, ...parts, process.platform === "win32" ? "node.exe" : "node");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(process.execPath, file);
    if (process.platform !== "win32") fs.chmodSync(file, 0o755);
    return file;
  };
  const chosen = (file) => nodeCommand({ ...env, PATH: path.dirname(file) }, file);

  it("keeps a full path that will last, and plain node for one a version manager may remove", () => {
    const lasting = link("nodejs");
    assert.equal(chosen(lasting), lasting);
    for (const parts of [["nvm", "v24.1.0", "bin"], ["fnm_multishells", "12_34"], ["opt", "node@22", "bin"]]) assert.equal(chosen(link(...parts)), "node", parts.join("/"));
    assert.equal(nodeCommand({ ...env, PATH: path.join(dir, "bin") }, lasting), "node", "not the one on PATH");
  });

  it("always uses the copy the installer put in StingyRoute's folder", () => {
    const own = link("home", "node-v24.24.0");
    assert.equal(nodeCommand({ ...env, PATH: "" }, own), own);
  });
});

describe("inside WSL, where Windows programs are on PATH too", () => {
  const only = (t, ...files) => {
    const real = fs.statSync;
    const has = (file) => files.some((name) => path.resolve(name) === path.resolve(String(file)));
    t.mock.method(fs, "statSync", (file, ...rest) => (has(file) ? { isFile: () => true } : real(file, ...rest)));
    const access = fs.accessSync;
    t.mock.method(fs, "accessSync", (file, ...rest) => (has(file) ? undefined : access(file, ...rest)));
  };
  const wsl = (PATH) => ({ ...env, PATH, WSL_DISTRO_NAME: "Ubuntu" });

  it("skips a Windows program and takes the Linux one, wherever it is on PATH", (t) => {
    only(t, "/mnt/c/nodejs/claude", "/opt/linux/claude");
    assert.equal(findBinary("claude", wsl("/mnt/c/nodejs:/opt/linux"), "linux"), path.resolve("/opt/linux/claude"));
    assert.equal(findBinary("claude", wsl("/mnt/c/nodejs"), "linux"), null);
    const plainLinux = { PATH: "/mnt/c/nodejs" };
    assert.equal(findBinary("claude", plainLinux, "linux"), path.resolve("/mnt/c/nodejs/claude"), "only WSL is special");
  });

  it("asks for Claude Code inside WSL instead of running the Windows one or npx", (t) => {
    only(t, "/mnt/c/nodejs/claude", "/opt/linux/npx");
    assert.throws(() => setupClaude({ env: wsl("/mnt/c/nodejs:/opt/linux"), platform: "linux", log() {} }), /not installed inside WSL[\s\S]*claude\.ai\/install\.sh/);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME), [], "nothing is written");
    assert.match(missingInWsl("codex", wsl(""), "linux"), /not installed inside WSL[\s\S]*@openai\/codex/);
    assert.equal(missingInWsl("claude", { PATH: "" }, "linux"), null);
    assert.equal(missingInWsl("claude", wsl(""), "win32"), null);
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

describe("Codex with a proxy that is already running", () => {
  it("never falls back to a proxy token without saying so", async () => {
    const port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    const proxy = spawn(process.execPath, [BIN, "start", "--port", String(port)], { env, cwd: dir, stdio: "ignore" });
    const closed = new Promise((resolve) => proxy.on("close", resolve));
    try {
      for (let i = 0; i < 100 && (await fetch(`http://127.0.0.1:${port}/health`).then((res) => res.ok, () => false)) === false; i += 1) await new Promise((r) => setTimeout(r, 100));
      const codex = () => run(["--port", String(port), "codex"], { FAKE_SAY: "Logged in using ChatGPT" });
      assert.match(codex().stderr, /setup codex/);
      assert.equal(run(["setup", "codex"]).status, 0);
      const stale = codex();
      assert.equal(stale.status, 1);
      assert.match(stale.stderr, /older setting for your ChatGPT subscription/);
      assert.ok(calls().every((args) => args[0] === "login"), "Codex itself was not started");
    } finally {
      proxy.kill();
      await closed;
    }
  });

  it("does not start Claude Code when Codex passthrough is the only thing set up", () => {
    run(["setup", "codex"]);
    const port = "1";
    assert.match(run(["--port", port, "claude"]).stderr, /setup claude[\s\S]*No provider in providers\.json/);
    assert.match(run(["--port", port, "claude"], { ANTHROPIC_API_KEY: "sk-ant-test" }).stderr, /ANTHROPIC_API_KEY is set, but/);
    assert.deepEqual(calls(), []);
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
    assert.deepEqual(Object.keys(hooks).sort(), ["Notification", "PostToolUse", "PostToolUseFailure", "PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStop", "UserPromptSubmit"]);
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
    assert.match(plugin.mcpServers.stingyroute.args[0], /mcp-entry\.js$/);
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

  it("leaves file contents and subagent reports whole", () => {
    const tool = (tool_name, tool_response) => handleHookEvent({ target: "claude", event: "post-tool", persistMetrics: false, payload: { session_id: "s", tool_name, tool_input: {}, tool_response } }).stdout;
    const file = { type: "text", file: { filePath: "/.env", content: `API_KEY=sk-${"x".repeat(40)}`, numLines: 1, startLine: 1, totalLines: 1 } };
    assert.deepEqual(tool("Read", file), {});
    assert.deepEqual(tool("Agent", { status: "completed", content: [{ type: "text", text: stdout }] }), {});
    assert.match(JSON.stringify(tool("WebFetch", { result: stdout })), /expected 1 to equal 2/);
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

describe("loop stopper", () => {
  it("counts each subagent on its own", () => {
    const open = (agent_id) => handleHookEvent({ target: "claude", event: "pre-tool", persistMetrics: false, payload: { session_id: "sub", agent_id, tool_name: "Read", tool_input: { file_path: "/a" } } }).stdout;
    for (const id of ["1", "2", "3", "4"]) assert.deepEqual(open(id), {});
    open("1");
    assert.equal(open("1").hookSpecificOutput.permissionDecision, "deny");
  });

  const call = (session_id, tool_name, tool_input, tool_response) => {
    const send = (event) => handleHookEvent({ target: "claude", event, persistMetrics: false, payload: { session_id, tool_name, tool_input, tool_response } }).stdout;
    const denied = send("pre-tool").hookSpecificOutput?.permissionDecision === "deny";
    if (!denied) send("post-tool");
    return denied;
  };
  const times = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

  it("stops the same call with the same result, but not waiting or progress", () => {
    assert.deepEqual(times(4, () => call("a", "Bash", { command: "make" }, { stdout: "error" })), [false, false, true, true]);
    assert.ok(!times(8, (i) => call("b", "Bash", { command: "npm test" }, { stdout: `${i} left` })).includes(true));
    assert.ok(!times(8, () => call("c", "TaskOutput", { task_id: "1" }, { status: "running" })).includes(true));
    assert.ok(!times(8, () => call("d", "Bash", { command: "gh run view 5" }, { stdout: "in progress" })).includes(true));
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

describe("the command for Codex hooks", () => {
  it("reads the same in PowerShell, cmd and sh, also with spaces", () => {
    assert.equal(codexNode("C:\\nodejs\\node.exe", "win32"), "C:\\nodejs\\node.exe");
    assert.equal(codexNode("C:\\Program Files\\node.exe", "win32"), 'cmd /d /c call "C:\\Program Files\\node.exe"');
    assert.equal(codexNode("/Users/a b/node", "darwin"), '"/Users/a b/node"');
    assert.equal(codexNode("C:\\a & b\\node.exe", "win32"), "node");
  });
});
