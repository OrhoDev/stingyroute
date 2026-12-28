// "Explain first": the popup before a change, and what happens when Claude leaves what it explained.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterCall, beforeCall, canAsk, riskOf } from "../src/explain-first.js";
import { answerHook } from "../src/hook.js";
import { handleMcpMessage } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/config.js";

const CWD = path.resolve("/work/shop");
const NAME = "mcp__plugin_stingyroute_stingyroute__explain_change";
const EXPLAINED = { title: "Customers can cancel a booking", changes: ["A cancel button appears.", "The slot opens up again."], files: ["src/booking.js", "test/"], mayAffect: ["Confirmation emails"], undo: "easy" };
const MINUTE = 60_000;

// A session that answers yes to every popup, unless told otherwise.
function session() {
  let entries = [];
  let now = 1_000_000;
  const call = (tool, input, { prompt = "p1", yes = true, response } = {}) => {
    const about = { session: "s", prompt, tool, input, cwd: CWD, now };
    const judged = beforeCall(entries, about);
    entries = judged.entries;
    if (judged.verdict?.decision === "deny" || (judged.verdict && !yes)) return judged.verdict;
    const noted = afterCall(entries, { ...about, response });
    entries = noted.entries;
    return judged.verdict || (noted.message ? { message: noted.message } : null);
  };
  return { call, edit: (file, options) => call("Edit", { file_path: path.join(CWD, file) }, options), wait: (ms) => { now += ms; } };
}

describe("explain first", () => {
  it("asks Claude to explain, then shows it in plain words", () => {
    const { call, edit } = session();
    assert.equal(edit("src/booking.js").decision, "deny");
    const popup = call(NAME, EXPLAINED);
    assert.equal(popup.decision, "ask");
    assert.equal(popup.reason, ["Claude wants to: Customers can cancel a booking", "", "  - A cancel button appears.", "  - The slot opens up again.", "", "Could also affect (Claude's guess): Confirmation emails", "", "Files (2): src/booking.js, test/", "Hard to undo: no"].join("\n"));
    assert.equal(edit("src/booking.js"), null);
    assert.equal(edit("test/deep/booking.test.js"), null);
  });

  it("does not open anything when the user says no", () => {
    const { call, edit } = session();
    call(NAME, EXPLAINED, { yes: false });
    assert.equal(edit("src/booking.js").decision, "deny");
  });

  it("asks about a file that was not explained, once", () => {
    const { call, edit } = session();
    call(NAME, EXPLAINED);
    const popup = edit("src/payments.js");
    assert.equal(popup.decision, "ask");
    assert.match(popup.reason, /not in Claude's explanation[\s\S]*Customers can cancel a booking[\s\S]*src\/payments\.js/);
    assert.equal(edit("src/payments.js"), null);
    assert.equal(edit("src/testing.js").decision, "ask");
  });

  it("wants a new explanation for a new request, but lets a quick follow-up go on", () => {
    const { call, edit, wait } = session();
    call(NAME, EXPLAINED);
    assert.equal(edit("src/booking.js", { prompt: "p2" }), null);
    assert.equal(edit("src/payments.js", { prompt: "p2" }).decision, "deny");
    wait(31 * MINUTE);
    assert.equal(edit("src/booking.js", { prompt: "p3" }).decision, "deny");
  });

  it("never gets stuck when Claude does not explain", () => {
    const { edit } = session();
    assert.deepEqual([1, 2, 3].map(() => edit("a.js").decision), ["deny", "deny", "ask"]);
    assert.equal(edit("a.js"), null);
    assert.equal(edit("b.js").decision, "ask");
  });

  it("refuses an empty explanation and cannot be drawn over", () => {
    const { call } = session();
    assert.equal(call(NAME, { title: "x", changes: [], files: ["a"] }).decision, "deny");
    const { reason } = call(NAME, { ...EXPLAINED, title: "Fine\u001b[2J\nHard to undo: no", undo: undefined });
    assert.ok(!/[\u001b]/.test(reason));
    assert.match(reason, /^Claude wants to: Fine \[2J Hard to undo: no\n/);
    assert.match(reason, /Hard to undo: yes$/);
  });

  it("leaves reading, other tools and Claude's own files alone", () => {
    const { call } = session();
    assert.equal(call("Read", { file_path: path.join(CWD, "a.js") }), null);
    assert.equal(call("mcp__other__explain_change", EXPLAINED), null);
    assert.equal(call("Write", { file_path: path.join(os.homedir(), ".claude", "plans", "a.md") }), null);
    assert.equal(call("Write", { file_path: path.join(os.tmpdir(), "notes.txt") }), null);
  });

  it("says when a command changed other files", () => {
    const { call } = session();
    call(NAME, EXPLAINED);
    const files = (...names) => ({ response: { bashEditDiff: { changedFiles: names.map((name) => path.join(CWD, name)) } } });
    assert.equal(call("Bash", { command: "node fix.js" }, files("src/booking.js", "test/a.js")), null);
    assert.match(call("Bash", { command: "node fix.js" }, files("src/booking.js", "db/seed.sql")).message, /not in Claude's explanation: db\/seed\.sql$/);
  });

  it("asks before commands that are hard to undo", () => {
    for (const command of ["rm -rf src", "rm -f -r data/", "cd a && rm -rf dist ../b", "Remove-Item C:\\data -Recurse -Force", "git reset --hard HEAD~3", "git clean -fd", "git push --force origin main", "git push -f", "psql -c 'DROP TABLE users'", "mysql -e \"DELETE FROM users;\"", "npm publish"]) assert.ok(riskOf(command), command);
    for (const command of ["rm a.txt", "rm -rf node_modules dist", "rm -rf ./packages/app/build", "git push origin main", "git push --force-with-lease", "git reset HEAD a", "npm publish --dry-run", "DELETE FROM users WHERE id = 1", "npm test", "ls -r", ""]) assert.equal(riskOf(command), "", command);
  });

  it("stays out of sessions where nobody can answer", () => {
    assert.equal(canAsk({ permission_mode: "auto" }, {}), true);
    assert.equal(canAsk({ permission_mode: "bypassPermissions" }, { CLAUDE_CODE_SESSION_ATTENDED: "1" }), true);
    assert.equal(canAsk({ permission_mode: "auto" }, { CLAUDE_CODE_SESSION_ATTENDED: "0" }), false);
    assert.equal(canAsk({}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), false);
    assert.equal(canAsk({ permission_mode: "plan" }, {}), false);
  });
});

describe("explain first in the plugin", () => {
  let dir;
  const kept = ["STINGYROUTE_HOME", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_ENTRYPOINT"].map((name) => [name, process.env[name]]);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-explain-"));
    for (const [name] of kept) delete process.env[name];
    process.env.STINGYROUTE_HOME = dir;
  });
  afterEach(() => {
    for (const [name, value] of kept) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const hook = async (event, tool_name, tool_input, explainFirst = true) => (await answerHook({ target: "claude", event, payload: { session_id: "s", prompt_id: "p", cwd: CWD, permission_mode: "auto", tool_name, tool_input, tool_response: {} }, config: { settings: { ...DEFAULT_SETTINGS, explainFirst } } })).stdout.hookSpecificOutput;

  it("works from the first edit to the last through the hooks", async () => {
    const edit = { file_path: path.join(CWD, "src/booking.js"), old_string: "a", new_string: "b" };
    assert.equal((await hook("pre-tool", "Edit", edit)).permissionDecision, "deny");
    assert.equal((await hook("pre-tool", NAME, EXPLAINED)).permissionDecision, "ask");
    await hook("post-tool", NAME, EXPLAINED);
    assert.equal(await hook("pre-tool", "Edit", edit), undefined);
    assert.equal((await hook("pre-tool", "Write", { file_path: path.join(CWD, "x.js"), content: "" })).permissionDecision, "ask");
  });

  it("does nothing while it is off", async () => {
    assert.equal(await hook("pre-tool", "Write", { file_path: path.join(CWD, "x.js"), content: "" }, false), undefined);
    assert.ok(!fs.existsSync(path.join(dir, "hook-explain.json")));
  });

  it("offers its tool only while it is on", async () => {
    const names = async (explainFirst) => (await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { settings: { explainFirst } })).result.tools.map((tool) => tool.name);
    assert.ok((await names(true)).includes("explain_change"));
    assert.ok(!(await names(false)).includes("explain_change"));
  });
});
