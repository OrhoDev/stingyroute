import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LEDGER_LIMITS, injectLedger, ledgerNote, ledgerSnapshot, observeLedger, resetLedger } from "../src/ledger.js";
import { DEFAULT_SETTINGS, validateConfig } from "../src/config.js";
import { createProxyServer } from "../src/server.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const HOUR = 60 * 60 * 1000;
const call = (id, name, args) => ({ role: "assistant", tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] });
const result = (id, content, extra = {}) => ({ role: "tool", tool_call_id: id, content, ...extra });
const user = (content) => ({ role: "user", content });
const HISTORY = [
  { role: "system", content: "Primary working directory: /repo\nCurrent branch: feat/x" },
  user("fix the tests"),
  call("1", "Read", { file_path: "src/a.js" }), result("1", "const a = 1;"),
  call("2", "Edit", { file_path: "src/b.js" }), result("2", "ok"),
  call("3", "Bash", { command: "npm test" }), result("3", "Exit code 1\n✖ adds numbers\nTypeError: nope", { is_error: true }),
];
const SUMMARY = user("This session is being continued from a previous conversation. Summary: tests.");
const session = { sessionId: "s1" };

beforeEach(() => resetLedger());

describe("ledger extraction", () => {
  it("records files, failing commands, branch and cwd", () => {
    observeLedger(HISTORY, session);
    const [row] = ledgerSnapshot();
    assert.equal(row.cwd, "/repo");
    assert.equal(row.branch, "feat/x");
    assert.deepEqual(row.files, [{ path: "src/b.js", op: "changed" }, { path: "src/a.js", op: "read" }]);
    assert.deepEqual(row.failingCommands, [{ command: "npm test", error: "✖ adds numbers" }]);
  });

  it("clears a failing command once it passes and follows branch switches", () => {
    observeLedger(HISTORY, session);
    observeLedger([...HISTORY,
      call("4", "Bash", { command: "npm test" }), result("4", "all passed"),
      call("5", "Bash", { command: "git checkout -b fix/y" }), result("5", "Switched to a new branch 'fix/y'"),
    ], session);
    const [row] = ledgerSnapshot();
    assert.deepEqual(row.failingCommands, []);
    assert.equal(row.branch, "fix/y");
  });

  it("reads Codex exit codes and patch file headers", () => {
    observeLedger([
      call("1", "exec_command", { cmd: "cargo test", workdir: "/w" }), result("1", "Chunk ID: a\nProcess exited with code 101\nOutput:\nerror[E0308]: mismatched types"),
      { role: "assistant", tool_calls: [{ id: "2", name: "apply_patch", arguments: "*** Begin Patch\n*** Update File: src/lib.rs\n*** End Patch" }] }, result("2", "Done"),
    ], session);
    const [row] = ledgerSnapshot();
    assert.equal(row.cwd, "/w");
    assert.equal(row.failingCommands[0].error, "error[E0308]: mismatched types");
    assert.deepEqual(row.files, [{ path: "src/lib.rs", op: "changed" }]);
  });

  it("does not replay old calls, redacts secrets and ignores side requests", () => {
    observeLedger(HISTORY, session);
    observeLedger(HISTORY, session);
    assert.equal(ledgerSnapshot()[0].failingCommands.length, 1);
    observeLedger([call("9", "Bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123' x" }), result("9", "Exit code 7")], session);
    assert.doesNotMatch(JSON.stringify(ledgerSnapshot()), /abcdefghijklmnop/);
    assert.equal(observeLedger(HISTORY, { sessionId: "s2", requestClass: "auxiliary" }), null);
    assert.equal(ledgerSnapshot().length, 1);
  });

  it("keeps every collection bounded", () => {
    const view = [];
    for (let i = 0; i < 200; i += 1) {
      view.push(call(`r${i}`, "Read", { file_path: `f${i}` }), result(`r${i}`, "x"));
      view.push(call(`b${i}`, "Bash", { command: `cmd ${i}` }), result(`b${i}`, "Exit code 1\nError: x".repeat(50)));
      view.push(call(`e${i}`, "Grep", { pattern: "x" }), result(`e${i}`, `Error: ${i}`, { is_error: true }));
    }
    const handle = observeLedger(view, session);
    assert.equal(handle.entry.files.size, LEDGER_LIMITS.files);
    assert.equal(handle.entry.failures.size, LEDGER_LIMITS.failures);
    assert.equal(handle.entry.errors.size, LEDGER_LIMITS.errors);
    assert.equal(handle.entry.seen.size, LEDGER_LIMITS.seen);
    assert.ok(ledgerNote(handle.entry).length <= LEDGER_LIMITS.noteChars + 20);
    for (let i = 0; i < LEDGER_LIMITS.sessions + 20; i += 1) observeLedger(HISTORY, { sessionId: `n${i}` });
    assert.equal(ledgerSnapshot().length, LEDGER_LIMITS.sessions);
  });
});

describe("cold-turn gating", () => {
  const run = (messages, options = {}) => {
    const body = { messages };
    return injectLedger(body, observeLedger(messages, { ...session, ...options }), { enabled: true });
  };
  const next = (messages) => [...messages, { role: "assistant", content: "ok" }, user("go on")];

  it("changes nothing on warm turns, on first sight, or when disabled", () => {
    const first = [...HISTORY, user("hi")];
    assert.equal(run(first, { now: 0 }).messages, first);
    const warm = next(first);
    assert.equal(run(warm, { now: 1000 }).messages, warm);
    const late = next(warm);
    const body = { messages: late };
    assert.equal(injectLedger(body, observeLedger(late, { ...session, now: 5 * HOUR }), { enabled: false }), body);
  });

  it("adds a note on the newest message after an idle gap and replays it byte for byte", () => {
    run([...HISTORY, user("hi")], { now: 0 });
    const cold = next([...HISTORY, user("hi")]);
    const sent = run(cold, { now: 2 * HOUR }).messages;
    assert.match(sent.at(-1).content, /^go on\n\n\[StingyRoute session ledger[\s\S]*Files changed: src\/b\.js/);
    assert.deepEqual(sent.slice(0, -1), cold.slice(0, -1));
    const retry = run(cold, { now: 2 * HOUR + 10 }).messages;
    assert.deepEqual(retry, sent);
    const after = run(next(cold), { now: 2 * HOUR + 20 }).messages;
    assert.deepEqual(after.slice(0, cold.length), sent);
    assert.equal(after.at(-1).content, "go on");
  });

  it("injects once after a compaction", () => {
    run([...HISTORY, user("hi")], { now: 0 });
    const compacted = [HISTORY[0], SUMMARY];
    const sent = run(compacted, { now: 1000 }).messages;
    assert.match(sent[1].content, /session ledger/);
    const later = run(next(compacted), { now: 2000 }).messages;
    assert.equal(later[1].content, sent[1].content);
    assert.equal(later.at(-1).content, "go on");
    assert.equal(ledgerSnapshot()[0].compactions, 1);
    assert.equal(ledgerSnapshot()[0].injections, 1);
  });

  it("never injects without a session id or into a tool result", () => {
    const anon = [...HISTORY, user("hi")];
    observeLedger(anon, { now: 0 });
    const later = next(anon);
    assert.equal(injectLedger({ messages: later }, observeLedger(later, { now: 5 * HOUR }), { enabled: true }).messages, later);
    run(anon, { now: 0 });
    assert.equal(run(HISTORY, { now: 5 * HOUR }).messages, HISTORY);
  });

  it("validates its settings", () => {
    const base = { profiles: { auto: { waterfall: [] } }, providers: [] };
    assert.throws(() => validateConfig({ ...base, settings: { ...DEFAULT_SETTINGS, sessionLedgerInject: "yes" } }), /sessionLedgerInject/);
    assert.throws(() => validateConfig({ ...base, settings: { ...DEFAULT_SETTINGS, sessionLedgerColdAfterMs: 1000 } }), /sessionLedgerColdAfterMs/);
  });
});

describe("ledger through the Claude passthrough", () => {
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });

  it("splices the note into the original bytes, keeps them stable and serves /api/ledger", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-ledger-"));
    resetMemoryForTests();
    resetCompactionGuard();
    setStatePath(path.join(dir, "state.json"));
    const bodies = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "m", type: "message", content: [], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } }));
      });
    });
    const proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, sessionLedgerInject: true, subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true } },
      profiles: { auto: { waterfall: [] } },
      providers: [],
      runtime: { host: "127.0.0.1", maxBodyBytes: 1e6, anthropicPassthroughUrl: `http://127.0.0.1:${await listen(upstream)}` },
    });
    const port = await listen(proxy);
    const log = console.log;
    console.log = () => {};
    const send = async (messages) => {
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer sk-ant-oat01-test", "anthropic-beta": "b", "content-type": "application/json", "x-claude-code-session-id": "abc" },
        body: JSON.stringify({ model: "claude-sonnet-5-6", messages }),
      });
      await response.text();
      return JSON.parse(bodies.at(-1)).messages;
    };
    try {
      const work = [
        { role: "user", content: "start" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/z.js" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ];
      assert.deepEqual(await send(work), work);
      const compacted = [{ role: "user", content: [{ type: "text", text: SUMMARY.content }] }];
      const sent = await send(compacted);
      assert.match(sent[0].content[0].text, /Files changed: src\/z\.js/);
      const again = await send([...compacted, { role: "assistant", content: "ok" }, { role: "user", content: "next" }]);
      assert.deepEqual(again[0], sent[0]);
      assert.equal(again[2].content, "next");

      const ledger = await (await fetch(`http://127.0.0.1:${port}/api/ledger`)).json();
      assert.equal(ledger.sessions[0].injections, 1);
      const forwarded = await fetch(`http://127.0.0.1:${port}/api/ledger`, { headers: { "x-forwarded-for": "203.0.113.5" } });
      assert.equal(forwarded.status, 403);
      const stats = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
      assert.equal(stats.output.totals.outputTokens, 15);
      assert.equal(stats.output.sessions[0].turns, 3);
    } finally {
      console.log = log;
      await close(proxy);
      await close(upstream);
      resetMemoryForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
