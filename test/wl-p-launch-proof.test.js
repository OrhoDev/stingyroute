import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { loadExtraFixtures, parseTrace, stripReadBlob, summarizeTrace, usageBuckets } from "../bench/compare.js";
import { checkPort } from "../src/doctor.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const stop = (server) => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
};

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  const port = await listen(server);
  try {
    return await fn(port);
  } finally {
    await stop(server);
  }
}

describe("bench comparison helpers", () => {
  it("removes read_blob calls and results, and nothing else", () => {
    const body = {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "a", name: "mcp__stingyroute__read_blob", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "raw" }] },
        { role: "assistant", content: null, tool_calls: [{ id: "b", function: { name: "read_blob" } }] },
        { role: "tool", tool_call_id: "b", content: "raw" },
        { role: "assistant", content: "done" },
      ],
    };
    assert.deepEqual(JSON.parse(stripReadBlob(JSON.stringify(body))).messages, [body.messages[0], body.messages[5]]);
    const plain = '{ "messages": [ {"role":"user","content":"hi"} ] }';
    assert.equal(stripReadBlob(plain), plain);
  });

  it("splits Anthropic and OpenAI usage the same way", () => {
    assert.deepEqual(
      usageBuckets({ input_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 4 }, output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } }),
      { fresh: 5, read: 7, write5m: 5, write1h: 4, output: 3, thinking: 2 },
    );
    assert.deepEqual(
      usageBuckets({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 4 } }),
      { fresh: 40, read: 60, write5m: 0, write1h: 0, output: 10, thinking: 4 },
    );
  });

  it("prices a trace by arm, with pings inside the cost and unknown models left out", () => {
    const records = parseTrace([
      { arm: "off", model: "claude-sonnet-5-6", usage: { input_tokens: 1_000_000 }, billedUsd: 2.1 },
      { arm: "on", model: "claude-sonnet-5-6", usage: { cache_read_input_tokens: 1_000_000 } },
      { arm: "on", kind: "keep_warm_ping", model: "claude-sonnet-5-6", usage: { cache_read_input_tokens: 1_000_000 } },
      { arm: "on", model: "no-such-model", usage: { input_tokens: 10 } },
    ].map((record) => JSON.stringify(record)).join("\n"));
    const [off, on] = summarizeTrace(records);
    assert.equal(off.listUsd, 2);
    assert.equal(off.billedUsd, 2.1);
    assert.equal(on.listUsd, 0.2);
    assert.equal(on.pingUsd, 0.1);
    assert.equal(on.unpriced, 1);
  });

  it("loads phase3 fixtures and names the files it cannot use", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-phase3-"));
    fs.mkdirSync(path.join(dir, "o"));
    const fixture = { name: "x", mode: "api-openai", turns: [{ at: 0, lane: "x:main", headers: {}, body: "{}" }] };
    fs.writeFileSync(path.join(dir, "o", "good.json"), JSON.stringify({ fixtures: [fixture] }));
    fs.writeFileSync(path.join(dir, "o", "other.json"), JSON.stringify({ sample: 1 }));
    const loaded = await loadExtraFixtures(dir);
    assert.deepEqual(loaded.fixtures, [fixture]);
    assert.deepEqual(loaded.skipped.map((name) => path.basename(name)), ["other.json"]);
    assert.equal((await loadExtraFixtures(path.join(dir, "missing"))).found, false);
  });
});

describe("doctor port check", () => {
  it("recognizes a running StingyRoute", async () => {
    const health = { totals: {}, quotas: {}, budgetCaps: [] };
    await withServer((req, res) => res.end(JSON.stringify(health)), async (port) => {
      const found = await checkPort(port);
      assert.equal(found.state, "stingyroute");
      assert.equal(found.level, "ok");
    });
  });

  it("warns about another program, names Headroom, and says how to move", async () => {
    await withServer((req, res) => res.end("hello"), async (port) => {
      const found = await checkPort(port);
      assert.equal(found.state, "other");
      assert.equal(found.level, "warn");
      assert.match(found.message, /Headroom/);
      assert.match(found.message, /--port/);
      assert.match(found.message, /PORT/);
    });
  });

  it("reports a free port", async () => {
    const server = http.createServer();
    const port = await listen(server);
    await stop(server);
    assert.equal((await checkPort(port)).state, "free");
  });
});
