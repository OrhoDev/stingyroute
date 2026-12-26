// Workload J: session-pinned key pools, the system-prompt breakpoint and cross-output line dedup.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CREDENTIAL_COOLDOWN_MS, leaseCredential, poolSizes, resetCredentialPools, sessionKeyFor, warmWindowMs, isPooled } from "../src/credential-pool.js";
import { countBreakpoints, resetSystemSplit, splitSystemCache } from "../src/system-split.js";
import { dedupToolLines, lineDedupAllowed, resetLineDedup } from "../src/line-dedup.js";
import { apiKeysFor, mergeEditableConfig, resolveApiKey, sanitizeConfig, validateConfig, DEFAULT_SETTINGS } from "../src/config.js";
import { createProxyServer } from "../src/server.js";
import { setStatePath, flushStateSync } from "../src/state.js";
import { benchConfig, fakeUpstream, replay, resetAll, send, prefixBreaks } from "../bench/harness.js";
import { claudeFixtures, codexFixtures } from "../bench/fixtures.js";

const KEYS = { POOL_A: "key-aaaaaaaa", POOL_B: "key-bbbbbbbb", POOL_C: "key-cccccccc" };
const provider = { id: "claude", dialect: "anthropic", apiKeyEnv: "POOL_A", apiKeyEnvs: ["POOL_B", "POOL_C"] };

const setKeys = () => Object.assign(process.env, KEYS);
const clearKeys = () => Object.keys(KEYS).forEach((name) => delete process.env[name]);

describe("credential pool", () => {
  let now;
  const lease = (session, warmMs = 300_000) => leaseCredential(provider, session, { warmMs, now: () => now });
  beforeEach(() => {
    setKeys();
    resetCredentialPools();
    now = 1_000_000;
  });
  afterEach(clearKeys);

  it("is off for a single key", () => {
    assert.equal(leaseCredential({ id: "x", apiKeyEnv: "POOL_A" }, "s"), null);
    delete process.env.POOL_B;
    delete process.env.POOL_C;
    assert.equal(isPooled(provider), false);
  });

  it("pins a session and spreads new sessions over the keys", () => {
    const first = lease("s1").env;
    for (let i = 0; i < 5; i += 1) assert.equal(lease("s1").env, first);
    assert.equal(new Set(Array.from({ length: 60 }, (_, i) => lease(`n${i}`).env)).size, 3);
    resetCredentialPools();
    assert.equal(lease("s1").env, first, "a restart picks the same key");
  });

  it("never moves a warm session, even while its key cools", () => {
    const one = lease("s1");
    one.report(200);
    lease("s1").report(429);
    const warm = lease("s1");
    assert.equal(warm.env, one.env);
    assert.equal(warm.warm, true);
    assert.equal(warm.rotate(), false);
    assert.equal(warm.holds(429), true);
    assert.equal(warm.holds(400), false);
  });

  it("moves a cold session off a cooling key and keeps new sessions off it", () => {
    const one = lease("s1", 30_000);
    one.report(200);
    now += 31_000;
    lease("s1").report(500);
    assert.notEqual(lease("s1").env, one.env);
    for (let i = 0; i < 30; i += 1) assert.notEqual(lease(`new${i}`).env, one.env);
    now += CREDENTIAL_COOLDOWN_MS + 1;
    assert.ok(Array.from({ length: 30 }, (_, i) => lease(`later${i}`).env).includes(one.env));
  });

  it("keeps a cold session on a healthy key", () => {
    const one = lease("s1", 1000);
    one.report(200);
    now += 3_600_000;
    assert.equal(lease("s1").env, one.env);
  });

  it("cools on 401, 403, 429 and 5xx only", () => {
    for (const [status, cooled] of [[401, 1], [403, 1], [429, 1], [500, 1], [529, 1], [400, 0], [404, 0]]) {
      resetCredentialPools();
      lease("s").report(status);
      assert.equal(poolSizes().cooling, cooled, String(status));
    }
  });

  it("reports exhaustion only to sessions without a warm cache", () => {
    const warm = lease("warm");
    warm.report(200);
    for (let i = 0; i < 40; i += 1) lease(`n${i}`).report(429);
    assert.equal(poolSizes().cooling, 3);
    assert.equal(lease("fresh").exhausted, true);
    assert.equal(lease("warm").exhausted, false);
  });

  it("bounds the pin store", () => {
    for (let i = 0; i < 2500; i += 1) lease(`s${i}`);
    assert.equal(poolSizes().pins, 2000);
  });

  it("names the session, not the subagent, and sizes the warm window", () => {
    assert.equal(sessionKeyFor({}, { "x-claude-code-session-id": "abc", "x-claude-code-agent-id": "sub" }, "f"), "abc");
    assert.equal(sessionKeyFor({ prompt_cache_key: "k" }, {}, "f"), "k");
    assert.equal(sessionKeyFor({}, {}, "f"), "f");
    assert.equal(warmWindowMs({ dialect: "anthropic" }, {}, {}), 300_000);
    assert.equal(warmWindowMs({ dialect: "anthropic" }, { system: [{ cache_control: { ttl: "1h" } }] }, {}), 3_600_000);
    assert.ok(warmWindowMs({ dialect: "openai" }, {}, {}) >= 30 * 60_000);
  });

  it("validates, saves and hides pool keys", () => {
    const raw = (apiKeyEnvs) => ({ profiles: { auto: { waterfall: ["a"], dailyBudgetUsd: 1 } }, providers: [{ id: "a", dialect: "openai", baseUrl: "http://example.test", model: "m", isFree: true, apiKeyEnv: "POOL_A", apiKeyEnvs }] });
    assert.throws(() => validateConfig(raw("POOL_B")), /apiKeyEnvs/);
    assert.throws(() => validateConfig(raw(["not a name"])), /apiKeyEnvs/);
    assert.throws(() => validateConfig(raw(["PROXY_API_KEY"])), /apiKeyEnvs/);
    const config = { ...validateConfig(raw(["POOL_B"])), runtime: {} };
    assert.deepEqual(apiKeysFor(config.providers[0]), [KEYS.POOL_A, KEYS.POOL_B]);
    delete process.env.POOL_A;
    assert.equal(resolveApiKey(config.providers[0]), KEYS.POOL_B);
    const shown = sanitizeConfig(config);
    assert.deepEqual(shown.providers[0].apiKeyEnvs, ["POOL_B"]);
    assert.doesNotMatch(JSON.stringify(shown), /key-bbbb/);
    assert.deepEqual(mergeEditableConfig(config, { providers: shown.providers }).providers[0].apiKeyEnvs, ["POOL_B"]);
  });
});

const STATIC = "Keep the public interface stable and add a focused test. ".repeat(100);
const marker = { type: "ephemeral" };
const request = (system, extra = {}) => ({ model: "claude-sonnet-5-6", system, messages: [{ role: "user", content: "hi" }], ...extra });
const attribution = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.350;" };
const dynamic = (day) => ({ type: "text", text: `# Environment\nToday's date: 2026-12-${day}` });

describe("system prompt split caching", () => {
  beforeEach(resetSystemSplit);

  it("marks the last static block and keeps the attribution block first", () => {
    const body = request([attribution, { type: "text", text: STATIC }, dynamic(10)]);
    const out = splitSystemCache(body, { key: "a" });
    assert.deepEqual(out.system[0], attribution);
    assert.deepEqual(out.system[1].cache_control, marker);
    assert.equal(out.system[2], body.system[2]);
    assert.equal(body.system[1].cache_control, undefined, "the input is not mutated");
  });

  it("splits one string without changing its text, the same way on every turn", () => {
    const first = splitSystemCache(request(`${STATIC}\n# Environment\ncwd: /a`), { key: "a" });
    assert.equal(first.system.length, 2);
    assert.equal(first.system.map((block) => block.text).join(""), `${STATIC}\n# Environment\ncwd: /a`);
    const later = splitSystemCache(request(`${STATIC}\n# Environment\ncwd: /b\nmore`), { key: "a" });
    assert.deepEqual(later.system[0], first.system[0]);
  });

  it("counts every marker the client set and stays within four", () => {
    const marked = { type: "text", text: "x", cache_control: marker };
    const body = request([{ type: "text", text: STATIC }, dynamic(1)], {
      tools: [{ name: "t", cache_control: marker }],
      messages: [{ role: "user", content: [marked, { type: "tool_result", content: [marked] }] }],
    });
    assert.equal(countBreakpoints(body), 3);
    assert.equal(countBreakpoints(splitSystemCache(body, { key: "a" })), 4);
    const full = { ...body, cache_control: marker };
    assert.equal(splitSystemCache(full, { key: "b" }), full);
  });

  it("uses a 1h marker when a later one is 1h", () => {
    const body = request([{ type: "text", text: STATIC }, { ...dynamic(1), cache_control: { type: "ephemeral", ttl: "1h" } }]);
    assert.equal(splitSystemCache(body, { key: "a" }).system[0].cache_control.ttl, "1h");
  });

  it("leaves short, volatile, already marked and unsplittable prompts alone", () => {
    for (const system of ["short", `Today's date: 2026-12-26\n${STATIC}`, [{ type: "text", text: STATIC, cache_control: marker }]]) {
      const body = request(system);
      assert.equal(splitSystemCache(body, { key: String(system).slice(0, 9) }), body);
    }
    const text = request(`${STATIC}\n# Environment\ncwd: /a`);
    assert.equal(splitSystemCache(text, { key: "s", splitText: false }), text);
  });
});

const block = Array.from({ length: 6 }, (_, i) => `    at handler${i} (/work/repo/src/services/gateway/step-${i}.js:${i}:1)`).join("\n");
const use = (id, name = "Bash", input = { command: "npm test" }) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const got = (id, content) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const output = (body, index) => body.messages[index].content[0].content;

describe("cross-output line dedup", () => {
  beforeEach(resetLineDedup);

  it("points a later output at the earlier copy and leaves earlier messages alone", () => {
    const body = { messages: [use("t1"), got("t1", `run 1\n${block}\nend 1`), use("t2"), got("t2", `run 2\n${block}\nend 2`)] };
    const out = dedupToolLines(body);
    assert.equal(out.messages[1], body.messages[1]);
    assert.match(output(out, 3), /^run 2\n\[6 lines identical to lines 2-7 of the earlier tool result t1, from .*\]\nend 2$/);
  });

  it("gives the same bytes on every later turn", () => {
    const turn = [use("t1"), got("t1", block), use("t2"), got("t2", `${block}\nextra`)];
    const first = dedupToolLines({ messages: turn });
    const later = dedupToolLines({ messages: [...turn, use("t3"), got("t3", `${block}\nextra`)] });
    assert.deepEqual(later.messages.slice(0, 4), first.messages);
    assert.match(output(later, 5), /t1/, "points at the full copy, never at a reference");
  });

  it("needs 3 lines and 120 characters", () => {
    for (const text of [block.split("\n").slice(0, 2).join("\n"), "a\nb\nc\nd"]) {
      const body = { messages: [use("t1"), got("t1", text), use("t2"), got("t2", text)] };
      assert.equal(dedupToolLines(body), body);
    }
  });

  it("never rewrites file reads, diffs or unnamed tools", () => {
    for (const [name, input, text] of [["Read", { file_path: "a.js" }, block], ["Bash", { command: "cat a.js" }, block], ["Bash", { command: "git diff" }, `diff --git a/x b/x\n@@ -1 +1 @@\n${block}`]]) {
      const body = { messages: [use("t1"), got("t1", block), use("t2", name, input), got("t2", text)] };
      assert.equal(dedupToolLines(body), body, `${name} ${JSON.stringify(input)}`);
    }
    const orphan = { messages: [use("t1"), got("t1", block), got("missing", block)] };
    assert.equal(dedupToolLines(orphan), orphan);
  });

  it("handles OpenAI chat and Responses histories", () => {
    const calls = (id) => ({ role: "assistant", tool_calls: [{ id, function: { name: "shell", arguments: "{}" } }] });
    const chat = dedupToolLines({ messages: [calls("a"), { role: "tool", tool_call_id: "a", content: block }, calls("b"), { role: "tool", tool_call_id: "b", content: block }] });
    assert.match(chat.messages[3].content, /identical to lines 1-6/);
    const item = (id) => [{ type: "function_call", call_id: id, name: "shell", arguments: "{}" }, { type: "function_call_output", call_id: id, output: block }];
    assert.match(dedupToolLines({ input: [...item("a"), ...item("b")] }).input[3].output, /identical to lines 1-6/);
  });

  it("is opt-in, fixed per conversation and off for guarded or context-edited requests", () => {
    const on = { lineDedup: true };
    assert.equal(lineDedupAllowed({}, "a", {}), false);
    assert.equal(lineDedupAllowed({}, "a", on), false, "a running conversation keeps its choice");
    assert.equal(lineDedupAllowed({}, "b", on), true);
    assert.equal(lineDedupAllowed({ context_management: {} }, "b", on), false);
    assert.equal(lineDedupAllowed({ safeguards: [] }, "c", on), false);
    assert.equal(lineDedupAllowed({}, "c", on), false, "stays off once guarded");
    assert.equal(lineDedupAllowed({ metadata: { user_id: "{\"fallback_check\":1}" } }, "d", on), false);
  });
});

describe("Workload J through the proxy", () => {
  const ON = { lineDedup: true, cacheBoosters: { anthropicSystemSplit: true, anthropicSystemSplitPassthrough: true } };

  it("dedups subscription and Codex passthrough deterministically without touching earlier turns", async () => {
    for (const fixture of [claudeFixtures()[0], codexFixtures()[0]]) {
      const first = await replay(fixture, ON);
      const second = await replay(fixture, ON);
      assert.deepEqual(second.map((r) => r.sent.body), first.map((r) => r.sent.body));
      assert.deepEqual(prefixBreaks(first), []);
      assert.match(first.at(-1).sent.body, /lines identical to lines/);
    }
  });

  it("forwards safeguards requests and reviews byte for byte with every feature on", async () => {
    const fixture = claudeFixtures().find((item) => item.verbatim);
    for (const { turn, sent, response } of await replay(fixture, ON)) {
      assert.equal(sent.body, turn.body);
      assert.equal(sent.headers["anthropic-beta"], turn.headers["anthropic-beta"]);
      assert.match(response.text, /safeguard_results.*toolu_bench_reply_01/);
    }
  });

  describe("pooled provider", () => {
    let dir;
    let upstream;
    let proxy;
    let port;
    let answer;
    const log = console.log;
    const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

    beforeEach(async () => {
      resetAll();
      setKeys();
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-pool-"));
      setStatePath(path.join(dir, "state.json"));
      answer = () => 200;
      upstream = fakeUpstream((entry, res) => {
        const status = answer(entry);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status === 200
          ? { id: "msg", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }
          : { type: "error", error: { type: "rate_limit_error", message: `no ${entry.headers["x-api-key"]}` } }));
      });
      const upstreamPort = await listen(upstream.server);
      const base = { supportsTools: true, supportsVision: true, enabled: true, isFree: false, inputCostPer1M: 2, outputCostPer1M: 10 };
      const providers = [
        { ...base, id: "claude", dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstreamPort}`, apiKeyEnv: "POOL_A", apiKeyEnvs: ["POOL_B"], model: "claude-sonnet-5-6" },
        { ...base, id: "backup", dialect: "anthropic", baseUrl: `http://127.0.0.1:${upstreamPort}`, apiKeyEnv: "POOL_C", model: "claude-haiku-5-5" },
      ];
      const settings = { subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: false, codex: false } };
      proxy = createProxyServer(benchConfig(upstreamPort, dir, settings, { providers, waterfall: ["claude", "backup"] }));
      port = await listen(proxy);
      console.log = () => {};
    });

    afterEach(async () => {
      console.log = log;
      for (const server of [proxy, upstream.server]) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
      flushStateSync();
      setStatePath(null);
      fs.rmSync(dir, { recursive: true, force: true });
      clearKeys();
    });

    const ask = (session) => send(port, "/v1/messages", { "content-type": "application/json", "x-session-id": session },
      JSON.stringify({ model: "auto", max_tokens: 16, messages: [{ role: "user", content: `hello from ${session}` }] }));
    const keys = () => upstream.seen.map((entry) => entry.headers["x-api-key"]);

    it("retries a new session on another key of the same provider", async () => {
      let first;
      answer = (entry) => {
        first ??= entry.headers["x-api-key"];
        return entry.headers["x-api-key"] === first ? 429 : 200;
      };
      assert.equal((await ask("s1")).status, 200);
      assert.equal(keys().length, 2);
      assert.notEqual(keys()[0], keys()[1]);
      await ask("s1");
      assert.equal(keys()[2], keys()[1]);
    });

    it("gives a warm session its upstream error instead of moving it", async () => {
      assert.equal((await ask("s1")).status, 200);
      answer = () => 429;
      const failed = await ask("s1");
      assert.equal(failed.status, 429);
      assert.doesNotMatch(failed.text, /key-/);
      assert.deepEqual(keys(), [keys()[0], keys()[0]]);
      answer = () => 200;
      await ask("s1");
      assert.equal(keys()[2], keys()[0]);
    });

    it("passes over the provider for new sessions once every key is cooling", async () => {
      answer = (entry) => (entry.headers["x-api-key"] === KEYS.POOL_C ? 200 : 500);
      assert.equal((await ask("s1")).status, 200);
      upstream.seen.length = 0;
      assert.equal((await ask("s2")).status, 200);
      assert.deepEqual(keys(), [KEYS.POOL_C]);
    });
  });
});
