// Limits for each subagent: settings, tool calls in the Claude Code hooks, and the budget command.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerHook, handleHookEvent, subagentStops } from "../src/hook.js";
import { subagentEdit } from "../src/budget-cli.js";
import { countToolCall, finishSubagent, mergeSubagentLimits, normalizeSubagentLimits, subagentLimit } from "../src/subagent-limits.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NONE = { maxUsd: null, maxToolCalls: null, maxPerSession: null, types: {} };

describe("subagent limit settings", () => {
  it("checks values and drops types without a limit", () => {
    assert.deepEqual(normalizeSubagentLimits(undefined), NONE);
    assert.deepEqual(normalizeSubagentLimits({ maxToolCalls: 60, types: { Explore: { maxUsd: 1 }, Plan: {}, Old: null } }), { maxUsd: null, maxToolCalls: 60, maxPerSession: null, types: { Explore: { maxUsd: 1, maxToolCalls: null } } });
    for (const bad of [{ maxUsd: -1 }, { maxToolCalls: 0 }, { maxToolCalls: 1.5 }, { maxPerSession: 0 }, { types: [] }, { types: { "a b": {} } }, { types: { constructor: { maxUsd: 1 } } }, { types: { a: { maxUsd: 1 }, A: { maxUsd: 2 } } }, 5]) {
      assert.throws(() => normalizeSubagentLimits(bad), /subagentLimits/);
    }
  });

  it("merges one type at a time, whatever its capitals", () => {
    const live = normalizeSubagentLimits({ maxUsd: 1, types: { Explore: { maxUsd: 2, maxToolCalls: 30 }, Plan: { maxUsd: 3 } } });
    assert.deepEqual(mergeSubagentLimits(live, { types: { explore: { maxUsd: null } } }).types, { Plan: { maxUsd: 3, maxToolCalls: null }, explore: { maxUsd: null, maxToolCalls: 30 } });
    assert.deepEqual(mergeSubagentLimits(live, { maxUsd: null, types: { PLAN: null } }), { maxUsd: null, maxToolCalls: null, maxPerSession: null, types: { Explore: { maxUsd: 2, maxToolCalls: 30 } } });
  });

  it("uses the type's own limit first, field by field", () => {
    const limits = normalizeSubagentLimits({ maxUsd: 1, maxToolCalls: 60, types: { Explore: { maxToolCalls: 30 } } });
    assert.equal(subagentLimit(limits, "explore", "maxToolCalls"), 30);
    assert.equal(subagentLimit(limits, "explore", "maxUsd"), 1);
    assert.equal(subagentLimit(limits, "", "maxToolCalls"), 60);
    assert.equal(subagentLimit(undefined, "x", "maxUsd"), null);
  });
});

describe("subagent tool calls in Claude Code", () => {
  let home;
  const originalHome = process.env.STINGYROUTE_HOME;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-sub-"));
    process.env.STINGYROUTE_HOME = home;
  });
  afterEach(() => {
    if (originalHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  let n = 0;
  const event = (name, limits, { agent = "a1", type = "Explore", tool = "Bash", input = { command: `echo ${n += 1}` }, target = "claude" } = {}) => handleHookEvent({
    target, event: name, persistMetrics: false,
    payload: { session_id: "s1", tool_name: tool, tool_input: input, ...(agent ? { agent_id: agent, agent_type: type } : {}) },
    config: { settings: { loopThreshold: 3, subagentLimits: normalizeSubagentLimits(limits) }, runtime: {} },
  }).stdout;
  const call = (limits, options) => event("pre-tool", limits, options);
  const denied = (out) => out.hookSpecificOutput?.permissionDecision === "deny";

  it("refuses calls past the limit, asks for the report, and ends a subagent that goes on", () => {
    const limits = { maxToolCalls: 2 };
    assert.deepEqual([call(limits), call(limits)], [{}, {}]);
    const refused = [call(limits), call(limits), call(limits), call(limits)];
    assert.ok(refused.every(denied));
    assert.match(refused[0].hookSpecificOutput.permissionDecisionReason, /limit of 2 tool calls.*Answer now with what you found/);
    assert.deepEqual(refused.map((out) => out.continue), [undefined, undefined, undefined, false]);
    assert.deepEqual(subagentStops().map(({ session, agent, type, max }) => ({ session, agent, type, max })), [{ session: "s1", agent: "a1", type: "Explore", max: 2 }]);
  });

  it("counts each subagent alone, and never the main agent", () => {
    const limits = { maxToolCalls: 1 };
    call(limits);
    assert.ok(denied(call(limits)));
    assert.equal(denied(call(limits, { agent: "a2" })), false);
    for (let i = 0; i < 5; i += 1) assert.deepEqual(call(limits, { agent: "" }), {});
  });

  it("lets a subagent hand in its report at any time", () => {
    const limits = { maxToolCalls: 1 };
    call(limits);
    for (const tool of ["SubagentHandback", "StructuredOutput", "SendMessage"]) assert.equal(denied(call(limits, { tool })), false);
    assert.ok(denied(call(limits)));
  });

  it("counts waiting too, and says once when a fifth is left", () => {
    const limits = { maxToolCalls: 10 };
    const outs = Array.from({ length: 11 }, (_, i) => call(limits, { input: { command: `sleep ${i}` } }));
    const notes = outs.map((out) => out.hookSpecificOutput?.additionalContext).filter(Boolean);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /has 2 of its 10 tool calls left/);
    assert.equal(outs[7].hookSpecificOutput.permissionDecision, undefined);
    assert.ok(denied(outs[10]));
  });

  it("starts again when a finished subagent is resumed, and keeps it on the list", () => {
    const limits = { maxToolCalls: 1 };
    call(limits);
    assert.ok(denied(call(limits)));
    event("subagent-stop", limits);
    assert.equal(denied(call(limits)), false);
    assert.ok(denied(call(limits)));
    assert.equal(subagentStops().length, 1);
  });

  it("writes nothing while no limit is set, and still stops loops", () => {
    const input = { command: "echo same" };
    call({}, { input });
    call({}, { input });
    assert.match(call({}, { input }).hookSpecificOutput.permissionDecisionReason, /repeated 3 times/);
    event("subagent-stop", {});
    assert.equal(fs.existsSync(path.join(home, "hook-subagents.json")), false);
  });

  it("forgets a count after 30 minutes without a call", () => {
    const one = { scope: "x", session: "s", agent: "a", type: "", tool: "Bash", limits: { maxToolCalls: 1 } };
    const first = countToolCall([], { ...one, now: 1000 });
    assert.ok(countToolCall(first.entries, { ...one, now: 2000 }).verdict.deny);
    assert.equal(countToolCall(first.entries, { ...one, now: 1000 + 31 * 60 * 1000 }).verdict, null);
    assert.deepEqual(finishSubagent(first.entries, "x"), []);
  });

  it("lets a subagent that was ended start again when it is resumed", () => {
    const one = { scope: "x", session: "s", agent: "a", type: "", tool: "Bash", limits: { maxToolCalls: 1 } };
    let entries = [];
    let verdict;
    for (let i = 0; i < 5; i += 1) ({ entries, verdict } = countToolCall(entries, { ...one, now: 1000 + i }));
    assert.equal(verdict.stop, true);
    assert.ok(countToolCall(entries, { ...one, now: 2000 }).verdict.deny);
    assert.equal(countToolCall(entries, { ...one, now: 20_000 }).verdict, null);
  });

  // Like the installed plugin: the settings come from the file.
  const provider = { id: "m", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", isFree: true };
  const saveConfig = (subagentLimits) => fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify({ settings: { subagentLimits }, profiles: { auto: { waterfall: ["m"] } }, providers: [provider] }));
  const answer = async (name, payload = {}) => (await answerHook({ target: "claude", event: name, payload: { session_id: "s1", tool_name: "Bash", tool_input: { command: `echo ${n += 1}` }, ...payload } })).stdout;
  const sub = { agent_id: "sub-1", agent_type: "Explore" };

  it("keeps the last working limits when the settings file breaks, and warns once", async () => {
    saveConfig({ maxToolCalls: 1 });
    await answer("pre-tool", sub);
    for (const broken of ['{"settings":', JSON.stringify({ settings: { subagentLimits: { maxToolCalls: "60" } }, profiles: { auto: { waterfall: ["m"] } }, providers: [provider] })]) {
      fs.writeFileSync(path.join(home, "providers.json"), broken);
      fs.rmSync(path.join(home, "hook-notices.json"), { force: true });
      const first = await answer("pre-tool", sub);
      assert.ok(denied(first));
      assert.match(first.systemMessage, /cannot use its settings.*last settings that worked stay in force/s);
      assert.equal((await answer("pre-tool")).systemMessage, undefined);
    }
    saveConfig({});
    assert.deepEqual(await answer("pre-tool", sub), {});
  });

  it("says that limits do not apply when no settings ever worked", async () => {
    fs.writeFileSync(path.join(home, "providers.json"), "{");
    assert.match((await answer("session-start")).systemMessage, /your own limits do not/);
  });

  it("sets a damaged count file aside and goes on", async () => {
    saveConfig({ maxToolCalls: 1 });
    fs.writeFileSync(path.join(home, "hook-subagents.json"), "{bad");
    assert.equal(denied(await answer("pre-tool", sub)), false);
    assert.ok(denied(await answer("pre-tool", sub)));
    assert.equal(fs.readFileSync(path.join(home, "hook-subagents.json.damaged"), "utf8"), "{bad");
  });

  it("tells the caller once that a subagent was ended", async () => {
    saveConfig({ maxToolCalls: 1 });
    for (let i = 0; i < 5; i += 1) await answer("pre-tool", sub);
    assert.equal((await answer("post-tool", { agent_id: "other", tool_response: "x" })).hookSpecificOutput, undefined);
    const told = await answer("post-tool", { tool_name: "Agent", tool_response: { status: "completed", agentId: "sub-1", content: [] } });
    assert.match(told.hookSpecificOutput.additionalContext, /ended a subagent.*Explore sub-1 \(limit 1\).*Do not start the same work again/);
    assert.equal(told.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.deepEqual(await answer("pre-tool"), {});
  });

  it("tells a nested caller about its own subagent only", async () => {
    saveConfig({ maxToolCalls: 1 });
    for (let i = 0; i < 5; i += 1) await answer("pre-tool", sub);
    const told = await answer("post-tool", { tool_name: "Agent", agent_id: "parent", tool_response: { agentId: "sub-1" } });
    assert.match(told.hookSpecificOutput.additionalContext, /sub-1/);
  });

  it("limits how many subagents one session may start", async () => {
    saveConfig({ maxPerSession: 2 });
    const start = (session_id = "s1", extra = {}) => answer("pre-tool", { session_id, tool_name: "Agent", tool_input: { prompt: `${n += 1}` }, ...extra });
    assert.deepEqual([denied(await start()), denied(await start("s1", sub)), denied(await start())], [false, false, true]);
    assert.match((await start()).hookSpecificOutput.permissionDecisionReason, /started 2 subagents in the last 24 hours/);
    assert.equal(denied(await start("s2")), false);
    assert.equal(denied(await answer("pre-tool")), false);
    assert.deepEqual(subagentStops().map(({ kind, session, max }) => [kind, session, max]), [["session", "s1", 2]]);
  });

  it("counts calls made at the same moment", async () => {
    fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify({
      settings: { subagentLimits: { maxToolCalls: 3 } }, profiles: { auto: { waterfall: ["m"] } }, providers: [{ id: "m", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", isFree: true }],
    }));
    const outs = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, "src", "hook-entry.js"), "pre-tool"], { env: { ...process.env, STINGYROUTE_HOME: home }, cwd: home });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("close", () => resolve(JSON.parse(out)));
      child.stdin.end(JSON.stringify({ session_id: "s", agent_id: "a", agent_type: "Plan", tool_name: "Bash", tool_input: { command: `echo ${i}` } }));
    })));
    assert.equal(outs.filter(denied).length, 3);
  });
});

describe("stingyroute budget for subagents", () => {
  const edit = (args) => subagentEdit({ _: ["budget"], ...args });

  it("reads limits for all subagents or for one type", () => {
    assert.equal(edit({}), null);
    assert.deepEqual(edit({ subagents: "0.50", subagentCalls: "60" }), { maxUsd: 0.5, maxToolCalls: 60, types: {} });
    assert.deepEqual(edit({ subagents: "Explore=$1", subagentCalls: "Explore=30" }), { types: { Explore: { maxUsd: 1, maxToolCalls: 30 } } });
    assert.deepEqual(edit({ maxSubagents: "20" }), { maxPerSession: 20, types: {} });
    assert.deepEqual(edit({ subagentCalls: "off" }), { maxToolCalls: null, types: {} });
    for (const bad of [{ subagentCalls: "0" }, { subagentCalls: "" }, { subagentCalls: "1.5" }, { subagents: "=1" }, { subagents: "x" }, { subagents: "1", total: "2" }, { subagents: "1", _: ["budget", "bob"] }]) assert.throws(() => edit(bad), /Usage/);
  });

  it("saves without a proxy and without a config file, where the hooks read it", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-subcli-"));
    // A port that is free, so that a proxy running on this computer is never asked.
    const probe = http.createServer();
    const port = await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(probe.address().port)));
    await new Promise((resolve) => probe.close(resolve));
    const run = (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "--port", String(port), "budget", ...args], { env: { ...process.env, STINGYROUTE_HOME: home }, cwd: home });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { out += chunk; });
      child.on("close", (code) => resolve({ code, out }));
    });
    try {
      const saved = await run(["--subagent-calls", "60"]);
      assert.equal(saved.code, 0, saved.out);
      assert.match(saved.out, /each subagent +60 tool calls/);
      assert.equal((await run(["--subagents=Explore=0.25"])).code, 0);
      const limits = JSON.parse(fs.readFileSync(path.join(home, "providers.json"), "utf8")).settings.subagentLimits;
      assert.deepEqual(limits, { maxUsd: null, maxToolCalls: 60, maxPerSession: null, types: { Explore: { maxUsd: 0.25, maxToolCalls: null } } });
      assert.match((await run([])).out, /Subagent limits[\s\S]*Explore +\$0\.25/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
