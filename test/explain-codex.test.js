// "Explain first" in Codex: the hook holds a change back, and the MCP server asks the user.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { refOf } from "../src/explain-first.js";
import { answerHook } from "../src/hook.js";
import { runExplainCli } from "../src/budget-cli.js";

const ROOT = path.resolve(import.meta.dirname ?? ".", "..");
const CWD = path.resolve("/work/shop");
const REF = refOf("s1");
const EXPLAINED = { title: "Customers can cancel a booking", changes: ["A cancel button appears."], files: ["src/booking.js"], undo: "easy", ref: REF };
const patch = (...files) => ({ command: ["*** Begin Patch", ...files.map((file) => `*** Update File: ${file}\n@@\n-a\n+b`), "*** End Patch"].join("\n") });

describe("explain first in Codex", () => {
  let home;
  let saved;
  let servers;
  beforeEach(() => {
    saved = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-explain-codex-"));
    process.env.STINGYROUTE_HOME = home;
    servers = [];
  });
  afterEach(async () => {
    await Promise.all(servers.map((child) => new Promise((resolve) => { child.once("exit", resolve); child.stdin.end(); })));
    if (saved === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const hook = async (event, payload, explainFirst = true) => (await answerHook({ target: "codex", event, payload: { session_id: "s1", turn_id: "t1", cwd: CWD, permission_mode: "default", ...payload }, config: { settings: { ...DEFAULT_SETTINGS, explainFirst } } })).stdout;
  const use = (tool_name, tool_input, extra = {}) => hook("pre-tool", { tool_name, tool_input, ...extra });

  function server() {
    const env = { ...process.env, STINGYROUTE_NO_UPDATE_CHECK: "1" };
    delete env.STINGYROUTE_PLUGIN;
    const child = spawn(process.execPath, ["bin/stingyroute.js", "mcp"], { cwd: ROOT, env, stdio: ["pipe", "pipe", "ignore"] });
    servers.push(child);
    const waiting = [];
    const lines = [];
    readline.createInterface({ input: child.stdout }).on("line", (line) => { const message = JSON.parse(line); if (waiting.length) waiting.shift()(message); else lines.push(message); });
    return {
      send: (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
      next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => waiting.push(resolve))),
    };
  }
  const META = (name = "codex-mcp-client", elicitation = { form: {}, url: {} }) => ({ "io.modelcontextprotocol/clientInfo": { name }, "io.modelcontextprotocol/clientCapabilities": { ...(elicitation ? { elicitation } : {}) } });
  const turnOn = () => { const log = console.log; console.log = () => {}; try { return runExplainCli({ _: ["explain", "on"], port: 18997 }); } finally { console.log = log; } };

  it("holds an edit back, asks through the tool, and lets the edit run after a yes", async () => {
    await turnOn();
    const held = await use("apply_patch", patch("src/booking.js"));
    assert.equal(held.decision, "block");
    assert.match(held.reason, new RegExp(`ref "${REF}"`));
    const app = server();
    const call = (id, args, extra = {}) => { app.send({ id, method: "tools/call", params: { name: "explain_change", arguments: args, _meta: META(), ...extra } }); return app.next(); };

    const asked = (await call(1, EXPLAINED)).result;
    assert.equal(asked.resultType, "input_required");
    const { method, params } = asked.inputRequests.answer;
    assert.equal(method, "elicitation/create");
    assert.match(params.message, /^Customers can cancel a booking\n[\s\S]*Files \(1\): src\/booking\.js[\s\S]*Should I go ahead\?$/);
    assert.deepEqual(params.requestedSchema.properties.answer.enum, ["Go ahead", "Explain more", "Stop"]);

    const more = await call(2, EXPLAINED, { requestState: asked.requestState, inputResponses: { answer: { action: "accept", content: { answer: "Explain more" } } } });
    assert.match(more.result.content[0].text, /^NOT AGREED YET[\s\S]*"details"/);
    assert.equal((await use("apply_patch", patch("src/booking.js"))).decision, "block");

    const again = (await call(3, EXPLAINED)).result;
    const yes = await call(4, EXPLAINED, { requestState: again.requestState, inputResponses: { answer: { action: "accept", content: { answer: "Go ahead" } } } });
    assert.match(yes.result.content[0].text, /^The user agreed/);
    assert.deepEqual(await use("apply_patch", patch("src/booking.js")), {});
    assert.deepEqual(await use("Bash", { command: "echo done > src/booking.js" }), {});
    const extra = await use("apply_patch", patch("src/booking.js", "src/mail.js"));
    assert.match(extra.reason, /not agreed to a change of src\/mail\.js/);
    assert.equal((await use("apply_patch", patch("src/booking.js"), { session_id: "s2" })).decision, "block");
  });

  it("does not take a yes that was given to another question, twice, or to nobody", async () => {
    await turnOn();
    await use("apply_patch", patch("src/booking.js"));
    const app = server();
    const yes = { answer: { action: "accept", content: { answer: "Go ahead" } } };
    const call = async (args, extra = {}) => { app.send({ id: 1, method: "tools/call", params: { name: "explain_change", arguments: args, _meta: META(), ...extra } }); return (await app.next()).result; };
    assert.match((await call(EXPLAINED, { requestState: "made-up", inputResponses: yes })).content[0].text, /did not agree/);
    const first = await call(EXPLAINED);
    assert.match((await call({ ...EXPLAINED, files: ["/"] }, { requestState: first.requestState, inputResponses: yes })).content[0].text, /did not agree/);
    assert.match((await call(EXPLAINED, { requestState: first.requestState, inputResponses: yes })).content[0].text, /did not agree/);
    const second = await call(EXPLAINED);
    for (const inputResponses of [undefined, { answer: { action: "decline" } }, { answer: { action: "accept", content: {} } }]) {
      const { requestState } = await call(EXPLAINED);
      assert.match((await call(EXPLAINED, { requestState, inputResponses })).content[0].text, /did not agree/);
    }
    assert.equal((await call({ ...EXPLAINED, ref: "000000000000" })).isError, true);
    assert.equal((await use("apply_patch", patch("src/booking.js"))).decision, "block");
    assert.match((await call(EXPLAINED, { requestState: second.requestState, inputResponses: yes })).content[0].text, /^The user agreed/);
  });

  it("asks in the older way too, and keeps answering other calls meanwhile", async () => {
    await turnOn();
    await use("apply_patch", patch("src/booking.js"));
    const app = server();
    app.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "codex-mcp-client" }, capabilities: { elicitation: {} } } });
    await app.next();
    app.send({ id: 2, method: "tools/call", params: { name: "explain_change", arguments: EXPLAINED } });
    const question = await app.next();
    assert.equal(question.method, "elicitation/create");
    app.send({ id: 3, method: "ping" });
    assert.equal((await app.next()).id, 3);
    app.send({ id: question.id, result: { action: "accept", content: { answer: "Go ahead" } } });
    const done = await app.next();
    assert.equal(done.id, 2);
    assert.match(done.result.content[0].text, /^The user agreed/);
    app.send({ id: 4, method: "tools/call", params: { name: "explain_change", arguments: EXPLAINED } });
    await app.next();
    app.send({ method: "notifications/cancelled", params: { requestId: 4 } });
    assert.match((await app.next()).result.content[0].text, /did not agree/);
  });

  it("offers the tool only to Codex, and only when it can ask", async () => {
    const app = server();
    const has = async (meta) => { app.send({ id: 1, method: "tools/list", params: { _meta: meta } }); return (await app.next()).result.tools.some((tool) => tool.name === "explain_change"); };
    assert.equal(await has(META()), false);
    await turnOn();
    assert.equal(await has(META()), true);
    assert.equal(await has(META("codex-mcp-client", null)), false);
    assert.equal(await has(META("some-other-app")), false);
    app.send({ id: 2, method: "tools/call", params: { name: "explain_change", arguments: EXPLAINED, _meta: META("some-other-app") } });
    assert.equal((await app.next()).result.isError, true);
  });

  it("wants a clear yes for commands that are hard to undo, and leaves the rest alone", async () => {
    const risky = await use("Bash", { command: "rm -rf src" });
    assert.match(risky.reason, /hard to undo/);
    for (const command of ["npm test", "git status", "ls > /dev/null"]) assert.deepEqual(await use("Bash", { command }), {}, command);
    assert.equal((await use("Bash", { command: "apply_patch <<'EOF'\n" + patch("src/booking.js").command + "\nEOF" })).decision, "block");
    assert.deepEqual(await hook("pre-tool", { tool_name: "apply_patch", tool_input: patch("a.js") }, false), {});
    assert.deepEqual(await use("apply_patch", patch("a.js"), { permission_mode: "plan" }), {});
  });

  it("gives Codex the ref when a session starts", async () => {
    assert.match((await hook("session-start", { source: "startup" })).hookSpecificOutput.additionalContext, new RegExp(REF));
    assert.deepEqual(await hook("session-start", { source: "startup" }, false), {});
  });
});
