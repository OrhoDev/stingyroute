// `stingyroute usage` and the long conversation messages, on made-up session files.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, planReport } from "../src/plan-report.js";
import { noteLongChat, resumeNotice, transcriptTokens } from "../src/long-chat.js";
import { answerHook } from "../src/hook.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const MINUTE = 60_000;
let dir;
const originalHome = process.env.STINGYROUTE_HOME;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-usage-"));
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
});
afterEach(() => {
  if (originalHome === undefined) delete process.env.STINGYROUTE_HOME;
  else process.env.STINGYROUTE_HOME = originalHome;
  // Windows can hold a file that was just read for a moment longer.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const reply = (id, minutes, { read = 0, write = 0, input = 0, out = 0, model = "claude-opus-5-6", content = [], ...rest } = {}) => ({
  type: "assistant", timestamp: new Date(NOW + minutes * MINUTE).toISOString(), cwd: "C:\\work\\shop", ...rest,
  message: { id, model, content, usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: write } } },
});
function session(name, rows) {
  const file = path.join(dir, "projects", "p", `${name}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n");
  return file;
}
const report = (options) => planReport({ env: { CLAUDE_CONFIG_DIR: dir }, now: NOW, ...options });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

describe("plan report", () => {
  it("prices each kind of token, one hour storage included", async () => {
    // Opus 5.6 per 1M: $4 in, $0.20 cache read, $8 one hour write, $20 out.
    session("a", [reply("m1", -10, { read: 1_000_000, write: 100_000, input: 50_000, out: 40_000 })]);
    const { listPriceUsd, split, averageContext } = await report();
    near(listPriceUsd, 0.2 + 0.8 + 0.2 + 0.8);
    near(split.reread, 0.1);
    near(split.stored, 0.4);
    near(split.fresh, 0.1);
    near(split.written, 0.4);
    assert.equal(averageContext, 1_150_000);
  });

  it("counts a reply once, however many lines and files repeat it, and only in the period", async () => {
    session("a", [reply("m1", -10, { out: 100 }), reply("m1", -10, { out: 100 }), reply("old", -60 * 24 * 8, { out: 100 }), reply("x", -5, { out: 5, model: "<synthetic>" }), "{cut off \"usage\""]);
    session("resumed", [reply("m1", -10, { out: 100 }), reply("m2", -5, { out: 100 })]);
    assert.equal((await report()).replies, 2);
    assert.equal((await report({ days: 9 })).replies, 3);
  });

  it("gives subagents their share and adds them to their session", async () => {
    session("main", [reply("m1", -10, { out: 300 })]);
    session(path.join("main", "subagents", "agent-1"), [reply("s1", -9, { out: 100 })]);
    const result = await report();
    near(result.subagentShare, 0.25);
    assert.equal(result.sessions, 1);
    assert.deepEqual(result.top.map(({ project, replies }) => [project, replies]), [["shop", 2]]);
  });

  it("measures re-reading beyond 150,000 tokens", async () => {
    session("a", [reply("m1", -10, { read: 300_000 }), reply("m2", -9, { read: 100_000 })]);
    const { long } = await report();
    assert.equal(long.replies, 1);
    near(long.beyondShare, 150_000 / 400_000);
  });

  it("tells a break from another cache miss, and leaves compaction alone", async () => {
    session("a", [
      reply("m1", -500, { write: 100_000 }),
      reply("m2", -400, { write: 101_000 }),
      reply("m3", -390, { write: 102_000 }),
      reply("m4", -380, { write: 20_000 }),
      reply("m5", -379, { read: 20_000, write: 1_000 }),
    ]);
    const { rebuilds } = await report();
    assert.deepEqual([rebuilds.idle.count, rebuilds.other.count], [1, 1]);
  });

  it("adds up tool text by tool, without images", async () => {
    session("a", [
      reply("m1", -10, { out: 1, content: [{ type: "tool_use", id: "t1", name: "Bash" }, { type: "tool_use", id: "t2", name: "Read" }] }),
      { type: "user", timestamp: new Date(NOW - MINUTE).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(300) }, { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "y".repeat(100) }, { type: "image", source: { data: "z".repeat(9000) } }] }] } },
    ]);
    assert.deepEqual((await report()).tools, [{ tool: "Bash", calls: 1, share: 0.75 }, { tool: "Read", calls: 1, share: 0.25 }]);
  });

  it("reads well, and says so when there is nothing", async () => {
    assert.match(formatReport(await report()), /No Claude Code replies in the last 7 days/);
    session("a", [reply("m1", -10, { read: 900_000, out: 10 })]);
    const text = formatReport(await report({ days: 1 }), { hookTokensSaved: 1234 });
    assert.match(text, /last 1 day\n1 reply in 1 session\./);
    assert.match(text, /What would help most\n {2}- Long conversations: \d+%/);
    assert.match(text, /kept about 1,234 tokens/);
    assert.match(text, /Anthropic does not say exactly/);
  });
});

describe("long conversations", () => {
  it("reads the size of the main conversation from the end of the file", () => {
    const file = session("a", [`{"pad":"${"x".repeat(600_000)}"}`, reply("m1", -9, { read: 160_000, write: 1000, out: 500 }), reply("s", -8, { read: 5, isSidechain: true }), { type: "user", message: { content: "about \"usage\"" } }]);
    assert.equal(transcriptTokens(file), 161_500);
    assert.equal(transcriptTokens(path.join(dir, "missing.jsonl")), 0);
    assert.equal(transcriptTokens(undefined), 0);
  });

  it("speaks at the limit and at each doubling, and again after compaction", () => {
    let entries = [];
    const said = [100, 150, 200, 299, 300, 310, 20, 160].map((tokens) => {
      const noted = noteLongChat(entries, { session: "s", tokens: tokens * 1000, limit: 150_000, now: 1 });
      entries = noted.entries;
      return Boolean(noted.message);
    });
    assert.deepEqual(said, [false, true, false, false, true, false, false, true]);
  });

  it("shows the message in Claude Code, unless it is turned off", async () => {
    const transcript_path = session("a", [reply("m1", -9, { read: 210_400 })]);
    const stop = async (longChatWarning, extra = {}) => (await answerHook({ target: "claude", event: "stop", payload: { session_id: "s", transcript_path, ...extra }, config: { settings: { longChatWarning }, runtime: {} } })).stdout;
    assert.deepEqual(await stop(0), {});
    const first = await stop(150_000);
    assert.match(first.systemMessage, /about 210,000 tokens long.*\/clear.*\/compact/);
    assert.deepEqual(Object.keys(first), ["systemMessage"]);
    assert.deepEqual(await stop(150_000), {});
  });

  it("warns about a resumed conversation only when its cache is gone and it is large", () => {
    assert.match(resumeNotice({ prompt_cache_likely_expired: true, context_tokens: 182_340 }), /about 182,000 tokens again/);
    for (const payload of [{ prompt_cache_likely_expired: false, context_tokens: 182_340 }, { prompt_cache_likely_expired: true, context_tokens: 20_000 }, {}, undefined]) assert.equal(resumeNotice(payload), "");
  });
});
