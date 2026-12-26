// Synthetic, anonymized agent sessions. No captured traffic: every string is generated here, deterministically.
// A turn is { at (seconds), headers, body (the exact text the client sends), lane, compacted }.

import { OPENAI_MODEL } from "./harness.js";

const BETA = "oauth-2025-04-20,context-1m-2025-08-07";
const MODEL = "claude-sonnet-5-6";
const EPHEMERAL = { type: "ephemeral" };

const lines = (count, make) => Array.from({ length: count }, (_, i) => make(i)).join("\n");

const GUIDE = lines(120, (i) => `Rule ${i + 1}: when editing module ${i % 17}, keep the public interface stable and add a focused test for case ${i}.`);
const ATTRIBUTION = "x-anthropic-billing-header: cc_version=2.1.350; cc_entrypoint=cli;";
const environment = (run) => `# Environment\nWorking directory: /work/repo-${run}\nToday's date: 2026-12-${10 + run}\ngitStatus: ${run} files changed`;

export const TOOLS = [
  { name: "Bash", description: "Run a shell command and return its output.", input_schema: { type: "object", properties: { command: { type: "string" } } } },
  { name: "Read", description: "Read a file from disk.", input_schema: { type: "object", properties: { file_path: { type: "string" } } } },
];

// A stack trace that every failing test run repeats, around lines that differ per run.
const TRACE = lines(18, (i) => `    at handler${i} (/work/repo/src/services/payment-gateway/step-${i}.js:${40 + i}:${7 + i})`);
const testRun = (run) => [
  `> npm test (attempt ${run})`,
  `not ok ${run} - charges the card once`,
  `  expected 1 charge, received ${run + 1}`,
  TRACE,
  `# duration_ms ${1200 + run * 37}`,
].join("\n");

const call = (id, command) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] });
const result = (id, content) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });

// The history after `steps` tool rounds.
function history(prompt, steps, tag) {
  const out = [{ role: "user", content: prompt }];
  for (let step = 1; step <= steps; step += 1) {
    const id = `toolu_bench_${tag}_${step}`;
    out.push(call(id, `npm test -- --attempt ${step}`), result(id, testRun(step)));
  }
  return out;
}

export const claudeHeaders = (session, extra = {}) => ({
  authorization: "Bearer sk-ant-oat01-BENCH-TOKEN",
  "anthropic-beta": BETA,
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
  "x-claude-code-session-id": session,
  ...extra,
});

// Claude Code marks the system prompt and the newest message.
export function claudeBody({ system, messages, model = MODEL, extra = {} }) {
  const marked = messages.map((msg, i) => {
    if (i !== messages.length - 1) return msg;
    const content = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content.slice();
    content[content.length - 1] = { ...content.at(-1), cache_control: EPHEMERAL };
    return { ...msg, content };
  });
  return JSON.stringify({ model, max_tokens: 4096, stream: true, system, tools: TOOLS, messages: marked, ...extra });
}

export const claudeSystem = (run) => [
  { type: "text", text: ATTRIBUTION },
  { type: "text", text: GUIDE, cache_control: EPHEMERAL },
  { type: "text", text: environment(run), cache_control: EPHEMERAL },
];

function claudeSession({ name, session, turns = 6, gap = 20, start = 0, lane = "main", system = claudeSystem(1), prompt = "Fix the double charge.", headers = {} }) {
  return Array.from({ length: turns }, (_, i) => ({
    at: start + i * gap,
    lane: `${name}:${lane}`,
    headers: claudeHeaders(session, headers),
    body: claudeBody({ system, messages: history(prompt, i + 1, `${session}_${lane}`) }),
  }));
}

const safeguardsBody = (session) => {
  // Odd spacing, key order and number formats, so any reserialization shows.
  const messages = JSON.stringify(history("Clean the build folder.", 3, session));
  return `{ "model":"${MODEL}",  "max_tokens": 64.0, "stream": true, "safeguards": [ {"type":"dangerous_tool_use" , "limit":1.50, "big":12345678901234567890} ],\n  "system": ${JSON.stringify(claudeSystem(1))}, "messages": ${messages} }`;
};

export function claudeFixtures() {
  return [
    { name: "main-thread", mode: "claude-sub", turns: claudeSession({ name: "main", session: "bench-main", turns: 8 }) },
    {
      name: "subagent-lanes",
      mode: "claude-sub",
      turns: ["a1", "a2"].flatMap((agent, n) => claudeSession({ name: "sub", session: "bench-sub", lane: agent, turns: 4, start: n * 5, prompt: `Investigate area ${agent}.`, headers: { "x-claude-code-agent-id": agent } })),
    },
    {
      name: "workflow-fan-out",
      mode: "claude-sub",
      turns: [0, 1, 2, 3].flatMap((n) => claudeSession({ name: "wf", session: "bench-wf", lane: `w${n}`, turns: 2, start: 6 + n, system: claudeSystem(n), prompt: `Review shard ${n}.`, headers: { "x-claude-code-agent-id": `w${n}` } })),
    },
    {
      name: "compaction",
      mode: "claude-sub",
      turns: [
        ...claudeSession({ name: "compact", session: "bench-compact", turns: 4 }),
        { at: 100, lane: "compact:summary", headers: claudeHeaders("bench-compact"), body: claudeBody({ system: claudeSystem(1), messages: [...history("Fix the double charge.", 4, "bench-compact_main"), { role: "assistant", content: "Working." }, { role: "user", content: "Summarize the conversation so far." }] }) },
        ...claudeSession({ name: "compact-after", session: "bench-compact", turns: 3, start: 130, prompt: "Summary: the double charge is in the gateway retry. Continue." }),
      ],
    },
    { name: "scheduled-wakes", mode: "claude-sub", turns: claudeSession({ name: "wake", session: "bench-wake", turns: 4, gap: 1800 }) },
    {
      name: "safeguards-passthrough",
      mode: "claude-sub",
      verbatim: true,
      turns: [0, 1].map((i) => ({ at: i * 20, lane: "safe:main", headers: claudeHeaders("bench-safe"), body: safeguardsBody("bench-safe") })),
    },
  ];
}

// API-key traffic through the router, without client cache markers. Sessions share the static prompt and differ in the
// environment tail, which is where a breakpoint between the two pays off.
export function apiAnthropicFixtures() {
  const turns = [0, 1, 2, 3].flatMap((run) => Array.from({ length: 3 }, (_, i) => ({
    at: run * 60 + i * 15,
    lane: `sdk:${run}`,
    headers: { "content-type": "application/json", "x-session-id": `bench-sdk-${run}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      system: [{ type: "text", text: GUIDE }, { type: "text", text: environment(run) }],
      tools: TOOLS,
      messages: history("Fix the double charge.", i + 1, `sdk${run}`),
    }),
  })));
  return [{ name: "api-agent-fleet", mode: "api-anthropic", turns }];
}

export function apiOpenAiFixtures() {
  const turns = Array.from({ length: 8 }, (_, i) => {
    const messages = [{ role: "system", content: GUIDE }, { role: "user", content: "Fix the double charge." }];
    for (let step = 1; step <= i + 1; step += 1) {
      const id = `call_bench_${step}`;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: `npm test -- --attempt ${step}` }) } }] });
      messages.push({ role: "tool", tool_call_id: id, content: testRun(step) });
    }
    return { at: i * 20, lane: "oa:main", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: OPENAI_MODEL, messages }) };
  });
  return [{ name: "openai-chat-agent", mode: "api-openai", turns }];
}

export function codexFixtures() {
  const turns = Array.from({ length: 8 }, (_, i) => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Fix the double charge." }] }];
    for (let step = 1; step <= i + 1; step += 1) {
      const id = `call_bench_${step}`;
      input.push({ type: "function_call", call_id: id, name: "shell", arguments: JSON.stringify({ command: `npm test -- --attempt ${step}` }) });
      input.push({ type: "function_call_output", call_id: id, output: testRun(step) });
    }
    return {
      at: i * 20,
      lane: "codex:main",
      headers: {
        authorization: "Bearer eyJhbGciOiJub25lIn0.eyJiZW5jaCI6MX0.sig",
        "chatgpt-account-id": "bench-account",
        originator: "codex_cli_rs",
        "content-type": "application/json",
        session_id: "bench-codex",
        "x-codex-turn-state": "turn-state-bench",
      },
      body: JSON.stringify({ model: OPENAI_MODEL, stream: true, instructions: GUIDE, prompt_cache_key: "bench-codex", input }),
    };
  });
  return [{ name: "codex-session", mode: "codex-sub", turns }];
}

// Auto-mode requests beyond the one in claudeFixtures. Checked like the rest, and left out of the savings totals so
// those stay comparable between releases.
export function guardFixtures() {
  const beta = `${BETA},dangerous-tool-use-2026-09-03`;
  const repeated = history("Clean the build folder.", 5, "bench-guard");
  const fallback = (steps) => claudeBody({
    system: claudeSystem(1),
    messages: history("Clean the build folder.", steps, "bench-fallback"),
    extra: { metadata: { user_id: JSON.stringify({ fallback_check: 1 }) } },
  });
  return [
    {
      name: "safeguards-api-key",
      mode: "api-anthropic",
      verbatim: true,
      nativeAnthropic: true,
      turns: [0, 1].map((i) => ({
        at: i * 20,
        lane: "safe-api:main",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": beta },
        body: `{ "model":"${MODEL}", "max_tokens":64, "stream":true,  "safeguards":[{"type":"dangerous_tool_use"}], "system":${JSON.stringify(claudeSystem(1))}, "messages":${JSON.stringify(repeated.slice(0, 7 + i * 4))} }`,
      })),
    },
    {
      // Output long enough for every trimmer, filter and dedup step to want it.
      name: "safeguards-long-output",
      mode: "claude-sub",
      verbatim: true,
      onEnv: { STINGYROUTE_ARRIVAL_FILTERS: "1", STINGYROUTE_TTL_APPLY: "1" },
      turns: [0, 1].map((i) => ({
        at: i * 20,
        lane: "safe-long:main",
        headers: claudeHeaders("bench-safe-long", { "anthropic-beta": beta }),
        body: claudeBody({
          system: claudeSystem(1),
          messages: [{ role: "user", content: "Build it." }, ...Array.from({ length: i + 1 }, (_, n) => [
            { role: "assistant", content: [{ type: "tool_use", id: `toolu_long_${n}`, name: "Bash", input: { command: "./gradlew build" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_long_${n}`, content: Array.from({ length: 900 }, (_, k) => `> Task :module${k}:compileJava UP-TO-DATE`).join("\n") }] },
          ]).flat()],
          extra: { safeguards: [{ type: "dangerous_tool_use" }] },
        }),
      })),
    },
    {
      name: "fallback-check",
      mode: "claude-sub",
      verbatim: true,
      turns: [0, 1].map((i) => ({ at: i * 20, lane: "fallback:main", headers: claudeHeaders("bench-fallback", { "anthropic-beta": beta }), body: fallback(3 + i) })),
    },
  ];
}

export const allFixtures = () => [...claudeFixtures(), ...apiAnthropicFixtures(), ...apiOpenAiFixtures(), ...codexFixtures()];
