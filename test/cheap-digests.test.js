import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { handleHookEventWithDigests } from "../src/hook.js";
import { readBlobSlice } from "../src/mcp.js";
import { DEFAULT_SETTINGS, normalizeCheapDigests } from "../src/config.js";
import { worthDigesting } from "../src/digest.js";
import { createProxyServer } from "../src/server.js";
import { resetMemoryForTests, setStatePath } from "../src/state.js";

const MARKER = /\[digest of (\d+) lines; blob:([0-9a-f]{16}); read_blob id=blob:\2 mode=lines start_line=1 end_line=80\]$/;
const lines = (count) => Array.from({ length: count }, (_, i) => `entry ${i + 1}: request handled in ${i % 97} ms`).join("\n");
const reply = (content = "Summary: request timings.", extra = {}) => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }], stingyroute: { costUsd: 0 }, ...extra }),
});

describe("cheap digests", () => {
  let home;
  let previousHome;
  let calls;
  let respond;

  beforeEach(() => {
    previousHome = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-digest-"));
    process.env.STINGYROUTE_HOME = home;
    fs.writeFileSync(path.join(home, "transcript.jsonl"), "");
    calls = [];
    respond = () => reply();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const config = (digests = {}, extra = {}) => ({
    settings: { ...DEFAULT_SETTINGS, cheapDigests: normalizeCheapDigests({ enabled: true, ...digests }) },
    runtime: { port: 8787, proxyApiKey: "local-key", blobSpilloverDir: path.join(home, "blobs") },
    profiles: {},
    providers: [],
    ...extra,
  });

  const run = async (payload, cfg = config(), event = "post-tool") => {
    const result = await handleHookEventWithDigests({
      target: "claude",
      event,
      payload,
      config: cfg,
      persistMetrics: false,
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return respond();
      },
    });
    return result.stdout.hookSpecificOutput?.updatedToolOutput;
  };

  const read = (name, content, extra = {}, input = {}) => {
    const filePath = path.join(home, name);
    const count = content.split("\n").length;
    return {
      session_id: "s1",
      transcript_path: path.join(home, "transcript.jsonl"),
      tool_name: "Read",
      tool_input: { file_path: filePath, ...input },
      tool_response: { type: "text", file: { filePath, content, numLines: count, startLine: 1, totalLines: count } },
      ...extra,
    };
  };

  const fetched = (text, extra = {}) => ({
    session_id: "s1",
    tool_name: "WebFetch",
    tool_input: { url: "https://example.com/docs" },
    tool_response: { code: 200, url: "https://example.com/docs", result: text },
    ...extra,
  });

  it("is off by default", async () => {
    assert.equal(DEFAULT_SETTINGS.cheapDigests.enabled, false);
    await run(read("app.log", lines(800)), config({ enabled: false }));
    assert.equal(calls.length, 0);
  });

  it("digests a large whole-file read in the Read response shape and keeps the raw text", async () => {
    const content = lines(800);
    const out = await run(read("app.log", content));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["x-stingy-free-only"], "1");
    assert.equal(calls[0].headers.authorization, "Bearer local-key");
    assert.equal(calls[0].body.model, "free");
    assert.equal(out.type, "text");
    assert.equal(out.file.totalLines, 800);
    assert.match(out.file.content, /Summary: request timings\./);
    const [, count, id] = MARKER.exec(out.file.content);
    assert.equal(count, "800");
    assert.equal(out.file.numLines, out.file.content.split("\n").length);
    assert.ok(readBlobSlice({ id, limit: 20000 }, config()).startsWith(content.slice(0, 500)));
    assert.ok(!out.file.content.includes("\u2014"));
  });

  it("gives identical bytes for identical input", async () => {
    const content = lines(800);
    const first = await run(read("app.log", content));
    const second = await run(read("app.log", content, { session_id: "s2" }));
    assert.equal(second.file.content, first.file.content);
  });

  it("returns the full file on a second whole read, never a reference to a copy the agent did not see", async () => {
    const payload = read("app.log", lines(800));
    assert.match((await run(payload)).file.content, MARKER);
    assert.equal(await run(payload), undefined);
    assert.equal(calls.length, 1);
  });

  it("digests again after compaction", async () => {
    const payload = read("app.log", lines(800));
    await run(payload);
    await run({ session_id: "s1" }, config(), "pre-compact");
    assert.match((await run(payload)).file.content, MARKER);
  });

  it("leaves ranged, partial, short, binary, diff and sensitive reads alone", async () => {
    const big = lines(800);
    const partial = read("app.log", big);
    partial.tool_response.file.totalLines = 5000;
    for (const payload of [
      read("app.log", big, {}, { offset: 1 }),
      read("app.log", big, {}, { limit: 500 }),
      partial,
      read("app.log", lines(350)),
      read("report.pdf", big),
      read("shot.png", big),
      read("change.diff", big),
      read("app.log", `diff --git a/x b/x\n${big}`),
      read("app.log", `${big}\u0000`),
      read(".env.log", big, {}, { file_path: path.join(home, ".env.local") }),
      { ...read("app.log", big), tool_response: { type: "image", file: { base64: "x" } } },
    ]) {
      if (payload.tool_input.file_path.endsWith(".env.local")) payload.tool_response.file.filePath = payload.tool_input.file_path;
      await run(payload);
    }
    assert.equal(calls.length, 0);
  });

  it("digests code only for agents that cannot edit", async () => {
    const big = lines(800);
    for (const name of ["server.js", "package.json", "CLAUDE.md", "requirements.txt"]) await run(read(name, big));
    await run(read("server.js", big, { agent_id: "a1", agent_type: "general-purpose" }));
    assert.equal(calls.length, 0);
    const out = await run(read("server.js", big, { agent_id: "a2", agent_type: "Explore" }));
    assert.match(out.file.content, MARKER);
  });

  it("never digests a file the session has edited", async () => {
    const payload = read("notes.md", lines(800));
    await run({ session_id: "s1", tool_name: "Edit", tool_input: { file_path: payload.tool_input.file_path }, tool_response: {} });
    await run(payload);
    assert.equal(calls.length, 0);
  });

  it("digests a fetched page over the token floor and keeps the response fields", async () => {
    const out = await run(fetched(lines(1000)));
    assert.equal(out.code, 200);
    assert.equal(out.url, "https://example.com/docs");
    assert.match(out.result, MARKER);
    assert.match(out.result, /digest of https:\/\/example\.com\/docs/);
  });

  it("digests MCP fetch results given as text blocks", async () => {
    const out = await run(fetched(lines(1000), { tool_name: "mcp__fetch__fetch", tool_response: [{ type: "text", text: lines(1000) }] }));
    assert.match(out[0].text, MARKER);
  });

  it("skips small pages, error pages and other tools", async () => {
    await run(fetched("x".repeat(11000)));
    await run(fetched(lines(1000), { tool_response: { code: 404, result: lines(1000) } }));
    await run(fetched(lines(1000), { tool_name: "Bash", tool_response: { stdout: lines(1000), stderr: "" } }));
    assert.equal(calls.length, 0);
  });

  it("redacts secrets before the model and the blob see them", async () => {
    const secret = `sk-${"a1B2".repeat(10)}`;
    const out = await run(read("app.log", `key ${secret}\n${lines(800)}`));
    assert.ok(!JSON.stringify(calls[0].body).includes(secret));
    const id = MARKER.exec(out.file.content)[2];
    assert.ok(!readBlobSlice({ id }, config()).includes(secret));
  });

  it("keeps the normal output on errors, timeouts, bad replies and unhelpful digests", async () => {
    const failures = [
      () => ({ ok: false, json: async () => ({}) }),
      () => { throw new DOMException("timed out", "TimeoutError"); },
      () => reply(""),
      () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "cut" }, finish_reason: "length" }] }) }),
      () => reply("y".repeat(60000)),
    ];
    for (const [index, failure] of failures.entries()) {
      respond = failure;
      assert.equal(await run(read(`f${index}.log`, lines(800))), undefined);
    }
    assert.equal(calls.length, failures.length);
  });

  it("stops at the daily call cap", async () => {
    const cfg = config({ dailyMaxCalls: 1 });
    await run(read("a.log", lines(800)), cfg);
    assert.equal(await run(read("b.log", lines(800)), cfg), undefined);
    assert.equal(calls.length, 1);
  });

  it("enforces the daily dollar cap for paid digests", async () => {
    const paid = { profiles: { auto: { waterfall: ["p"] } }, providers: [{ id: "p", isFree: false, inputCostPer1M: 0.1, outputCostPer1M: 0.5 }] };
    respond = () => reply("Summary.", { stingyroute: { costUsd: 0.002 } });
    const cfg = config({ allowPaid: true, profile: "auto", dailyBudgetUsd: 0.003 }, paid);
    assert.match((await run(read("a.log", lines(800)), cfg)).file.content, MARKER);
    assert.equal(calls[0].headers["x-stingy-free-only"], undefined);
    assert.equal(await run(read("b.log", lines(800)), cfg), undefined);
    assert.equal(calls.length, 1);
  });

  it("weighs saved input against retrieval and call cost", async () => {
    const settings = normalizeCheapDigests({});
    const sizes = { baselineTokens: 5000, digestTokens: 700, retrievalTokens: 1000, callUsd: 0 };
    assert.equal(worthDigesting(sizes, settings), true);
    assert.equal(worthDigesting({ ...sizes, baselineTokens: 1900 }, settings), false);
    assert.equal(worthDigesting({ ...sizes, callUsd: 0.01 }, settings), false);
    await run(read("a.log", lines(800)), config({ retrievalOverheadTokens: 100000 }));
    assert.equal(calls.length, 0);
  });

  it("works through the real proxy, which forwards the whole document", async () => {
    let upstreamBody = "";
    const upstream = http.createServer((req, res) => {
      req.on("data", (chunk) => { upstreamBody += chunk; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "1", choices: [{ message: { role: "assistant", content: "Summary from upstream." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      });
    });
    const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
    const upstreamPort = await listen(upstream);
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
    process.env.DIGEST_MOCK_KEY = "mock";
    const cfg = config({}, {
      profiles: { free: { compression: "aggressive", outputStyle: "off", dailyBudgetUsd: 0, routingMode: "free-only", waterfall: ["mock"] } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKeyEnv: "DIGEST_MOCK_KEY", model: "mock-free", isFree: true, enabled: true }],
    });
    cfg.runtime.dailyBudgetDefault = 0;
    const proxy = createProxyServer(cfg);
    cfg.runtime.port = await listen(proxy);
    try {
      const content = lines(1500);
      const result = await handleHookEventWithDigests({ target: "claude", event: "post-tool", payload: read("app.log", content), config: cfg, persistMetrics: false });
      assert.match(result.stdout.hookSpecificOutput.updatedToolOutput.file.content, /Summary from upstream\./);
      assert.ok(upstreamBody.includes("entry 1:") && upstreamBody.includes("entry 750:") && upstreamBody.includes("entry 1500:"));
    } finally {
      delete process.env.DIGEST_MOCK_KEY;
      proxy.closeAllConnections();
      upstream.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it("validates the settings", () => {
    assert.throws(() => normalizeCheapDigests({ enabled: "yes" }), /enabled must be a boolean/);
    assert.throws(() => normalizeCheapDigests({ timeoutMs: 120000 }), /timeoutMs/);
    assert.throws(() => normalizeCheapDigests({ dailyMaxCalls: -1 }), /non-negative/);
    assert.throws(() => normalizeCheapDigests({ codeAgentTypes: "Explore" }), /array of strings/);
  });
});
