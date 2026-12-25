import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCompactionLivelock, resetCompactionGuard } from "../src/loop-guard.js";
import { createProxyServer } from "../src/server.js";
import { validateConfig } from "../src/config.js";
import { setStatePath, loadState, resetMemoryForTests } from "../src/state.js";

const SUMMARY = "This session is being continued from a previous conversation that ran out of context.";
const BIG = "x".repeat(60000);
const HINT = { compactionGuard: "hint" };
let seq = 0;

function call(name, args, result = "const a = 1;", extra = {}) {
  seq += 1;
  const id = extra.id || `call_${seq}`;
  return [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
    { role: "tool", tool_call_id: id, content: result, ...(extra.is_error ? { is_error: true } : {}) },
  ];
}

const read = (file = "src/a.js", result, extra) => call("Read", { file_path: file }, result, extra);
const system = { role: "system", content: "You are a coding agent in /repo." };
const full = (...turns) => [system, { role: "user", content: `fix the bug ${BIG}` }, ...turns.flat()];
const compacted = (n, ...turns) => [system, { role: "user", content: `${SUMMARY} Summary ${n}.` }, ...turns.flat()];

// Feeds a series of request histories to the guard and returns every verdict.
function run(histories, settings = HINT, meta = { sessionId: "s1" }) {
  return histories.map((messages) => checkCompactionLivelock(messages, settings, meta));
}

// The livelock: read, fill up, compact, read the same thing again.
function cycles(count, turn = () => read()) {
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    const first = turn(i);
    out.push(full(), compacted(i, first));
  }
  return out;
}

describe("compaction livelock guard: detection", () => {
  beforeEach(resetCompactionGuard);

  it("fires on the third identical re-read across compactions", () => {
    const results = run(cycles(3));
    assert.deepEqual(results.map((r) => r.detected), [false, false, false, false, false, true]);
    const last = results.at(-1);
    assert.equal(last.blocked, true);
    assert.equal(last.path, "src/a.js");
    assert.equal(last.count, 3);
    assert.match(last.message, /Compaction loop detected/);
    assert.equal(last.message.includes("\u2014"), false);
    assert.equal(results.filter((r) => r.compacted).length, 3);
  });

  it("fires on three re-reads within one post-compaction history", () => {
    const a = read();
    const b = read();
    const c = read();
    const results = run([full(), compacted(1, a), compacted(1, a, b), compacted(1, a, b, c)]);
    assert.deepEqual(results.map((r) => r.blocked), [false, false, false, true]);
  });

  it("detects a trimmed history that keeps a tail, without a summary message", () => {
    const old = read("old.js", BIG);
    const tail = read("b.js");
    const trimmed = [system, { role: "user", content: "continue" }, ...tail];
    const [, verdict] = run([full(old, tail), trimmed]);
    assert.equal(verdict.compacted, true);
  });

  it("only records in the default observe mode", () => {
    const last = run(cycles(3), {}).at(-1);
    assert.equal(last.detected, true);
    assert.equal(last.blocked, false);
  });

  it("does not block a replayed request or the turn after the hint", () => {
    const histories = cycles(3);
    run(histories);
    const [replay, next] = run([histories.at(-1), [...histories.at(-1), { role: "user", content: "continue" }]]);
    assert.equal(replay.blocked, false);
    assert.equal(next.blocked, false);
  });

  it("counts shell cat and str_replace_editor views", () => {
    assert.equal(run(cycles(3, () => call("Bash", { command: "cat src/a.js" }))).at(-1).blocked, true);
    resetCompactionGuard();
    assert.equal(run(cycles(3, () => call("str_replace_editor", { command: "view", path: "a.js" }))).at(-1).blocked, true);
  });

  it("handles providers that reuse tool call ids after compaction", () => {
    assert.equal(run(cycles(3, () => read("a.js", "same", { id: "call_0" }))).at(-1).blocked, true);
  });

  it("ignores reminders appended to read results", () => {
    assert.equal(run(cycles(3, (i) => read("a.js", `same\n<system-reminder>turn ${i}</system-reminder>`))).at(-1).blocked, true);
  });

  it("respects off and a zero threshold", () => {
    assert.equal(run(cycles(5), { compactionGuard: "off" }).some((r) => r.detected), false);
    assert.equal(run(cycles(5), { compactionGuard: "hint", compactionRereadThreshold: 0 }).some((r) => r.detected), false);
  });
});

describe("compaction livelock guard: no false positives", () => {
  beforeEach(resetCompactionGuard);

  const quiet = (histories, meta) => assert.equal(run(histories, HINT, meta).some((r) => r.detected), false);

  it("ignores repeated reads when nothing was compacted", () => {
    const turns = [read(), read(), read(), read()];
    quiet(turns.map((_, i) => full(...turns.slice(0, i + 1))));
  });

  it("ignores first-time reads of different files after compaction", () => {
    quiet(cycles(6, (i) => read(`src/file${i}.js`)));
  });

  it("allows one and two re-reads", () => {
    quiet(cycles(2));
  });

  it("allows sequential read and edit work after compaction", () => {
    const turns = [];
    for (let i = 0; i < 5; i += 1) turns.push(read(), call("Edit", { file_path: "src/a.js", old_string: "1", new_string: "2" }, "ok"));
    quiet([full(), ...turns.map((_, i) => compacted(1, ...turns.slice(0, i + 1)))]);
  });

  it("resets on a mutating shell command or a patch", () => {
    for (const write of [() => call("Bash", { command: "sed -i s/1/2/ src/a.js" }, ""), () => call("apply_patch", { input: "*** patch" }, "ok")]) {
      resetCompactionGuard();
      quiet([...cycles(2), full(), compacted(3, write(), read())]);
    }
  });

  it("does not reset on harmless redirects or todo writes", () => {
    const noise = [call("Bash", { command: "npm test 2>&1 >/dev/null" }, "ok"), call("TodoWrite", { todos: [] }, "ok")];
    const results = run([...cycles(2), full(), compacted(3, ...noise, read())]);
    assert.equal(results.at(-1).detected, true);
  });

  it("treats changed file content as progress", () => {
    quiet(cycles(5, (i) => read("src/a.js", `version ${i}`)));
  });

  it("treats different line ranges as different reads", () => {
    quiet(cycles(5, (i) => call("Read", { file_path: "big.js", offset: i * 100, limit: 100 })));
  });

  it("recognizes Codex shell reads despite changing timings", () => {
    const shell = (command) => (i) => call("shell", { command: ["bash", "-lc", command] }, `Wall time: 0.${i} seconds\nOutput:\nconst a = 1;`);
    for (const command of ["cat src/a.js", "sed -n '1,80p' src/a.js"]) {
      resetCompactionGuard();
      assert.equal(run(cycles(3, shell(command))).at(-1).blocked, true, command);
    }
  });

  const exec = (command) => () => call("exec_command", { cmd: command });

  it("recognizes common single-file shell reads", () => {
    for (const command of ["head -n 50 a.js", "tail -20 a.js", "Get-Content -Path a.js", "Get-Content a.js -TotalCount 40", "cd src && cat a.js", 'type "my file.js"']) {
      resetCompactionGuard();
      assert.equal(run(cycles(3, exec(command))).at(-1).detected, true, command);
    }
  });

  it("leaves pipes, several files and searches alone", () => {
    for (const command of ["cat a.js | grep x", "cat a.js b.js", "cat *.js", "cd src && cat a.js && npm test", "rg -n foo a.js", "tail -f app.log"]) {
      resetCompactionGuard();
      quiet(cycles(3, exec(command)));
    }
  });

  it("rejects a mistyped guard setting", () => {
    const raw = (settings) => ({ ...JSON.parse(fs.readFileSync(new URL("../providers.json.example", import.meta.url), "utf8")), settings });
    assert.throws(() => validateConfig(raw({ historyTruncation: "off", compactionGuard: "hints" })), /compactionGuard/);
    assert.throws(() => validateConfig(raw({ historyTruncation: "off", compactionRereadThreshold: -1 })), /compactionRereadThreshold/);
  });

  it("ignores failed reads", () => {
    quiet(cycles(5, () => read("missing.js", "ENOENT", { is_error: true })));
  });

  it("ignores small subagent or new-chat requests that carry no summary or kept tail", () => {
    const small = () => [system, { role: "user", content: "look around" }, ...read()];
    quiet([full(), small(), full(), small(), full(), small()]);
  });

  it("is not fooled by a marker phrase inside tool output", () => {
    const small = () => [system, { role: "user", content: "look" }, ...read("notes.md", SUMMARY)];
    quiet([full(), small(), full(), small(), full(), small()]);
  });

  it("keeps sessions and subagent prompts separate", () => {
    const [a, b, c] = [cycles(1), cycles(1), cycles(1)];
    quiet(a, { sessionId: "one" });
    quiet(b, { sessionId: "two" });
    quiet(c.map((m) => [{ role: "system", content: "You are a reviewer." }, ...m.slice(1)]), { sessionId: "one" });
  });

  it("ages old reads out of the rolling window", () => {
    const settings = { ...HINT, compactionRereadWindow: 3 };
    const others = () => [read("x.js"), read("y.js"), read("z.js")];
    const histories = [full(), compacted(1, read()), full(), compacted(2, read(), ...others()), full(), compacted(3, read())];
    assert.equal(run(histories, settings).some((r) => r.detected), false);
  });

  it("forgets a session after it has been idle", () => {
    const histories = cycles(3);
    const results = histories.map((m, i) => checkCompactionLivelock(m, HINT, { sessionId: "s", now: i < 4 ? 0 : 60 * 60 * 1000 }));
    assert.equal(results.some((r) => r.detected), false);
  });
});

describe("compaction livelock guard: proxy", () => {
  let home;
  let upstream;
  let proxy;
  let base;
  let hits = 0;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-compaction-"));
    process.env.STINGYROUTE_HOME = home;
    process.env.MOCK_KEY = "mock-secret";
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
    upstream = http.createServer((req, res) => {
      req.resume();
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "u", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: {} }));
    });
    const port = await listen(upstream);
    proxy = createProxyServer({
      settings: { compactionGuard: "hint", loopThreshold: 3, historyTruncation: "off", requestTimeoutMs: 5000 },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"] } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "MOCK_KEY", model: "m", isFree: true, supportsTools: true }],
      runtime: { host: "127.0.0.1", port: 0, maxBodyBytes: 15 * 1024 * 1024, dailyBudgetDefault: 1, shadowBillInputPer1M: 0, shadowBillOutputPer1M: 0 },
    });
    base = `http://127.0.0.1:${await listen(proxy)}`;
  });

  after(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    resetMemoryForTests();
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetCompactionGuard();
    hits = 0;
  });

  const post = (route, body) => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  function anthropic(messages, stream) {
    const out = messages.slice(1).map((m) => {
      if (m.role === "tool") return { role: "user", content: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content }] };
      if (!m.tool_calls) return { role: m.role, content: m.content };
      return { role: "assistant", content: m.tool_calls.map((c) => ({ type: "tool_use", id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments) })) };
    });
    return { model: "auto", max_tokens: 100, stream, system: system.content, metadata: { user_id: `u-${stream}` }, messages: out };
  }

  it("short-circuits without an upstream call and records telemetry", async () => {
    const before = { ...loadState().totals };
    const histories = cycles(3);
    let text = "";
    for (const messages of histories) text = await (await post("/v1/chat/completions", { model: "auto", messages })).text();
    assert.match(text, /Compaction loop detected/);
    assert.equal(hits, histories.length - 1);
    const totals = loadState().totals;
    assert.equal(totals.compactionEvents - (before.compactionEvents || 0), 3);
    assert.equal(totals.compactionLivelocks - (before.compactionLivelocks || 0), 1);
    assert.equal(totals.compactionShortCircuits - (before.compactionShortCircuits || 0), 1);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.totals.compactionLivelocks, totals.compactionLivelocks);
  });

  // The same histories as cycles(), written as Responses input.
  const responses = (messages) => ({
    model: "auto",
    instructions: system.content,
    input: messages.slice(1).flatMap((m) => {
      if (m.role === "tool") return [{ type: "function_call_output", call_id: m.tool_call_id, output: m.content }];
      if (!m.tool_calls) return [{ type: "message", role: m.role, content: [{ type: "input_text", text: m.content }] }];
      return m.tool_calls.map((c) => ({ type: "function_call", call_id: c.id, name: c.function.name, arguments: c.function.arguments }));
    }),
  });

  it("short-circuits routed Responses requests", async () => {
    let text = "";
    for (const messages of cycles(3)) text = await (await post("/v1/responses", responses(messages))).text();
    assert.match(text, /Compaction loop detected/);
    assert.equal(hits, 5);
  });

  for (const stream of [false, true]) {
    it(`short-circuits Anthropic requests (stream: ${stream})`, async () => {
      const histories = cycles(3);
      let res;
      for (const messages of histories) {
        res = await post("/v1/messages", anthropic(messages, stream));
        await (messages === histories.at(-1) ? null : res.text());
      }
      const text = await res.text();
      assert.match(text, /Compaction loop detected/);
      assert.match(res.headers.get("content-type"), stream ? /event-stream/ : /json/);
      assert.equal(hits, histories.length - 1);
    });
  }
});
