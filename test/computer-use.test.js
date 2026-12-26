// Computer-use and browser loop optimization (settings.computerUse).
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { setStatePath, loadState, flushStateSync, resetMemoryForTests } from "../src/state.js";
import { DEFAULT_SETTINGS, mergeEditableConfig, validateConfig } from "../src/config.js";
import { LANE_MAX, applyComputerUse, checkVisualLoop, coldAfter, computerUseLanes, resetComputerUse } from "../src/computer-use.js";
import { DEFAULT_COMPUTER_USE, normalizeComputerUse } from "../src/computer-use-config.js";
import { filterDomText } from "../src/dom-filter.js";
import { agentGuardSnapshot, resetAgentGuard } from "../src/agent-guard.js";

let dir;
let blobDir;
const headers = { "x-claude-code-session-id": "s1" };
const HOUR = 3600_000;

const b64 = (name) => Buffer.from(`png-${name}`.repeat(50)).toString("base64");
const image = (name) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b64(name) } });

// One screenshot per entry: a string names the frame. Each follows its own tool call.
function history(frames, { tool = "computer", action = () => "screenshot" } = {}) {
  const messages = [{ role: "user", content: "open the settings page" }];
  frames.forEach((frame, i) => {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_${i}`, name: tool, input: { action: action(i) } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: [image(frame)] }] });
  });
  return { model: "claude-sonnet-5-6", max_tokens: 64, messages };
}

const run = (body, computerUse, extra = {}) => applyComputerUse(body, { headers, settings: { computerUse }, blobDir, ...extra });
const resultAt = (body, i) => body.messages[2 + i * 2].content[0].content[0];
const results = (body) => body.messages.filter((m, i) => i && m.role === "user").map((m) => m.content[0].content[0]);
const kinds = (body) => results(body).map((part) => (part.type === "image" ? "image" : part.text.split(",")[0].slice(1)));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-cu-"));
  blobDir = path.join(dir, "blobs");
  resetComputerUse();
  resetAgentGuard();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("computer use settings", () => {
  const raw = (computerUse) => ({ settings: { computerUse }, profiles: { auto: { dailyBudgetUsd: 1, waterfall: ["p"] } }, providers: [{ id: "p", dialect: "openai", model: "m", isFree: true, baseUrl: "http://127.0.0.1:1/v1" }] });

  it("is off by default and changes nothing", () => {
    assert.deepEqual({ ...DEFAULT_SETTINGS.computerUse }, { ...DEFAULT_COMPUTER_USE });
    const body = history(["a", "a", "a"]);
    assert.equal(run(body, undefined), body);
    assert.equal(checkVisualLoop(body, { headers, settings: {} }), null);
    assert.equal(fs.existsSync(blobDir), false);
  });

  it("rejects bad values", () => {
    for (const bad of [[], { dedupScreenshots: 1 }, { keepScreenshots: 0 }, { coldAfterMs: -1 }, { filterDom: "yes" }, { frameLoopThreshold: 1 }]) {
      assert.throws(() => normalizeComputerUse(bad), /settings\.computerUse/);
    }
  });

  it("keeps other switches on a partial edit", () => {
    const live = validateConfig(raw({ filterDom: true }));
    const next = mergeEditableConfig({ ...live, runtime: {} }, { settings: { computerUse: { keepScreenshots: 3 } } });
    assert.equal(next.settings.computerUse.filterDom, true);
    assert.equal(next.settings.computerUse.keepScreenshots, 3);
  });
});

describe("unchanged screenshot dedup", () => {
  const on = { dedupScreenshots: true };

  it("stubs a repeat, naming the turn that shows it, and keeps everything else", () => {
    const body = history(["a", "a", "a", "b", "a"]);
    const copy = structuredClone(body);
    const out = run(body, on);
    assert.deepEqual(body, copy);
    assert.deepEqual(kinds(out), ["image", "unchanged screenshot", "unchanged screenshot", "image", "image"]);
    assert.match(resultAt(out, 2).text, /^\[unchanged screenshot, same as turn 1, blob:[0-9a-f]{16}\]$/);
    const id = /blob:([0-9a-f]{16})/.exec(resultAt(out, 1).text)[1];
    assert.equal(fs.readFileSync(path.join(blobDir, `${id}.txt`), "utf8"), `data:image/png;base64,${b64("a")}`);
    assert.deepEqual(out.messages.map((m) => m.content[0]?.id || m.content[0]?.tool_use_id), body.messages.map((m) => m.content[0]?.id || m.content[0]?.tool_use_id));
  });

  it("sends the same bytes for earlier turns as the history grows, and after a restart", () => {
    const first = run(history(["a", "a"]), on);
    const second = run(history(["a", "a", "b", "b"]), on);
    assert.equal(JSON.stringify(second.messages.slice(0, first.messages.length)), JSON.stringify(first.messages));
    resetComputerUse();
    assert.equal(JSON.stringify(run(history(["a", "a", "b", "b"]), on)), JSON.stringify(second));
  });

  it("leaves a running conversation alone when the setting is switched on", () => {
    const body = history(["a", "a"]);
    run(body, {});
    assert.equal(run(body, on), body);
  });

  it("keeps a cache marker on the replaced block", () => {
    const body = history(["a", "a"]);
    resultAt(body, 1).cache_control = { type: "ephemeral" };
    assert.deepEqual(resultAt(run(body, on), 1).cache_control, { type: "ephemeral" });
  });

  it("ignores images that are not screenshots", () => {
    const read = history(["a", "a"], { tool: "Read" });
    assert.equal(run(read, on), read);
    const pasted = { messages: [{ role: "user", content: [image("a")] }, { role: "user", content: [image("a")] }] };
    assert.equal(run(pasted, on), pasted);
  });

  it("never touches safeguards or fallback_check requests", () => {
    const guarded = { ...history(["a", "a"]), safeguards: {} };
    assert.equal(run(guarded, on), guarded);
    // The conversation stays untouched afterwards, so its bytes do not flip.
    const later = history(["a", "a"]);
    assert.equal(run(later, on), later);
    resetComputerUse();
    const check = { ...history(["a", "a"]), metadata: { user_id: JSON.stringify({ fallback_check: 1 }) } };
    assert.equal(run(check, on), check);
    assert.equal(checkVisualLoop(check, { headers, settings: { computerUse: { frameLoopThreshold: 2 } } }), null);
  });

  it("handles Chat Completions and Responses tool results", () => {
    const url = `data:image/png;base64,${b64("a")}`;
    const chat = { messages: [] };
    const responses = { input: [] };
    for (const id of ["c1", "c2"]) {
      chat.messages.push({ role: "assistant", tool_calls: [{ id, type: "function", function: { name: "browser_screenshot", arguments: "{}" } }] });
      chat.messages.push({ role: "tool", tool_call_id: id, content: [{ type: "image_url", image_url: { url } }] });
      responses.input.push({ type: "function_call", call_id: id, name: "mcp__playwright__browser_take_screenshot", arguments: "{}" });
      responses.input.push({ type: "function_call_output", call_id: id, output: [{ type: "input_image", image_url: url }] });
    }
    assert.match(run(chat, on).messages[3].content[0].text, /same as turn 1/);
    const part = run(responses, on).input[3].output[0];
    assert.equal(part.type, "input_text");
    assert.match(part.text, /same as turn 1/);
  });

  it("never rewrites a computer_call_output, which must stay a screenshot", () => {
    const input = [];
    for (const id of ["c1", "c2"]) {
      input.push({ type: "computer_call", call_id: id, action: { type: "click" } });
      input.push({ type: "computer_call_output", call_id: id, output: { type: "computer_screenshot", image_url: `data:image/png;base64,${b64("a")}` } });
    }
    const body = { input };
    assert.equal(run(body, { dedupScreenshots: true, keepScreenshots: 1 }), body);
    assert.ok(checkVisualLoop(body, { headers, settings: { computerUse: { frameLoopThreshold: 2 } } }));
  });

  it("bounds the lane store", () => {
    for (let i = 0; i < LANE_MAX + 20; i += 1) applyComputerUse(history(["a"]), { headers: { "x-claude-code-session-id": `s${i}` }, settings: {}, blobDir });
    assert.equal(computerUseLanes(), LANE_MAX);
  });
});

describe("cold-boundary screenshot pruning", () => {
  const keep = { keepScreenshots: 2 };
  const t0 = 1_000_000;

  it("never prunes a warm or first-seen conversation", () => {
    const body = history(["a", "b", "c", "d"]);
    assert.equal(run(body, keep, { now: t0 }), body);
    assert.equal(run(body, keep, { now: t0 + 60_000 }), body);
  });

  it("prunes after the cache went cold and replays only that on warm turns", () => {
    run(history(["a", "b", "c"]), keep, { now: t0 });
    const cold = run(history(["a", "b", "c", "d"]), keep, { now: t0 + HOUR });
    assert.deepEqual(kinds(cold), ["old screenshot pruned", "old screenshot pruned", "image", "image"]);
    assert.match(resultAt(cold, 0).text, /^\[old screenshot pruned, turn 1, blob:[0-9a-f]{16}\]$/);
    const warm = run(history(["a", "b", "c", "d", "e"]), keep, { now: t0 + HOUR + 1000 });
    assert.deepEqual(kinds(warm), ["old screenshot pruned", "old screenshot pruned", "image", "image", "image"]);
    assert.equal(JSON.stringify(warm.messages.slice(0, cold.messages.length)), JSON.stringify(cold.messages));
  });

  it("counts a screen and its repeats once, so a stub never points at a pruned image", () => {
    const settings = { keepScreenshots: 1, dedupScreenshots: true };
    run(history(["a", "b", "b"]), settings, { now: t0 });
    const cold = run(history(["a", "b", "b", "b"]), settings, { now: t0 + HOUR });
    assert.deepEqual(kinds(cold), ["old screenshot pruned", "image", "unchanged screenshot", "unchanged screenshot"]);
  });

  it("prunes the repeats of an old screen too when dedup is off", () => {
    run(history(["a", "a", "b"]), { keepScreenshots: 1 }, { now: t0 });
    assert.deepEqual(kinds(run(history(["a", "a", "b"]), { keepScreenshots: 1 }, { now: t0 + HOUR })), ["old screenshot pruned", "old screenshot pruned", "image"]);
  });

  it("prunes on the turn that follows a compaction", () => {
    run(history(["a", "b", "c", "d", "e"]), keep, { now: t0 });
    const compacted = history(["c", "d", "e"]);
    compacted.messages[0].content = "This session is being continued from a previous conversation. Summary: settings.";
    assert.deepEqual(kinds(run(compacted, keep, { now: t0 + 1000 })), ["old screenshot pruned", "image", "image"]);
  });

  it("errs warm when the provider cache may last longer", () => {
    assert.equal(coldAfter(history([]), {}), 6 * 60_000);
    assert.equal(coldAfter({ input: [] }, {}), HOUR + 60_000);
    assert.equal(coldAfter({ ...history([]), system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] }, {}), HOUR + 60_000);
    assert.ok(coldAfter(history([]), { cacheKeepWarm: { subscription: true } }) > HOUR);
    assert.equal(coldAfter(history([]), { computerUse: { coldAfterMs: 5 } }), 5);
  });
});

const tree = (rows = 30) => [
  "- generic [ref=e1]:",
  '  - navigation "Main" [ref=e2]:',
  ...Array.from({ length: rows }, (_, i) => `    - generic [ref=e${100 + i}]:\n      - link "Product number ${i}" [ref=e${200 + i}]\n      - img [ref=e${300 + i}]`),
  ...Array.from({ length: 6 }, (_, i) => `  - listitem [ref=e${400 + i}]`),
  ...Array.from({ length: 4 }, (_, i) => `  - button "Add to cart" [ref=e${500 + i}]`),
].join("\n");

describe("DOM filtering", () => {
  it("drops wrappers and repeats but never an interactive element", () => {
    const out = filterDomText(tree());
    assert.doesNotMatch(out, /- generic|- img/);
    assert.match(out, /\(5 identical lines omitted\)/);
    assert.equal(out.match(/Add to cart/g).length, 4);
    assert.equal(out.match(/Product number/g).length, 30);
    assert.match(filterDomText(`${tree()}\n  - generic [ref=e9] [cursor=pointer]`), /cursor=pointer/);
    const prose = "A paragraph.\n".repeat(40);
    assert.equal(filterDomText(prose), prose);
  });

  const snapshot = (text, name = "browser_snapshot") => ({
    model: "claude-sonnet-5-6",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "t0", name, input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: text }] },
    ],
  });
  const content = (body) => body.messages[2].content[0].content;

  it("spills the raw tree and ends with the spill marker", () => {
    const raw = tree();
    const out = content(run(snapshot(raw), { filterDom: true }));
    const id = /\[truncated; blob:([0-9a-f]{16}); read_blob id=blob:\1 mode=lines start_line=1 end_line=80\]$/.exec(out)[1];
    assert.equal(fs.readFileSync(path.join(blobDir, `${id}.txt`), "utf8"), raw);
    assert.equal(content(run(snapshot(raw), { filterDom: true })), out);
  });

  it("keeps the marker when the tree is over the size cap", () => {
    const body = { ...snapshot(tree(2000)), tools: [{ name: "mcp__stingyroute__read_blob" }] };
    const out = content(run(body, { filterDom: true }));
    assert.ok(out.length <= 12000);
    assert.match(out, /read_blob id=blob:[0-9a-f]{16} mode=lines start_line=1 end_line=80\]$/);
  });

  it("leaves other tools and small snapshots alone", () => {
    const other = snapshot(tree(), "Read");
    assert.equal(run(other, { filterDom: true }), other);
    const small = snapshot(tree(2));
    assert.equal(run(small, { filterDom: true }), small);
  });
});

describe("visual loop breaker", () => {
  const settings = (frameLoopThreshold) => ({ computerUse: { frameLoopThreshold } });
  const check = (body, n = 3) => checkVisualLoop(body, { headers, settings: settings(n) });
  const click = () => "left_click";

  it("trips on identical frames and shows on the dashboard", () => {
    assert.equal(check(history(["a", "a"])), null);
    const stop = check(history(["b", "a", "a", "a"]));
    assert.equal(stop.kind, "visual_loop");
    assert.match(stop.message, /identical 3 times/);
    assert.equal(agentGuardSnapshot().stops[0].kind, "visual_loop");
  });

  it("clears when the user types or another tool does work", () => {
    const body = history(["a", "a", "a"]);
    body.messages.push({ role: "assistant", content: "stopped" }, { role: "user", content: "try the other button" });
    assert.equal(check(body), null);
    const mixed = history(["a", "a", "a"]);
    mixed.messages.splice(5, 0, { role: "assistant", content: [{ type: "tool_use", id: "x", name: "Bash", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] });
    assert.equal(check(mixed), null);
  });

  it("trips on clicks or scrolls that ping-pong between two screens", () => {
    const scroll = { action: () => "scroll" };
    assert.match(check(history(["a", "b", "a", "b"], scroll), 4).message, /back and forth/);
    assert.equal(check(history(["a", "b", "a", "c"], scroll), 4), null);
    assert.equal(check(history(["a", "b", "a", "b"]), 4), null);
    assert.equal(check(history(["a", "b", "c", "d"], { action: click }), 4), null);
  });
});

describe("through the proxy", () => {
  let upstream;
  let proxy;
  let port;
  const seen = [];
  const originalLog = console.log;

  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  };

  const request = (url, headerSet, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers: { "content-type": "application/json", ...headerSet }, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

  const sub = (session) => ({ authorization: "Bearer sk-ant-oat01-TOKEN", "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": session });

  before(async () => {
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    await listen(upstream);
  });

  after(() => close(upstream));

  beforeEach(async () => {
    console.log = () => {};
    seen.length = 0;
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    const url = `http://127.0.0.1:${upstream.address().port}`;
    proxy = createProxyServer({
      settings: { ...DEFAULT_SETTINGS, subscriptionPassthrough: { claude: true, codex: false, cacheSafeOnly: true, offloadHints: { enabled: false } }, computerUse: { dedupScreenshots: true, frameLoopThreshold: 3 } },
      profiles: { auto: { waterfall: [] } },
      providers: [],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", maxBodyBytes: 1e6, blobSpilloverDir: blobDir, dailyBudgetDefault: 1, anthropicPassthroughUrl: url },
    });
    port = await listen(proxy);
  });

  afterEach(async () => {
    console.log = originalLog;
    await close(proxy);
    flushStateSync();
  });

  it("rewrites only the repeated image on the subscription passthrough", async () => {
    const body = { ...history(["a", "a"]), tools: [{ type: "computer_20251124", name: "computer", display_width_px: 800, display_height_px: 600 }] };
    const res = await request("/v1/messages", sub("p1"), body);
    assert.equal(res.status, 200);
    const sent = JSON.parse(seen[0].body);
    const expected = structuredClone(body);
    expected.messages[4].content[0].content[0] = { type: "text", text: resultAt(sent, 1).text };
    assert.match(resultAt(sent, 1).text, /^\[unchanged screenshot, same as turn 1, blob:/);
    assert.equal(seen[0].body, JSON.stringify(expected));
    assert.equal(seen[0].headers["anthropic-beta"], "oauth-2025-04-20");
  });

  it("answers a visual loop with a final 429 and lets other agents run", async () => {
    const res = await request("/v1/messages", sub("p2"), history(["a", "a", "a"]));
    assert.equal(res.status, 429);
    assert.equal(res.headers["x-should-retry"], "false");
    assert.equal(JSON.parse(res.text).error.type, "rate_limit_error");
    assert.equal(seen.length, 0);
    assert.equal(loadState().totals.loopsBlocked, 1);
    assert.equal((await request("/v1/messages", sub("p3"), history(["a", "b"]))).status, 200);
    assert.equal(loadState().totals.loopsBlocked, 1);
  });

  it("forwards a safeguards request byte for byte", async () => {
    const body = { ...history(["a", "a", "a"], { action: (i) => `screenshot_${i}` }), safeguards: { mode: "x" } };
    assert.equal((await request("/v1/messages", sub("p4"), body)).status, 200);
    assert.equal(seen[0].body, JSON.stringify(body));
  });
});
