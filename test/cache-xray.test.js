import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests, prefixFingerprint, recordCacheTurn, recordHintTurn, snapshotHealth, subagentStats } from "../src/state.js";
import { DEFAULT_SETTINGS } from "../src/config.js";

const MINUTE = 60 * 1000;
const START = Date.parse("2026-12-25T10:00:00Z");

const first = { role: "user", content: "read the repo" };
const reply = { role: "assistant", content: [{ type: "text", text: "reading" }] };
const next = { role: "user", content: "go on" };
const base = {
  model: "claude-opus-5-6",
  system: [{ type: "text", text: "You are Claude Code." }],
  tools: [{ name: "Read" }],
  messages: [first],
};
const grown = { ...base, messages: [first, reply, next] };

const events = () => snapshotHealth(loadState({ persist: false }), { providers: [] }).cacheBusts;

function turn(body, { at = START, read = 0, write = 0, input = 10, session = "s1", lane = "main", mode = "claude-sub" } = {}) {
  return recordCacheTurn({ session, lane, fingerprint: prefixFingerprint(mode, body), inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write }, at);
}

// A warm turn that wrote 20k, then a second turn that read nothing and wrote it all again.
function bust(second, gapMs = MINUTE, firstBody = base) {
  turn(firstBody, { write: 20000 });
  return turn(second, { at: START + gapMs, write: 21000 });
}

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-xray-"));
  setStatePath(path.join(dir, "state.json"));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetMemoryForTests());

describe("cache bust classification", () => {
  it("ttl_expired: more than 5 minutes on a 5m TTL", () => {
    const event = bust(grown, 6 * MINUTE);
    assert.equal(event.reason, "ttl_expired");
    assert.equal(event.wastedTokens, 20000);
    assert.equal(event.at, new Date(START + 6 * MINUTE).toISOString());
    assert.match(event.conversation, /^s1\/main\/[0-9a-f]{8}$/);
    assert.deepEqual(events(), [event]);
  });

  it("does not call a 6 minute gap expired on a 1h TTL", () => {
    const hour = { ...base, system: [{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral", ttl: "1h" } }] };
    assert.equal(bust({ ...hour, messages: grown.messages }, 6 * MINUTE, hour).reason, "unknown");
    resetMemoryForTests();
    assert.equal(bust({ ...hour, messages: grown.messages }, 61 * MINUTE, hour).reason, "ttl_expired");
  });

  it("tools_changed", () => {
    assert.equal(bust({ ...grown, tools: [{ name: "Read" }, { name: "Bash" }] }).reason, "tools_changed");
  });

  it("system_changed", () => {
    assert.equal(bust({ ...grown, system: [{ type: "text", text: "Other prompt." }] }).reason, "system_changed");
  });

  it("prefix_mutated: an earlier message changed", () => {
    const second = { ...base, messages: [first, { role: "assistant", content: "rewritten" }, next] };
    assert.equal(bust(second, MINUTE, grown).reason, "prefix_mutated");
  });

  it("prefix_mutated: the first message changed", () => {
    const second = { ...base, messages: [{ role: "user", content: "rewritten" }, reply, next] };
    assert.equal(bust(second, MINUTE, grown).reason, "prefix_mutated");
  });

  it("model_changed, ahead of the other causes", () => {
    assert.equal(bust({ ...grown, model: "claude-sonnet-5-6", tools: [] }, 6 * MINUTE).reason, "model_changed");
  });

  it("reports a partial loss hidden behind a cache write spike", () => {
    turn(base, { read: 40000, write: 1000 });
    const event = turn({ ...grown, tools: [] }, { read: 12000, write: 30000 });
    assert.equal(event.reason, "tools_changed");
    assert.equal(event.wastedTokens, 29000);
  });

  it("stays quiet when the cache held, however much new content was written", () => {
    turn(base, { write: 20000 });
    assert.equal(turn(grown, { at: START + MINUTE, read: 20000, write: 90000 }), null);
    assert.equal(turn(grown, { at: START + 2 * MINUTE, read: 108000, write: 0 }), null);
    assert.deepEqual(events(), []);
  });

  it("ignores moved cache_control markers, string content turned into blocks and the billing line", () => {
    const billed = (cch) => ({ type: "text", text: `x-anthropic-billing-header: cch=${cch}` });
    const marked = { role: "user", content: [{ type: "text", text: "read the repo", cache_control: { type: "ephemeral" } }] };
    const a = prefixFingerprint("claude-sub", { ...base, system: [billed("a"), ...base.system], messages: [marked] });
    const b = prefixFingerprint("claude-sub", { ...base, system: [billed("b"), ...base.system] });
    assert.deepEqual(a, b);
  });

  it("keeps subagents, sessions and separate conversations apart", () => {
    turn(base, { write: 20000 });
    const other = { ...base, model: "claude-haiku-5-5", tools: [], messages: [{ role: "user", content: "find the tests" }] };
    assert.equal(turn(other, { write: 3000 }), null);
    assert.equal(turn(grown, { lane: "Explore", write: 3000 }), null);
    assert.equal(turn(grown, { session: "s2", write: 3000 }), null);
    assert.equal(turn(grown, { read: 20000, write: 500 }), null);
  });

  it("does not take a response without usage as a bust", () => {
    turn(base, { write: 20000 });
    assert.equal(turn(grown, { input: 0 }), null);
    assert.equal(turn(grown, { read: 20000 }), null);
  });

  it("gives Codex prompts 10 minutes before calling them expired", () => {
    const body = { model: "gpt-6", instructions: "i", tools: [], input: [{ role: "user", content: "hi" }] };
    const at = (minutes) => ({ mode: "codex-sub", at: START + minutes * MINUTE, input: 9000 });
    turn(body, { ...at(0), read: 8000 });
    assert.equal(turn(body, at(6)).reason, "unknown");
    turn(body, { ...at(7), read: 8000 });
    assert.equal(turn(body, at(18)).reason, "ttl_expired");
  });

  it("keeps only the last 50 events, newest first, and none of it on disk", () => {
    for (let i = 0; i < 60; i += 1) {
      turn(base, { session: `n${i}`, write: 20000, at: START + i });
      turn(grown, { session: `n${i}`, write: 21000, at: START + i });
    }
    assert.equal(events().length, 50);
    assert.match(events()[0].conversation, /^n59\//);
    loadState({ persist: false });
    flushStateSync();
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "state.json"), "utf8"), /cacheBusts|subagents/);
  });
});

describe("prompt-id grouping", () => {
  it("groups turns by prompt id and by agent type", () => {
    recordHintTurn({ promptId: "p1", requestClass: "main" }, { tokens: 100 });
    recordHintTurn({ promptId: "p1", requestClass: "subagent", agentType: "Explore" }, { tokens: 40, offloaded: true });
    recordHintTurn({ promptId: "p1", requestClass: "subagent", agentType: "Explore" }, { tokens: 60 });
    recordHintTurn({ promptId: "p2", requestClass: "subagent", agentType: "Plan" }, { tokens: 7 });
    recordHintTurn({ promptId: "p2", requestClass: "auxiliary" }, { tokens: 3, offloaded: true });
    const { byType, prompts } = subagentStats();
    assert.deepEqual(byType, [
      { type: "main", requests: 1, tokens: 100, offloaded: 0 },
      { type: "Explore", requests: 2, tokens: 100, offloaded: 1 },
      { type: "Plan", requests: 1, tokens: 7, offloaded: 0 },
      { type: "auxiliary", requests: 1, tokens: 3, offloaded: 1 },
    ]);
    assert.deepEqual(prompts.map((p) => [p.promptId, p.requests, p.tokens, p.offloaded]), [["p2", 2, 10, 1], ["p1", 3, 200, 1]]);
    assert.deepEqual(prompts[1].byType.map((row) => row.type), ["main", "Explore"]);
  });

  it("skips turns without hint headers and bounds what it keeps", () => {
    recordHintTurn({}, { tokens: 100 });
    assert.deepEqual(subagentStats(), { byType: [], prompts: [] });
    for (let i = 0; i < 80; i += 1) recordHintTurn({ promptId: `p${i}`, agentType: `agent${i}` }, { tokens: 1 });
    const { byType, prompts } = subagentStats();
    assert.equal(prompts.length, 50);
    assert.equal(prompts[0].promptId, "p79");
    assert.equal(byType.length, 21);
    assert.equal(byType.at(-1).type, "other");
    assert.equal(byType.at(-1).requests, 60);
  });
});

describe("through the proxy", () => {
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };

  it("records busts and hint groups for Claude subscription turns and serves them on /api/stats", async (t) => {
    t.mock.method(console, "log", () => {});
    const usages = [{ input_tokens: 5, cache_creation_input_tokens: 20000, output_tokens: 5 }, { input_tokens: 5, cache_creation_input_tokens: 21000, output_tokens: 5 }];
    const upstream = http.createServer((req, res) => {
      req.resume().on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "message", content: [], usage: usages.shift() }));
      });
    });
    const upstreamPort = await listen(upstream);
    const proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { claude: true } },
      profiles: {},
      providers: [],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, dailyBudgetDefault: 1, blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}` },
    });
    const port = await listen(proxy);
    try {
      for (const body of [base, { ...grown, tools: [] }]) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: "POST",
          headers: {
            authorization: "Bearer sk-ant-oat01-test",
            "anthropic-beta": "oauth-2025-04-20",
            "content-type": "application/json",
            "x-claude-code-prompt-id": "prompt-1",
            "x-claude-code-agent-type": "Explore",
          },
          body: JSON.stringify({ ...body, metadata: { user_id: JSON.stringify({ session_id: "abcdef12-0000" }) } }),
        });
        assert.equal(res.status, 200);
        await res.text();
      }
      const stats = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
      assert.equal(stats.cacheBusts.length, 1);
      assert.equal(stats.cacheBusts[0].reason, "tools_changed");
      assert.match(stats.cacheBusts[0].conversation, /^abcdef12\/Explore\//);
      assert.deepEqual(stats.subagents.byType, [{ type: "Explore", requests: 2, tokens: 41020, offloaded: 0 }]);
      assert.equal(stats.subagents.prompts[0].promptId, "prompt-1");
    } finally {
      await close(proxy);
      await close(upstream);
    }
  });
});
