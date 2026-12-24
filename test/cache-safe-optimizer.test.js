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
