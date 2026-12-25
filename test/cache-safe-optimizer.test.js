import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findLastCacheBreakpointIndex,
  hasExplicitCaching,
  isCacheSafe,
  optimizeNativeAnthropicTrailing,
  optimizeNativeResponsesTrailing,
  optimizeRequest,
  optimizeRequestAsync,
} from "../src/optimizer.js";
import { DEFAULT_SETTINGS, validateConfig } from "../src/config.js";

const settings = { ...DEFAULT_SETTINGS, singleToolMaxChars: 200, olderToolMaxChars: 50 };
const profile = { compression: "aggressive", outputStyle: "terse" };
const paid = { id: "p", dialect: "anthropic", isFree: false, explicitCacheControl: true, model: "claude" };
const bytes = (value) => JSON.stringify(value);
const big = (tag) => `${tag} ${"x".repeat(600)}`;

let blobDir;
const runtime = () => ({ blobSpilloverDir: blobDir, observePrefix: false });

before(() => {
  blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cachesafe-"));
});
after(() => fs.rmSync(blobDir, { recursive: true, force: true }));

const call = (id, name = "bash") => ({ role: "assistant", content: "<think>plan</think>ok", reasoning_content: "why", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
const result = (id, content) => ({ role: "tool", tool_call_id: id, content });

function chatRequest() {
  return {
    tools: [
      { type: "function", function: { name: "zeta", description: "d".repeat(400), parameters: { type: "object", title: "Z", properties: { b: { type: "string" }, a: { type: "string" } } } } },
      { type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } },
    ],
    messages: [
      { role: "system", content: `Current time: 12:00\n${"A repeated system paragraph that is long enough to be deduplicated by the optimizer pass.".repeat(2)}` },
      { role: "user", content: "go" },
      call("c1"),
      result("c1", big("first")),
      { role: "user", content: [{ type: "text", text: "continue", cache_control: { type: "ephemeral" } }] },
      call("c2"),
      result("c2", big("second")),
      call("c3"),
      result("c3", big("first")),
    ],
  };
}

describe("cache-safe detection", () => {
  it("finds the last breakpoint, including nested and Responses marks", () => {
    assert.equal(findLastCacheBreakpointIndex([{ role: "user", content: "a" }]), -1);
    assert.equal(findLastCacheBreakpointIndex([{ cache_control: {} }, { content: "b" }]), 0);
    assert.equal(findLastCacheBreakpointIndex([{}, { content: [{ type: "tool_result", content: [{ text: "t", cache_control: {} }] }] }]), 1);
    assert.equal(findLastCacheBreakpointIndex([{ content: [{ prompt_cache_breakpoint: { mode: "explicit" } }] }, {}]), 0);
    assert.equal(hasExplicitCaching({ prompt_cache_key: "k" }, {}), true);
    assert.equal(hasExplicitCaching({ messages: [] }, {}), false);
  });

  it("honors the mode, leaves free tiers compacting, and cannot be turned off for passthrough", () => {
    const marked = { cache_control: { type: "ephemeral" } };
    assert.equal(isCacheSafe({}, paid, {}), true);
    assert.equal(isCacheSafe(marked, { isFree: true }, {}), false);
    assert.equal(isCacheSafe({}, { isFree: true, cacheSafe: true }, {}), true);
    assert.equal(isCacheSafe({}, { isFree: true }, { cacheSafeMode: "always" }), true);
    assert.equal(isCacheSafe(marked, paid, { cacheSafeMode: "off" }), false);
    assert.equal(isCacheSafe({}, {}, { cacheSafeMode: "off" }, { cacheSafe: true }), true);
  });

  it("validates settings.cacheSafeMode", () => {
    const raw = (mode) => ({ settings: { cacheSafeMode: mode }, profiles: { auto: { waterfall: ["a"] } }, providers: [{ id: "a", dialect: "openai", baseUrl: "http://x", model: "m", isFree: true }] });
    assert.equal(validateConfig(raw(undefined)).settings.cacheSafeMode, "auto");
    assert.throws(() => validateConfig(raw("sometimes")), /cacheSafeMode/);
  });
});

describe("optimizeRequest in cache-safe mode", () => {
  it("keeps tools, system, thinking, and the cached prefix byte-identical", () => {
    const input = chatRequest();
    const out = optimizeRequest(input, paid, settings, profile, runtime());
    assert.equal(out.cacheSafe, true);
    assert.equal(bytes(out.body.tools), bytes(input.tools));
    assert.equal(bytes(out.body.messages.slice(0, 5)), bytes(input.messages.slice(0, 5)));
    for (const index of [5, 7]) assert.equal(bytes(out.body.messages[index]), bytes(input.messages[index]));
    assert.equal(out.body.messages.length, input.messages.length);
    assert.equal(out.cacheControlAttached, false);
  });

  it("trims trailing tool output deterministically, with the same blob ids", async () => {
    const first = optimizeRequest(chatRequest(), paid, settings, profile, runtime());
    const second = await optimizeRequestAsync(chatRequest(), paid, settings, profile, runtime());
    assert.equal(bytes(first.body), bytes(second.body));
    assert.match(first.body.messages[6].content, /blob:[0-9a-f]{16}/);
    assert.ok(first.body.messages[6].content.length < 400);
  });

  it("keeps an automatically cached history stable as turns are appended", () => {
    const turn = { cache_control: { type: "ephemeral" }, messages: chatRequest().messages.map((m) => (m.role === "user" ? { role: "user", content: "go" } : m)) };
    const longer = { ...turn, messages: [...turn.messages, call("c4"), result("c4", big("second")), call("c5"), result("c5", "done")] };
    const a = optimizeRequest(turn, paid, settings, profile, runtime());
    const b = optimizeRequest(longer, paid, settings, profile, runtime());
    assert.equal(bytes(b.body.messages.slice(0, a.body.messages.length)), bytes(a.body.messages));
    assert.equal(bytes(b.body.cache_control), bytes(turn.cache_control));
  });

  it("does not send cache marks to a provider that cannot take them", () => {
    const out = optimizeRequest(chatRequest(), { isFree: false, dialect: "openai", explicitCacheControl: false }, settings, profile, runtime());
    assert.ok(!bytes(out.body.messages).includes("cache_control"));
  });
});

describe("optimizeNativeAnthropicTrailing", () => {
  const noisy = `\x1b[31m${"ERROR boom\n".repeat(50)}`;
  const use = (id, name) => ({ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "tool_use", id, name, input: {} }] });
  const done = (id, content, extra = {}) => ({ type: "tool_result", tool_use_id: id, content, ...extra });
  const request = () => ({
    system: [{ type: "text", text: "x-anthropic-billing-header: cc" }, { type: "text", text: "rules", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    metadata: { user_id: "u-1" },
    output_config: { effort: "high" },
    thinking: { type: "adaptive" },
    messages: [
      use("t1", "Bash"),
      { role: "user", content: [done("t1", noisy, { cache_control: { type: "ephemeral" } })] },
      use("t2", "Bash"),
      { role: "user", content: [done("t2", noisy, { is_error: true }), done("t3", [{ type: "text", text: big("log") }])] },
    ],
  });

  it("trims every tool result, including ones at or before a breakpoint", () => {
    const input = request();
    const snapshot = bytes(input);
    const out = optimizeNativeAnthropicTrailing(input, settings, runtime());
    assert.equal(bytes(input), snapshot);
    for (const key of ["system", "tools", "metadata", "output_config", "thinking"]) assert.equal(bytes(out.body[key]), bytes(input[key]));
    for (const index of [0, 2]) assert.equal(bytes(out.body.messages[index]), bytes(input.messages[index]));
    const marked = out.body.messages[1].content[0];
    assert.match(marked.content, /repeated 50 times/);
    assert.equal(bytes(marked.cache_control), bytes(input.messages[1].content[0].cache_control));
    const [noise, long] = out.body.messages[3].content;
    assert.equal(noise.tool_use_id, "t2");
    assert.equal(noise.is_error, true);
    assert.match(noise.content, /repeated 50 times/);
    assert.match(long.content[0].text, /blob:[0-9a-f]{16}/);
    assert.ok(out.tokensStripped > 0);
    assert.equal(bytes(out), bytes(optimizeNativeAnthropicTrailing(request(), settings, runtime())));
  });

  it("keeps top-level cache_control, leaves file reads exact, and honors compression off", () => {
    const input = { cache_control: { type: "ephemeral" }, messages: [use("r", "Read"), { role: "user", content: [done("r", "a  \n\n\n\nb")] }] };
    assert.equal(optimizeNativeAnthropicTrailing(input, settings, runtime()).body, input);
    const off = request();
    assert.equal(optimizeNativeAnthropicTrailing(off, settings, { ...runtime(), compression: "off" }).body, off);
  });
});

describe("optimizeNativeResponsesTrailing", () => {
  const output = (call_id) => ({ type: "function_call_output", id: `fc_${call_id}`, call_id, output: big(call_id) });
  const request = (extra = []) => ({
    instructions: "be careful",
    tools: [{ type: "function", name: "shell" }],
    reasoning: { effort: "high" },
    prompt_cache_options: { mode: "explicit", ttl: "30m" },
    prompt_cache_key: "key",
    prompt_cache_retention: "24h",
    store: false,
    previous_response_id: "resp_1",
    input: [
      output("old"),
      { role: "user", content: [{ type: "input_text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } }] },
      { type: "function_call", call_id: "new", name: "shell", arguments: "{}" },
      output("new"),
      ...extra,
    ],
  });

  it("trims every tool output and preserves every other field and item", () => {
    const input = request([{ role: "user", content: "next" }]);
    const out = optimizeNativeResponsesTrailing(input, settings, runtime());
    for (const key of Object.keys(input).filter((k) => k !== "input")) assert.equal(bytes(out.body[key]), bytes(input[key]));
    for (const index of [1, 2, 4]) assert.equal(bytes(out.body.input[index]), bytes(input.input[index]));
    for (const index of [0, 3]) {
      assert.equal(out.body.input[index].call_id, input.input[index].call_id);
      assert.equal(out.body.input[index].id, input.input[index].id);
      assert.match(out.body.input[index].output, /blob:[0-9a-f]{16}/);
    }
  });
});

describe("native trimmers across turns", () => {
  const noisy = (tag) => `${"ERROR boom\n".repeat(50)}${big(tag)}`;

  it("keeps turn T byte-identical inside turn T+1 while Claude Code moves its breakpoint", () => {
    // The client resends the original outputs and marks only the newest block.
    const history = (turns) => {
      const messages = [{ role: "user", content: [{ type: "text", text: "go  \n\n\n\nnow" }] }];
      for (let i = 1; i <= turns; i += 1) {
        const mark = i === turns ? { cache_control: { type: "ephemeral" } } : {};
        messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: {} }] });
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: noisy(`turn${i}`), ...mark }] });
      }
      return { system: "rules", messages };
    };
    // Breakpoint markers move between turns and are not part of the cached content.
    const content = (messages) => JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value));
    let previous;
    for (let turn = 1; turn <= 4; turn += 1) {
      const out = optimizeNativeAnthropicTrailing(history(turn), settings, runtime());
      assert.ok(out.tokensStripped > 0);
      if (previous) assert.equal(content(out.body.messages.slice(0, previous.length)), content(previous));
      previous = out.body.messages;
    }
  });

  it("keeps turn T byte-identical inside turn T+1 when Codex replays history without breakpoints", () => {
    const history = (turns) => {
      const input = [{ role: "user", content: [{ type: "input_text", text: "go" }] }];
      for (let i = 1; i <= turns; i += 1) {
        const custom = i % 2 === 0;
        input.push({ type: custom ? "custom_tool_call" : "function_call", call_id: `c${i}`, name: "shell" });
        input.push({ type: custom ? "custom_tool_call_output" : "function_call_output", call_id: `c${i}`, output: noisy(`turn${i}`) });
      }
      return { input };
    };
    let previous;
    for (let turn = 1; turn <= 4; turn += 1) {
      const out = optimizeNativeResponsesTrailing(history(turn), settings, runtime());
      assert.ok(out.tokensStripped > 0);
      if (previous) assert.equal(bytes(out.body.input.slice(0, previous.length)), bytes(previous));
      previous = out.body.input;
    }
  });
});

describe("content-aware native trimming", () => {
  const roomy = { ...DEFAULT_SETTINGS };
  const anthropic = (name, text, earlier = 0, options = {}) => {
    const messages = [];
    for (let i = 0; i < earlier; i += 1) messages.push({ role: "user", content: `turn ${i}` }, { role: "assistant", content: "ok" });
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t", name, input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: text }] });
    const out = optimizeNativeAnthropicTrailing({ messages }, options.settings || roomy, { ...runtime(), ...options.runtime });
    return out.body.messages.at(-1).content[0].content;
  };
  const responses = (name, text, earlier = 0) => {
    const input = [];
    for (let i = 0; i < earlier; i += 1) input.push({ role: "user", content: `turn ${i}` });
    input.push({ type: "function_call", call_id: "t", name }, { type: "function_call_output", call_id: "t", output: text });
    return optimizeNativeResponsesTrailing({ input }, roomy, runtime()).body.input.at(-1).output;
  };
  const lines = (count, make) => Array.from({ length: count }, (_, i) => make(i));

  const failure = [
    "✖ rejects bad input (2ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  + actual - expected",
    "  + 1",
    "  - 2",
    "      at TestContext.<anonymous> (file:///repo/test/a.test.js:10:5)",
  ];
  const testLog = [
    ...lines(40, (i) => `  ✔ handles passing case number ${i} (1ms)`),
    ...failure,
    ...lines(4, (i) => `  ✓ short run ${i}`),
    "✖ suite (9ms)",
    ...lines(20, (i) => `ok ${i + 1} - tap case ${i}`),
    "not ok 21 - tap failure",
    "ℹ tests 65",
    "ℹ fail 2",
  ].join("\n");

  it("collapses runs of passing tests and keeps failures, short runs, and the summary", () => {
    const out = anthropic("Bash", testLog);
    assert.ok(out.includes("[... 40 passing test lines omitted ...]"));
    assert.ok(out.includes("[... 20 passing test lines omitted ...]"));
    for (const line of [...failure, "  ✓ short run 3", "✖ suite (9ms)", "not ok 21 - tap failure", "ℹ tests 65", "ℹ fail 2"]) {
      assert.ok(out.split("\n").includes(line), line);
    }
    assert.ok(!out.includes("passing case number"));
  });

  it("recognizes pytest, cargo, and go output without dropping package summaries", () => {
    const summaries = lines(8, (i) => `ok  \tgithub.com/x/pkg${i}\t0.21s`);
    const log = [
      ...lines(10, (i) => `tests/test_a.py::test_${i} PASSED                 [ ${i}%]`),
      "tests/test_a.py::test_bad FAILED",
      ...lines(10, (i) => `test math::adds_${i} ... ok`),
      "test math::breaks ... FAILED",
      ...lines(10, (i) => `--- PASS: TestThing${i} (0.00s)`),
      "--- FAIL: TestBroken (0.00s)",
      ...summaries,
      "x".repeat(600),
    ].join("\n");
    const out = anthropic("Bash", log);
    assert.equal(out.match(/\[\.\.\. 10 passing test lines omitted \.\.\.\]/g).length, 3);
    for (const line of ["tests/test_a.py::test_bad FAILED", "test math::breaks ... FAILED", "--- FAIL: TestBroken (0.00s)", ...summaries]) {
      assert.ok(out.includes(line), line);
    }
  });

  it("resolves progress frames and collapses build noise but keeps warnings, errors, and results", () => {
    const log = [
      `${lines(30, (i) => `${i}% [${"=".repeat(i)}]`).join("\r")}\r100% done\r`,
      ...lines(30, (i) => `   Compiling crate_${i} v1.0.${i}`),
      "warning: unused variable `x`",
      ...lines(10, (i) => `Downloading pkg-${i}.tar.gz (12 kB)`),
      "ERROR: Could not find a version that satisfies the requirement nope",
      "    Finished dev [unoptimized] target(s) in 3.2s",
    ].join("\n");
    const out = anthropic("Bash", log.padEnd(1600, "."));
    assert.ok(out.startsWith("100% done"));
    assert.ok(out.includes("[... 30 build/install lines omitted ...]"));
    assert.ok(out.includes("[... 10 build/install lines omitted ...]"));
    for (const line of ["warning: unused variable `x`", "ERROR: Could not find a version", "Finished dev"]) assert.ok(out.includes(line), line);
  });

  const rows = lines(60, (i) => ({ id: i, name: `item-${i}`, detail: "d".repeat(60), status: "ok" }));
  rows[20] = { id: 20, status: "failed" };
  rows[40] = { id: 40, error: "boom" };
  const json = JSON.stringify(rows, null, 2);

  it("samples a large JSON array into valid JSON that keeps the problem items", () => {
    const out = anthropic("mcp__api__list", json);
    const parsed = JSON.parse(out);
    assert.deepEqual(parsed, [rows[0], rows[1], rows[2], { _omitted: 17 }, rows[20], { _omitted: 19 }, rows[40], { _omitted: 17 }, rows[58], rows[59]]);
    assert.ok(out.length <= json.length * 0.7);
  });

  it("leaves arrays alone when they are not worth sampling or not safe to rewrite", () => {
    const allBad = JSON.stringify(rows.map((row) => ({ ...row, error: "x" })));
    const unsafe = json.replace('"id": 5,', '"id": 12345678901234567890,');
    for (const text of [allBad, unsafe, `${json} trailing`]) assert.equal(anthropic("mcp__api__list", text), text);
  });

  it("never changes file reads or diffs", () => {
    const diff = `\x1b[1mdiff --git a/t b/t\x1b[0m\n@@ -1,40 +1,40 @@\n${testLog}  \n\n\n\n`;
    for (const text of [testLog, json]) assert.equal(anthropic("Read", text), text);
    assert.equal(anthropic("Bash", diff), diff);
    assert.equal(responses("shell", diff), diff);
  });

  it("returns the same bytes wherever the output sits, on both protocols", () => {
    for (const [name, text] of [["Bash", testLog], ["mcp__api__list", json]]) {
      const first = anthropic(name, text);
      assert.notEqual(first, text);
      for (const earlier of [1, 2]) assert.equal(anthropic(name, text, earlier), first);
      assert.equal(responses(name, text), first);
      assert.equal(responses(name, text, 3), first);
    }
  });

  it("never samples JSON printed by a shell or code runner, which may be a file", () => {
    for (const name of ["Bash", "shell", "shell_command", "exec_command", "container.exec", "local_shell", "write_stdin", "PowerShell", "mcp__box__run_command", "python"]) {
      assert.equal(anthropic(name, json), json, name);
      assert.equal(responses(name, json), json, name);
    }
  });

  it("leaves a file printed through the shell alone, but still trims logs and command output", () => {
    const viaClaude = (command) => optimizeNativeAnthropicTrailing({ messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: testLog }] },
    ] }, roomy, runtime()).body.messages[1].content[0].content;
    const viaCodex = (name, args) => optimizeNativeResponsesTrailing({ input: [
      { type: "function_call", call_id: "t", name, arguments: JSON.stringify(args) },
      { type: "function_call_output", call_id: "t", output: testLog },
    ] }, roomy, runtime()).body.input[1].output;
    assert.equal(viaClaude("cat test/fixtures/run.tap"), testLog);
    assert.equal(viaCodex("shell", { command: ["bash", "-lc", "sed -n '1,200p' docs/a.md"] }), testLog);
    assert.equal(viaCodex("shell_command", { command: "Get-Content docs/a.md" }), testLog);
    assert.equal(viaCodex("exec_command", { cmd: "cat docs/a.md" }), testLog);
    for (const command of ["npm test", "cat build.log"]) assert.ok(viaClaude(command).includes("omitted"), command);
  });

  it("handles long carriage return runs in linear time", () => {
    const text = `${"\r".repeat(200_000)}x`;
    const started = performance.now();
    anthropic("Bash", text);
    assert.ok(performance.now() - started < 2000);
  });

  it("skips small output, unnamed tools, and compression off", () => {
    const small = lines(10, (i) => `✔ t${i}`).join("\n");
    assert.equal(anthropic("Bash", small), small);
    assert.equal(anthropic("", testLog), testLog);
    assert.equal(anthropic("Bash", testLog, 0, { runtime: { compression: "off" } }), testLog);
  });

  it("never returns an empty or longer output", () => {
    for (const text of ["\x1b[0m", "INFO a\nINFO a\nINFO a", " \n".repeat(1000)]) {
      const out = anthropic("Bash", text);
      assert.ok(out.length > 0 && out.length <= text.length);
    }
    const nearCap = "y".repeat(210);
    assert.equal(anthropic("Bash", nearCap, 0, { settings: { singleToolMaxChars: 200 } }), nearCap);
  });
});
