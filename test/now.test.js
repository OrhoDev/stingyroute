// "What are my agents doing", through the same hook calls that Claude Code and Codex make.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerHook, noteAgreed, noteAsking, readNow } from "../src/hook.js";
import { cardText, printCards } from "../src/now.js";
import { DEFAULT_SETTINGS } from "../src/config.js";

let dir;
let root;
let saved;
const MINUTE = 60000;
const hook = (event, payload = {}, { explain = true, target = "claude" } = {}) => answerHook({
  target, event, config: { settings: { ...DEFAULT_SETTINGS, explainFirst: explain } },
  payload: { session_id: "sess-one", ...(target === "codex" ? { turn_id: "p1" } : { prompt_id: "p1" }), cwd: root, permission_mode: "default", ...payload },
});
const edit = (name, extra) => hook("post-tool", { tool_name: "Edit", tool_input: { file_path: path.join(root, name), new_string: "x" }, tool_response: {}, ...extra });
const agree = () => noteAgreed({ session: "sess-one", cwd: root, input: { title: "Customers can cancel", files: ["src/Booking.js"] } });
const card = (options) => readNow(options)[0];
const line = (label, item = card()) => cardText(item).lines.find(([name]) => name === label)?.[1];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-now-"));
  root = path.join(dir, "Shop");
  fs.mkdirSync(root);
  saved = { home: process.env.STINGYROUTE_HOME, project: process.env.CLAUDE_PROJECT_DIR };
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
  delete process.env.CLAUDE_PROJECT_DIR;
});
afterEach(() => {
  for (const [name, value] of [["STINGYROUTE_HOME", saved.home], ["CLAUDE_PROJECT_DIR", saved.project]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("what agents are doing", () => {
  it("follows a request from start to finish", async () => {
    await hook("prompt", { prompt: "my private words" });
    assert.equal(card().state, "working");
    noteAsking({ session: "sess-one", cwd: root, why: "It wants your OK for a change" });
    assert.match(cardText(card()).status, /^NEEDS YOU: It wants your OK for a change/);
    agree();
    await edit("src/Booking.js");
    await edit("src/Payments.js");
    assert.equal(card().state, "working");
    assert.equal(cardText(card()).title, "Shop · Claude");
    assert.equal(line("You agreed to"), "Customers can cancel");
    assert.equal(line("Changed"), "2 files: src/Booking.js, src/Payments.js");
    assert.equal(line("Not in the plan"), "src/Payments.js");
    assert.equal(line("Tested"), "not since the last change");
    await hook("post-tool", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "3 passed" } });
    assert.match(line("Tested"), /^yes, tests passed/);
    await edit("src/Booking.js", { agent_id: "helper" });
    assert.equal(line("Tested"), "not since the last change", "a subagent's change counts too");
    await hook("stop");
    assert.match(cardText(card()).status, /^Finished/);
    await hook("prompt", { prompt_id: "p2" });
    assert.deepEqual([card().state, card().files, card().agreed, card().earlier], ["working", [], "", "Customers can cancel"]);
    await hook("session-end", { reason: "prompt_input_exit" });
    assert.deepEqual(readNow(), []);
  });

  it("never keeps prompts or commands", async () => {
    await hook("prompt", { prompt: "my private words" });
    await hook("pre-tool", { tool_name: "Bash", tool_input: { command: "echo private-command" } });
    assert.doesNotMatch(fs.readFileSync(path.join(process.env.STINGYROUTE_HOME, "hook-now.json"), "utf8"), /private/);
  });

  it("works without explain first, and changes nothing for the agent", async () => {
    const off = { explain: false };
    for (const [event, payload] of [["prompt", {}], ["notification", { notification_type: "permission_prompt" }], ["session-end", {}]]) assert.deepEqual((await hook(event, payload, off)).stdout, {}, event);
    await hook("post-tool", { tool_name: "Write", tool_input: { file_path: path.join(root, "a.js"), content: "x" }, tool_response: {} }, off);
    assert.equal(line("Tested"), "not since the last change");
    assert.equal((await hook("stop", {}, off)).stdout?.systemMessage, undefined);
  });

  it("knows when it needs the user, and when it waits for the next request", async () => {
    await hook("pre-tool", { tool_name: "Bash", tool_input: { command: "rm -rf src" } });
    assert.equal(card().state, "waiting");
    await hook("post-tool", { tool_name: "Bash", tool_input: { command: "rm -rf src" }, tool_response: {} });
    assert.equal(card().state, "working");
    await hook("notification", { notification_type: "permission_prompt" });
    assert.equal(card().state, "waiting");
    await hook("notification", { notification_type: "idle_prompt" });
    assert.equal(card().state, "done");
    await hook("pre-tool", { tool_name: "AskUserQuestion", tool_input: {} });
    assert.match(cardText(card()).status, /It has a question for you/);
    await hook("stop", { background_tasks: [{ id: "1" }] });
    assert.match(cardText(card()).status, /^In the background/);
  });

  it("does not claim that a silent session is working, and forgets it later", async () => {
    await hook("prompt");
    const now = Date.now();
    assert.match(cardText(card({ now: now + 6 * MINUTE })).status, /^No sign for 6 minutes/);
    assert.equal(card({ now: now + 121 * MINUTE }), undefined);
  });

  it("shows Codex without a test result, and other agents by their requests", async () => {
    await hook("post-tool", { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/a.js\n+x\n*** End Patch" }, tool_response: "ok" }, { target: "codex" });
    const row = { agentId: "", active: true, requests: 4, costUsd: 0.25, lastSeen: new Date().toISOString() };
    const cards = readNow({ fleet: [{ ...row, session: "sess-one", client: "codex" }, { ...row, session: "bot", client: "openclaw" }, { ...row, session: "old", client: "x", active: false }] });
    assert.deepEqual(cards.map((item) => item.agent), ["Codex", "openclaw"]);
    assert.equal(line("Changed", cards[0]), "1 file: src/a.js");
    assert.equal(line("Tested", cards[0]), undefined);
    assert.match(line("Spent", cards[1]), /\$0\.25/);
    assert.equal(line("Requests", cards[1]), "4");
  });

  it("puts agents that need the user first, and prints without control characters", async () => {
    await hook("prompt", { session_id: "busy" });
    await hook("prompt", { session_id: "waits", cwd: path.join(dir, "a\u001b[31mb") });
    await hook("notification", { session_id: "waits", notification_type: "permission_prompt" });
    assert.deepEqual(readNow().map((item) => item.state), ["waiting", "working"]);
    const out = [];
    printCards(readNow(), (text) => out.push(text));
    assert.match(out.join("\n"), /NEEDS YOU[\s\S]*Working/);
    assert.ok(!out.join("").includes("\u001b"));
    printCards([], (text) => out.push(text));
    assert.match(out.at(-1), /No agents seen lately/);
  });
});
