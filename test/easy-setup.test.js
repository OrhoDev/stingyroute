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
  ask: answer == null ? null : async (question) => { asked.push(question); return typeof answer === "function" ? answer(question) : answer; },
});
const said = () => lines.join("\n");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy easy-"));
  for (const name of ["bin", "home", "claude"]) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, "bin", "fake.cjs"), FAKE);
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|port|host|proxy_api_key|wsl_distro_name|fake_.*|.*_api_key)$/i.test(key)));
  Object.assign(env, { PATH: path.join(dir, "bin"), STINGYROUTE_HOME: path.join(dir, "home"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"), FAKE_OUT: path.join(dir, "out") });
  saved = Object.fromEntries([...PROVIDER_KEY_NAMES, "STINGYROUTE_HOME"].map((name) => [name, process.env[name]]));
  for (const name of PROVIDER_KEY_NAMES) delete process.env[name];
  process.env.STINGYROUTE_HOME = env.STINGYROUTE_HOME;
  lines = [];
  asked = [];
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
    const extra = { FAKE_LOGIN: "Logged in using ChatGPT" };
    assert.equal(await setup(false, extra), false);
    assert.equal(await setup(null, extra), false);
    assert.match(said(), /setup --yes/);
    assert.deepEqual(changes(), []);
    assert.deepEqual(fs.readdirSync(env.STINGYROUTE_HOME), []);
  });

  it("sets up Claude Code and a ChatGPT login together", async () => {
    add("claude", "codex");
    assert.equal(await setup(true, { FAKE_LOGIN: "Logged in using ChatGPT" }), true);
    assert.equal(asked.length, 2);
    const config = JSON.parse(fs.readFileSync(path.join(env.STINGYROUTE_HOME, "providers.json"), "utf8"));
    assert.equal(config.settings.subscriptionPassthrough.codex, true);
    assert.notEqual(config.settings.subscriptionPassthrough.claude, true, "a Claude login never goes through the proxy");
  });

  it("does nothing twice", async () => {
    add("claude", "codex");
    const extra = { FAKE_LOGIN: "Logged in using ChatGPT", FAKE_PLUGINS: JSON.stringify([{ id: "stingyroute@stingyroute", version: VERSION, enabled: true }]) };
    await setup(true, { FAKE_LOGIN: extra.FAKE_LOGIN });
    const before = changes().length;
    asked = [];
    assert.equal(await setup(true, extra), true);
    assert.deepEqual([asked.length, changes().length], [0, before]);
    assert.match(said(), /already set up/);
    await setup(true, { ...extra, FAKE_PLUGINS: JSON.stringify([{ id: "stingyroute@stingyroute", version: "1.0.0", enabled: true }]) });
    assert.equal(changes().length, before + 1, "an older plugin is updated");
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
    assert.match(yes.stdout, /Optional:[^\n]*explain on/, "a coding agent leaves this choice to the user");
    assert.equal(fs.existsSync(path.join(env.STINGYROUTE_HOME, "providers.json")), false);
    assert.match(run().stdout, /Usage/, "without a terminal, no command still prints the help");
  });
});
