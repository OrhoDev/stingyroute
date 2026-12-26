// Phase 4: offline computer-use and browser sessions through a real proxy with fake upstreams. The fixtures are
// synthetic, shaped after the Freefall planner, Playwright MCP replies and Anthropic computer use. Nothing here is a
// live bill. Images are bare file headers, which is all the telemetry reads.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { flushStateSync, setStatePath } from "../src/state.js";
import { normalizeComputerUse } from "../src/computer-use-config.js";
import { benchConfig, fakeUpstream, resetAll, send } from "./harness.js";

// --- Image headers ----------------------------------------------------------------------------------------------------

// `seed` changes the bytes without changing the size, so two screens of one display differ.
export function png(width, height, seed = 0) {
  const buf = Buffer.alloc(40);
  buf.writeUInt32BE(0x89504e47, 0);
  buf.writeUInt32BE(0x0d0a1a0a, 4);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeUInt32BE(seed, 36);
  return buf.toString("base64");
}

// `metadata` puts an APP1 segment of that many bytes before the size marker.
export function jpeg(width, height, seed = 0, metadata = 0) {
  const segments = [Buffer.from([0xff, 0xd8])];
  for (let left = metadata; left > 0; left -= 60000) {
    const size = Math.min(left, 60000);
    const app = Buffer.alloc(size + 4);
    app.writeUInt16BE(0xffe1, 0);
    app.writeUInt16BE(size + 2, 2);
    segments.push(app);
  }
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  const tail = Buffer.alloc(6);
  tail.writeUInt32BE(seed, 0);
  tail.writeUInt16BE(0xffd9, 4);
  return Buffer.concat([...segments, frame, tail]).toString("base64");
}

// kind is "VP8 " (lossy), "VP8L" (lossless) or "VP8X" (extended).
export function webp(width, height, kind = "VP8 ") {
  const buf = Buffer.alloc(32);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(24, 4);
  buf.write("WEBP", 8, "latin1");
  buf.write(kind, 12, "latin1");
  if (kind === "VP8 ") {
    buf.writeUIntBE(0x9d012a, 23, 3);
    buf.writeUInt16LE(width, 26);
    buf.writeUInt16LE(height, 28);
  } else if (kind === "VP8L") {
    buf[20] = 0x2f;
    buf.writeUInt32LE((((height - 1) << 14) | (width - 1)) >>> 0, 21);
  } else {
    buf.writeUIntLE(width - 1, 24, 3);
    buf.writeUIntLE(height - 1, 27, 3);
  }
  return buf.toString("base64");
}

// --- Request shapes ---------------------------------------------------------------------------------------------------

const image = (data, type = "image/png") => ({ type: "image", source: { type: "base64", media_type: type, data } });
const claude = (body) => JSON.stringify({ model: "claude-sonnet-5-6", max_tokens: 512, ...body });
const headers = (session, extra = {}) => ({
  "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "bench-client",
  ...(session ? { "x-claude-code-session-id": session } : {}), ...extra,
});
// The Claude login the subscription route forwards. The route needs an anthropic-beta header to take a request.
const subscription = (session) => {
  const { "x-api-key": _key, ...rest } = headers(session);
  return { ...rest, authorization: "Bearer sk-ant-oat01-bench", "anthropic-beta": "oauth-2025-04-20" };
};

const PLANNER = `You control a desktop. Write one command per line: click N, type "text", key NAME, scroll DIR, done.\n${"Rule: act only on elements from the table. ".repeat(60)}`;

// One stateless planner call per turn: the system prompt, the newest JPEG frame and the text context. No
// cache_control and no session header, as Freefall sends it.
export function freefallTurns() {
  const frames = [jpeg(1280, 800, 1), jpeg(1280, 800, 1), jpeg(1280, 800, 2), jpeg(1280, 800, 2), jpeg(1280, 800, 3)];
  return frames.map((frame, i) => ({
    headers: headers("", { "user-agent": "python-httpx/0.28" }),
    body: claude({ stream: false, system: PLANNER, messages: [{ role: "user", content: [image(frame, "image/jpeg"), { type: "text", text: `Task: open settings. Turn ${i + 1}/6.` }] }] }),
  }));
}

const rows = (from, count) => Array.from({ length: count }, (_, i) => `    - listitem [ref=e${from + i}]:\n      - generic [ref=e${from + i}a]: Row ${i} of the order table`).join("\n");

// An explicit browser_snapshot (inline YAML), an action reply with a file link and a diff, an unchanged diff, the
// .yml file read back, and an Anthropic read_page tree.
export const SNAPSHOTS = [
  { tool: "mcp__playwright__browser_snapshot", input: {}, text: `### Page\n- Page URL: http://localhost:3000/orders\n### Snapshot\n\`\`\`yaml\n- generic [active] [ref=e1]:\n  - button "Submit" [ref=e2]\n  - list [ref=e3]:\n${rows(10, 30)}\n\`\`\`` },
  { tool: "mcp__playwright__browser_click", input: { ref: "e2" }, text: `### Page\n- Page URL: http://localhost:3000/orders\n### Snapshot\nSnapshot r2\n- [Snapshot](./page-2026-12-26T10-00-00.yml): full page snapshot with all refs, 214 lines, 9812 characters\n### Snapshot changes since r1\n- generic [active] [ref=e1]:\n-  - button "Submit" [ref=e2]\n+  - button "Sending" [disabled] [ref=e2]\n+  - list [ref=e90]:\n${rows(100, 20)}` },
  { tool: "mcp__playwright__browser_wait_for", input: { time: 1 }, text: `### Page\n- Page URL: http://localhost:3000/orders\n### Snapshot\nSnapshot r3\n- [Snapshot](./page-2026-12-26T10-00-02.yml): full page snapshot with all refs, 214 lines, 9812 characters\n### Snapshot changes since r2\n- None\n${"Console: poll ok\n".repeat(90)}` },
  { tool: "Read", input: { file_path: "page-2026-12-26T10-00-02.yml" }, text: `- generic [ref=e1]:\n  - list [ref=e3]:\n${rows(200, 30)}` },
  { tool: "read_page", input: { filter: "interactive" }, text: Array.from({ length: 60 }, (_, i) => `link "Documentation section" [ref_${i + 1}]`).join("\n") },
];

export function playwrightTurns(headersFor = subscription) {
  const messages = [{ role: "user", content: "Submit the order form." }];
  return SNAPSHOTS.map((step, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_pw_${i}`, name: step.tool, input: step.input }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_pw_${i}`, content: [{ type: "text", text: step.text }] }] });
    return { headers: headersFor("bench-playwright"), body: claude({ stream: false, tools: [{ name: step.tool, description: "Browser.", input_schema: { type: "object" } }], messages }) };
  });
}

// A computer-use loop whose steps each return the given screenshot.
function computerTurns(session, shots, headersFor = headers) {
  const messages = [{ role: "user", content: "Open the report." }];
  return shots.map((shot, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_cu_${i}`, name: "screenshot", toolset_name: "computer", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_cu_${i}`, toolset_name: "computer", content: [image(shot)] }] });
    return { headers: headersFor(session), body: claude({ stream: false, tools: [{ type: "computer_toolset_20260801" }], messages }) };
  });
}

// Logical 1512x982, then the same Mac at device pixels, then a window resize.
export const retinaTurns = (headersFor = subscription) => computerTurns("bench-retina", [png(1512, 982, 1), png(3024, 1964, 2), png(1280, 800, 3)], headersFor);
// The same calls with API keys.
export const toolsetTurns = () => computerTurns("bench-toolset", [png(1280, 800, 1), png(1280, 800, 2), png(1280, 800, 3), png(1280, 800, 4)]);
// The screen never changes.
export const stuckTurns = (headersFor = subscription) => computerTurns("bench-stuck", Array(3).fill(png(1280, 800, 7)), headersFor);

// The same stuck loop as a Chat Completions client sends it.
export function chatLoop(count) {
  const messages = [{ role: "user", content: "Open the report." }];
  return Array.from({ length: count }, (_, i) => {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "screenshot", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png(1280, 800, 7)}` } }] });
    return { headers: { "content-type": "application/json", "x-session-id": "bench-chat" }, body: JSON.stringify({ model: "auto", messages }) };
  });
}

// --- Runner -----------------------------------------------------------------------------------------------------------

// Sends the turns through a fresh proxy. `sub` uses the Claude subscription route, otherwise the API-key route.
// `native` names the fake upstream api.anthropic.com, which toolset requests on API keys require. Their bytes still go
// to the loopback upstream.
export async function runSession(turns, { sub = true, settings = {}, env = {}, native = false, reply, path: route = sub ? "/v1/messages?beta=true" : "/v1/messages" } = {}) {
  resetAll();
  const saved = Object.keys(env).map((name) => [name, process.env[name]]);
  Object.assign(process.env, env);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-phase4-"));
  setStatePath(path.join(dir, "state.json"));
  process.env.BENCH_ANTHROPIC_KEY = "bench-anthropic-key";
  process.env.BENCH_OPENAI_KEY = "bench-openai-key";
  const upstream = fakeUpstream((entry, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_4", type: "message", role: "assistant", content: reply || [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 20 } }));
  });
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  };
  const login = sub ? {} : { subscriptionPassthrough: { claude: false, codex: false } };
  const config = benchConfig(await listen(upstream.server), dir, { ...login, ...settings }, { waterfall: ["claude"] });
  if (native) config.providers[0].baseUrl = "https://api.anthropic.com";
  const proxy = createProxyServer(config);
  const port = await listen(proxy);
  const log = console.log;
  console.log = () => {};
  try {
    const results = [];
    for (const turn of turns) {
      const before = upstream.seen.length;
      const response = await send(port, route, turn.headers, turn.body);
      results.push({ turn, response, sent: upstream.seen.length > before ? upstream.seen.at(-1) : null });
    }
    // The telemetry runs as each response closes, which can be just after the client has read it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stats = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/stats", agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      }).on("error", reject);
    });
    return { results, stats };
  } finally {
    console.log = log;
    await close(proxy);
    await close(upstream.server);
    flushStateSync();
    setStatePath(null);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const toolTexts = (body) => JSON.parse(body).messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((block) => block.type === "tool_result")
  .flatMap((block) => (typeof block.content === "string" ? [block.content] : block.content.map((part) => part.text)));

const percent = (value) => (value == null ? "n/a" : `${(value * 100).toFixed(1)}%`);

const CHECKS = [
  ["freefall stateless planner", async () => {
    const plain = await runSession(freefallTurns(), { sub: false });
    plain.results.forEach((r) => assert.ok(!r.sent.body.includes("cache_control"), "cache marker added by default"));
    assert.equal(plain.stats.computerUse.sessions[0].cacheAdvice.upstreamMarker, null);
    const { results, stats } = await runSession(freefallTurns(), { sub: false, settings: { cacheBoosters: { anthropicSystemSplit: false, oneShotScreenshotCache: true } } });
    assert.ok(results.every((r) => r.response.status === 200));
    const [row] = stats.computerUse.sessions;
    assert.equal(stats.computerUse.sessions.length, 1);
    assert.deepEqual([row.screenshotsSent, row.uniqueScreenshots, row.repeatedScreenshots], [5, 3, 2]);
    assert.equal(row.imageTokens, 5 * 1334);
    assert.equal(row.cacheAdvice.requests, 5);
    assert.equal(row.cacheAdvice.upstreamMarker, "system");
    results.forEach((r) => assert.equal(JSON.parse(r.sent.body).cache_control, undefined, "marker at the end of a one-shot request"));
    results.forEach((r) => assert.deepEqual(JSON.parse(r.sent.body).messages, JSON.parse(r.turn.body).messages, "screenshot or text changed"));
    return `5 screenshots, 3 unique, ${row.imageTokens} image tokens, image share of input cost ${percent(row.imageShareOfInputCost)}, no cache marker by default, one on the system block with oneShotScreenshotCache`;
  }],
  ["playwright snapshots and diffs", async () => {
    const turns = playwrightTurns();
    const { results, stats } = await runSession(turns, { env: { STINGYROUTE_ARRIVAL_FILTERS: "1" } });
    results.forEach((r, i) => assert.deepEqual(toolTexts(r.sent.body), SNAPSHOTS.slice(0, i + 1).map((step) => step.text), `turn ${i + 1}`));
    const { snapshotBytes } = stats.computerUse.totals;
    assert.equal(snapshotBytes, SNAPSHOTS.reduce((sum, step) => sum + Buffer.byteLength(step.text), 0));
    return `${SNAPSHOTS.length} turns, every ref and diff line byte for byte with arrival filters on, ${snapshotBytes} snapshot bytes`;
  }],
  ["retina and size change warnings", async () => {
    const turns = retinaTurns();
    const { results, stats } = await runSession(turns);
    results.forEach((r) => assert.equal(r.sent.body, r.turn.body, "request changed"));
    const kinds = stats.computerUse.findings.map((finding) => finding.kind).sort();
    assert.deepEqual(kinds, ["dimension-change", "oversized", "retina"]);
    return `warnings: ${kinds.join(", ")}; images forwarded unchanged`;
  }],
  ["computer toolset on API keys", async () => {
    const reply = [{ type: "tool_use", id: "toolu_next", name: "screenshot", toolset_name: "computer", input: {} }];
    const { results } = await runSession(toolsetTurns(), { sub: false, native: true, reply });
    results.forEach((r) => {
      assert.equal(r.sent.body, r.turn.body, "request changed");
      assert.equal(JSON.parse(r.response.text).content[0].toolset_name, "computer", "reply lost toolset_name");
    });
    return `${results.length} identical screenshot calls over a changing screen, requests and replies forwarded as sent`;
  }],
  ["stuck loop stop", async () => {
    const { results } = await runSession(stuckTurns(), { settings: { computerUse: normalizeComputerUse({ frameLoopThreshold: 3 }) } });
    assert.deepEqual(results.map((r) => r.response.status), [200, 200, 429]);
    assert.equal(results[2].response.headers["x-should-retry"], "false");
    assert.equal(results[2].sent, null, "the stopped turn reached the upstream");
    return "3rd identical screen answered 429 with x-should-retry: false, nothing sent upstream (frameLoopThreshold=3)";
  }],
];

// Returns the number of failed checks.
export async function runPhase4() {
  console.log("\nPhase 4: computer-use and browser sessions (synthetic fixtures, not a live bill)");
  let failures = 0;
  for (const [name, check] of CHECKS) {
    try {
      console.log(`  ${name}: ${await check()}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL phase4 ${name}: ${err.message.split("\n")[0]}`);
    }
  }
  return failures;
}
