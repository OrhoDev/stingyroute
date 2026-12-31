import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROVIDER_KEY_NAMES, loadConfig } from "../src/config.js";
import { easySetup } from "../src/easy-setup.js";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stingyroute.js");
// Stands in for claude, codex and npx, and records how it was called.
const FAKE = `const fs = require("fs");
const [name, ...args] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify([name, ...args]) + "\\n");
if (args.includes("list")) console.log(process.env.FAKE_PLUGINS || "[]");
if (args[0] === "login") console.error(process.env.FAKE_LOGIN || "Not logged in");
if (args.includes("install")) process.exit(Number(process.env.FAKE_EXIT || 0));
`;
const VERSION = JSON.parse(fs.readFileSync(path.resolve(path.dirname(BIN), "..", "package.json"), "utf8")).version;

let dir;
let env;
let saved;
let lines;
let asked;
let started;

const add = (...names) => {
  for (const name of names) {
    const file = path.join(dir, "bin", name);
    if (process.platform === "win32") fs.writeFileSync(`${file}.cmd`, `@"${process.execPath}" "%~dp0fake.cjs" ${name} %*\r\n`);
    else fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "bin", "fake.cjs")}" ${name} "$@"\n`, { mode: 0o755 });
  }
};
const calls = () => (fs.existsSync(env.FAKE_OUT) ? fs.readFileSync(env.FAKE_OUT, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const changes = () => calls().filter((call) => call.includes("install"));
const setup = (answer, extra = {}) => easySetup({
  env: { ...env, ...extra },
  log: (line = "") => lines.push(line),
  // Never the startup items of the computer that runs the tests.
  startup: { home: dir, tool: (...call) => started.push(call) },
  ask: answer == null ? null : async (question) => { asked.push(question); return typeof answer === "function" ? answer(question) : answer; },
});
const codexAdds = () => calls().filter((call) => call[0] === "codex" && call[2] === "add");
const said = () => lines.join("\n");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy easy-"));
  for (const name of ["bin", "home", "claude"]) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, "bin", "fake.cjs"), FAKE);
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|port|host|proxy_api_key|wsl_distro_name|fake_.*|.*_api_key)$/i.test(key)));
  // macOS keeps startup items in the home folder, where background-real.test.js may have a real one at the same time.
  Object.assign(env, { HOME: dir, USERPROFILE: dir, PATH: path.join(dir, "bin"), STINGYROUTE_HOME: path.join(dir, "home"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"), FAKE_OUT: path.join(dir, "out"), APPDATA: path.join(dir, "appdata"), XDG_CONFIG_HOME: path.join(dir, "config"), CODEX_HOME: path.join(dir, "codex") });
  saved = Object.fromEntries([...PROVIDER_KEY_NAMES, "STINGYROUTE_HOME"].map((name) => [name, process.env[name]]));
  for (const name of PROVIDER_KEY_NAMES) delete process.env[name];
  process.env.STINGYROUTE_HOME = env.STINGYROUTE_HOME;
  lines = [];
  asked = [];
  started = [];
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("easy setup", () => {
  it("finds Claude Code, asks before it changes anything and says what to do next", async () => {
    add("claude");
    assert.equal(await setup(true), true);
    assert.equal(asked.length, 2);
    assert.equal(changes().length, 1);
    assert.match(said(), /Restart Claude/);
    assert.match(said(), /echo same three times/);
  });

  it("changes nothing after a no, or when it cannot ask", async () => {
    add("claude", "codex");
    assert.equal(await setup(false), false);
    assert.equal(await setup(null), false);
    assert.match(said(), /setup --yes/);
    assert.deepEqual([...changes(), ...codexAdds()], []);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME), []);
  });

  it("sets up Claude Code and Codex together, with nothing to run every time", async () => {
    add("claude", "codex", "node");
    assert.equal(await setup(true), true);
    assert.equal(asked.length, 2);
    const market = path.join(env.STINGYROUTE_HOME, "codex-plugin");
    assert.deepEqual(codexAdds(), [["codex", "plugin", "add", "stingyroute@stingyroute"]]);
    assert.ok(calls().some((call) => call.slice(0, 4).join(" ") === "codex plugin marketplace add" && call[4] === market));
    const { hooks } = JSON.parse(fs.readFileSync(path.join(market, "plugin", "hooks", "hooks.json"), "utf8"));
    for (const [{ hooks: [hook] }] of Object.values(hooks)) assert.match(hook.command, /^[^\s"]+ "\$\{PLUGIN_ROOT\}\/src\/codex-entry\.js" [a-z-]+$/);
    assert.match(said(), /\/hooks[\s\S]*Claude and Codex ask you/);
    assert.doesNotMatch(said(), /stingyroute codex/);
    assert.deepEqual(started, [], "nobody without API keys gets a startup item");
  });

  it("asks in Codex's name when there is no Claude Code, and leaves hooks added by hand alone", async () => {
    add("codex", "node");
    const extra = { CLAUDE_CONFIG_DIR: path.join(dir, "none") };
    assert.equal(await setup((question) => !/desktop app/.test(question), extra), true);
    assert.ok(asked.some((question) => /Codex tells you in plain words/.test(question)));
    const before = codexAdds().length;
    fs.mkdirSync(env.CODEX_HOME);
    fs.writeFileSync(path.join(env.CODEX_HOME, "hooks.json"), '{"hooks":{"PreToolUse":[{"hooks":[{"command":"stingyroute hook --target codex pre-tool"}]}]}}');
    await setup((question) => !/desktop app/.test(question), extra);
    assert.equal(codexAdds().length, before);
    assert.match(said(), /already in its settings/);
  });

  it("does nothing twice", async () => {
    add("claude", "codex", "node");
    const plugins = (version) => ({ FAKE_PLUGINS: JSON.stringify([{ id: "stingyroute@stingyroute", version, enabled: true }]) });
    await setup(true);
    asked = [];
    assert.equal(await setup(true, plugins(VERSION)), true);
    assert.deepEqual([asked.length, changes().length, codexAdds().length], [0, 1, 1]);
    assert.match(said(), /already set up/);
    await setup(true, plugins("1.0.0"));
    assert.deepEqual([changes().length, codexAdds().length], [2, 2], "an older plugin is updated");
  });

  it("offers to run in the background only for API keys, once, and keeps it up to date", async () => {
    const key = { ANTHROPIC_API_KEY: "sk-ant-do-not-print" };
    const about = (question) => /start with your computer/.test(question);
    await setup(false, key);
    assert.equal(asked.filter(about).length, 1);
    assert.deepEqual(started, []);
    await setup(true, key);
    assert.equal(asked.filter(about).length, 1, "a no is not asked again");
    fs.rmSync(path.join(env.STINGYROUTE_HOME, "background.json"));
    await setup(about, key);
    assert.ok(started.length);
    assert.match(fs.readFileSync(path.join(env.STINGYROUTE_HOME, ".env"), "utf8"), /^ANTHROPIC_API_KEY=sk-ant-do-not-print$/m, "a key from a terminal is gone after a restart");
    assert.doesNotMatch(said(), /do-not-print/);
    assert.match(said(), /runs in the background[\s\S]*background off/);
    assert.ok(fs.existsSync(path.join(env.STINGYROUTE_HOME, "app", "bin", "stingyroute.js")));
    assert.ok(!JSON.stringify(started.map(([command, args]) => [command, args])).includes("do-not-print"));
  });

  it("asks once whether Claude should explain changes first, and keeps the answer", async () => {
    add("claude");
    const saved = () => JSON.parse(fs.readFileSync(path.join(env.STINGYROUTE_HOME, "providers.json"), "utf8")).settings.explainFirst;
    const current = { FAKE_PLUGINS: JSON.stringify([{ id: "stingyroute@stingyroute", version: VERSION, enabled: true }]) };
    const explain = (question) => /plain words/.test(question);
    assert.equal(await setup((question) => !explain(question)), true, "a no to this does not undo the rest");
    assert.equal(asked.filter(explain).length, 1);
    assert.equal(saved(), false);
    assert.doesNotMatch(said(), /explain o(n|ff)/);
    await setup(true, current);
    assert.equal(asked.filter(explain).length, 1, "a no is not asked again");

    fs.rmSync(path.join(env.STINGYROUTE_HOME, "providers.json"));
    await setup(true, current);
    assert.equal(asked.filter(explain).length, 2, "someone who has the plugin already is asked too");
    assert.equal(saved(), true);
    assert.equal(loadConfig().settings.explainFirst, true);
    assert.match(said(), /explain off/);
  });

  it("offers questions in chat only for API keys, once, and off unless the user types yes", async () => {
    const key = { ANTHROPIC_API_KEY: "[REDACTED_SECRET]" };
    const about = (question) => /ask in their chat/.test(question);
    const saved = () => JSON.parse(fs.readFileSync(path.join(env.STINGYROUTE_HOME, "providers.json"), "utf8")).settings.askInChat;
    await setup(false);
    assert.equal(asked.filter(about).length, 0);
    await setup(false, key);
    assert.match(asked.find(about), /\[y\/N\] $/);
    assert.equal(saved(), false);
    await setup(about, key);
    assert.equal(asked.filter(about).length, 1, "a no is not asked again");
    fs.rmSync(path.join(env.STINGYROUTE_HOME, "providers.json"));
    await setup(about, key);
    assert.equal(saved(), true);
    assert.match(said(), /explain agents off/);
  });

  it("does not ask about explaining when the plugin could not be added", async () => {
    add("claude");
    await setup(true, { FAKE_EXIT: "1" });
    assert.equal(asked.length, 1);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME).filter((name) => name === "providers.json"), []);
  });

  it("asks about the desktop app when it finds no Claude Code", async () => {
    add("npx");
    fs.rmSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    assert.equal(await setup((question) => !/desktop app/.test(question)), false);
    assert.deepEqual(calls(), []);
    assert.match(said(), /claude\.ai|code\.claude\.com/);
    assert.equal(await setup(true), true);
    assert.ok(changes()[0].includes("@anthropic-ai/claude-code"));
  });

  it("names API keys without showing them", async () => {
    assert.equal(await setup(false, { ANTHROPIC_API_KEY: "sk-ant-do-not-print" }), true);
    assert.match(said(), /ANTHROPIC_API_KEY[\s\S]*stingyroute start/);
    assert.doesNotMatch(said(), /do-not-print/);
  });

  it("says so when Claude Code refuses the plugin", async () => {
    add("claude");
    assert.equal(await setup(true, { FAKE_EXIT: "1" }), false);
    assert.match(said(), /failed/);
    assert.doesNotMatch(said(), /echo same/);
  });

  it("runs from the command line, with --yes for coding agents", () => {
    add("claude");
    const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { env, cwd: dir, encoding: "utf8", input: "" });
    assert.equal(run("setup").status, 1);
    assert.deepEqual(changes(), []);
    const yes = run("setup", "--yes");
    assert.equal(yes.status, 0, yes.stderr);
    assert.equal(changes().length, 1);
    assert.match(yes.stdout, /Recommended, ask the user first:[^\n]*explain on/, "a coding agent leaves this choice to the user");
    assert.equal(fs.existsSync(path.join(env.STINGYROUTE_HOME, "providers.json")), false);
    assert.match(run().stdout, /All commands: stingyroute help all/, "without a terminal, no command still prints the help");
  });
});
