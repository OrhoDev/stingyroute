import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  CU_LIMITS, anthropicImageTokens, cuStats, geminiImageTokens, imageDimensions, observeComputerUse, openaiImageTokens, readRequest, resetCuTelemetry,
} from "../src/cu-telemetry.js";
import { ARRIVAL_MIN_CHARS, filterResult } from "../src/arrival-filters.js";
import { DEFAULT_SETTINGS, normalizeCacheBoosters } from "../src/config.js";
import { checkPort } from "../src/doctor.js";
import { confirmedLoop } from "../src/passthrough-claude.js";
import { flushStateSync, loadState, resetMemoryForTests, setCooldown, setStatePath } from "../src/state.js";
import { skipReason } from "../src/router.js";
import { isOneShotScreenshot } from "../src/cache-boosters.js";
import { filterDomText } from "../src/dom-filter.js";
import { checkHistoryLoop, checkResponseLoop } from "../src/loop-guard.js";
import { SNAPSHOTS, freefallTurns, jpeg, playwrightTurns, png, retinaTurns, runPhase4, runSession, toolsetTurns, webp } from "../bench/phase4.js";

const HEADERS = { "anthropic-version": "2023-06-01", "x-claude-code-session-id": "s1" };
const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
const call = (id, name = "computer") => ({ role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] });
const result = (id, ...content) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const loop = (...shots) => shots.flatMap((shot, i) => [call(`t${i}`), result(`t${i}`, image(shot))]);
const request = (messages, extra = {}) => ({ model: "claude-sonnet-5-6", tools: [{ name: "computer" }], messages: [{ role: "user", content: "go" }, ...messages], ...extra });
const observe = (body, extra = {}, status = 200) => observeComputerUse({ headers: HEADERS, client: body, ...extra }, status);
const only = () => cuStats().sessions[0];
const kinds = () => cuStats().findings.map((finding) => finding.kind);

beforeEach(resetCuTelemetry);
afterEach(resetCuTelemetry);

describe("image headers", () => {
  it("reads PNG, JPEG and WebP sizes", () => {
    const size = { width: 1920, height: 1080 };
    for (const data of [png(1920, 1080), jpeg(1920, 1080), webp(1920, 1080, "VP8 "), webp(1920, 1080, "VP8L"), webp(1920, 1080, "VP8X")]) {
      assert.deepEqual(imageDimensions(data), size);
    }
  });

  it("finds a JPEG size behind more metadata than the header read", () => {
    assert.deepEqual(imageDimensions(jpeg(800, 600, 0, 200_000)), { width: 800, height: 600 });
  });

  it("answers null for anything else", () => {
    for (const data of ["", "AAAA", Buffer.from("GIF89a-not-read").toString("base64"), png(0, 10), undefined, 7]) assert.equal(imageDimensions(data), null);
  });

  it("survives every truncation and corrupt headers", () => {
    const size = { width: 1920, height: 1080 };
    for (const data of [png(1920, 1080), jpeg(1920, 1080, 0, 100), webp(1920, 1080, "VP8 "), webp(1920, 1080, "VP8L"), webp(1920, 1080, "VP8X")]) {
      const raw = Buffer.from(data, "base64");
      for (let length = 0; length < raw.length; length += 1) {
        const found = imageDimensions(raw.subarray(0, length).toString("base64"));
        if (found) assert.deepEqual(found, size, `${length} bytes`);
      }
    }
    const broken = (data, at) => {
      const raw = Buffer.from(data, "base64");
      raw[at] ^= 0xff;
      return raw.toString("base64");
    };
    assert.equal(imageDimensions(broken(webp(1920, 1080, "VP8 "), 23)), null);
    assert.equal(imageDimensions(broken(webp(1920, 1080, "VP8L"), 20)), null);
    assert.equal(imageDimensions(png(0xffffffff, 0xffffffff)), null);
    // Zero-length segments and endless fill bytes must still end.
    assert.equal(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from("ffe00000".repeat(500), "hex")]).toString("base64")), null);
    assert.equal(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(100_000, 0xff)]).toString("base64")), null);
  });

  it("never estimates zero tokens for a sliver", () => {
    assert.ok(anthropicImageTokens(65535, 1, "claude-opus-5-6") > 0);
    assert.ok(openaiImageTokens(65535, 1, "low") > 0);
  });
});

describe("image token formulas", () => {
  it("matches the Anthropic 28 px patch figures", () => {
    const expect = [[1280, 720, 1196], [1280, 800, 1334], [1440, 900, 1716], [1512, 982, 1944], [1920, 1080, 2691], [2560, 1440, 4784], [3840, 2160, 4784]];
    for (const [w, h, tokens] of expect) assert.equal(anthropicImageTokens(w, h, "claude-opus-5-6"), tokens, `${w}x${h}`);
  });

  it("uses the standard tier before Claude 4.7", () => {
    for (const model of ["claude-sonnet-4-5", "claude-3-5-sonnet-20241022", "claude-opus-4-1", "claude-sonnet-4-20250514"]) {
      assert.ok(anthropicImageTokens(1920, 1080, model) <= 1568, model);
    }
    for (const model of ["claude-opus-4-7", "claude-haiku-5.5"]) assert.equal(anthropicImageTokens(1920, 1080, model), 2691, model);
  });

  it("matches the OpenAI 32 px patch figures", () => {
    const expect = [[1280, 720, 1104], [1280, 800, 1200], [1440, 900, 1566], [1600, 900, 1740], [1920, 1080, 2448], [2560, 1440, 4320], [3840, 2160, 9792]];
    for (const [w, h, tokens] of expect) assert.equal(openaiImageTokens(w, h), tokens, `${w}x${h}`);
    assert.ok(openaiImageTokens(3840, 2160, "high") <= 3000);
    assert.ok(openaiImageTokens(3840, 2160, "low") <= Math.ceil(256 * 1.2));
  });
});

describe("Gemini screenshots", () => {
  it("counts 258 tokens per 768 px tile", () => {
    const expect = [[1, 1, 258], [384, 384, 258], [768, 768, 258], [769, 768, 516], [1280, 720, 516], [1280, 800, 1032], [1920, 1080, 1548]];
    for (const [w, h, tokens] of expect) assert.equal(geminiImageTokens(w, h), tokens, `${w}x${h}`);
  });

  it("measures a Gemini vision turn sent as Chat or native Gemini", () => {
    const data = png(1280, 800);
    const bodies = [
      { model: "gemini-2.5-flash", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] }] },
      { model: "google/gemini-3-flash", contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data } }] }] },
    ];
    for (const body of bodies) {
      resetCuTelemetry();
      const usage = { model: body.model, turn: { model: body.model, inputTokens: 2064, outputTokens: 5 }, providers: [], fallback: {} };
      observeComputerUse({ headers: {}, client: body, usage }, 200);
      const row = only();
      assert.deepEqual([row.imageTokens, row.imageInputTokens, row.unmeasuredImages, row.lastWidth, row.lastHeight], [1032, 1032, 0, 1280, 800], body.model);
      assert.equal(row.imageShareOfInputTokens, 0.5);
    }
  });

  it("leaves a model with no formula unmeasured", () => {
    observe(request(loop(png(1280, 800)), { model: "mystery-vision" }), { headers: { "x-session-id": "m" } });
    assert.deepEqual([only().imageTokens, only().unmeasuredImages], [0, 1]);
  });
});

describe("request reading", () => {
  const data = png(1280, 800);
  const url = `data:image/png;base64,${data}`;

  it("reads screenshots in Chat, Responses and Gemini shapes", () => {
    const bodies = [
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] },
      { input: [{ type: "computer_call", call_id: "c" }, { type: "computer_call_output", call_id: "c", output: { type: "computer_screenshot", image_url: url } }] },
      { input: [{ type: "function_call", call_id: "f", name: "exec_js" }, { type: "function_call_output", call_id: "f", output: [{ type: "input_image", image_url: url }] }] },
      { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data } }] }] },
    ];
    for (const body of bodies) assert.deepEqual(readRequest(body).images.map((item) => item.data), [data]);
  });

  it("marks only what follows the latest model turn as arriving", () => {
    const { images } = readRequest(request(loop(png(10, 10, 1), png(10, 10, 2))));
    assert.deepEqual(images.map((item) => item.arrived), [false, true]);
  });
});

describe("session counts", () => {
  it("counts each screenshot once although the client resends its history", () => {
    const shots = [png(1280, 800, 1), png(1280, 800, 1), png(1280, 800, 2)];
    for (let turn = 1; turn <= shots.length; turn += 1) observe(request(loop(...shots.slice(0, turn))));
    assert.deepEqual([only().requests, only().screenshotsSent, only().uniqueScreenshots, only().repeatedScreenshots], [3, 3, 2, 1]);
    assert.equal(only().imageTokens, 3 * 1334);
  });

  it("counts arriving snapshot bytes and ignores ordinary tool text", () => {
    const tree = 'link "Docs" [ref_1]';
    observe(request([call("a", "read_page"), result("a", { type: "text", text: tree }), call("b", "Bash"), result("b", { type: "text", text: "exit 0" })]));
    assert.equal(cuStats().totals.snapshotBytes, 0, "an earlier result is not counted again");
    observe(request([call("a", "read_page"), result("a", { type: "text", text: tree })]));
    assert.equal(cuStats().totals.snapshotBytes, Buffer.byteLength(tree));
  });

  it("keeps nothing for failed requests, plain chats or the off switch", () => {
    observe(request(loop(png(10, 10))), {}, 429);
    observe(request([]));
    process.env.STINGYROUTE_CU_TELEMETRY = "off";
    try {
      observe(request(loop(png(10, 10))));
    } finally {
      delete process.env.STINGYROUTE_CU_TELEMETRY;
    }
    assert.equal(cuStats().sessions.length, 0);
  });

  it("is bounded", () => {
    for (let i = 0; i < CU_LIMITS.sessions + 5; i += 1) observeComputerUse({ headers: { "x-session-id": `s${i}` }, client: request(loop(png(10, 10))) }, 200);
    assert.equal(cuStats().sessions.length, CU_LIMITS.sessions);
  });

  it("does not change the request", () => {
    const body = request(loop(png(3840, 2160)));
    const before = JSON.stringify(body);
    observe(body);
    assert.equal(JSON.stringify(body), before);
  });

  it("splits input cost with history images at the cache-read rate", () => {
    const usage = { model: "claude-sonnet-5-6", turn: { model: "claude-sonnet-5-6", inputTokens: 100, cacheReadTokens: 10_000, cacheWriteTokens: 0, outputTokens: 5 }, providers: [], fallback: {} };
    observe(request(loop(png(1280, 800, 1), png(1280, 800, 2))), { usage });
    const row = only();
    assert.equal(row.imageInputTokens, 2668);
    assert.ok(row.imageShareOfInputCost > 0 && row.imageShareOfInputCost <= 1);
    assert.ok(row.imageShareOfInputCost !== row.imageShareOfInputTokens);
  });
});

describe("coordinate-safety warnings", () => {
  it("warns about an oversized screenshot", () => {
    observe(request(loop(png(2880, 1800))));
    assert.deepEqual(kinds(), ["oversized"]);
  });

  it("stays quiet at supported sizes that do not change", () => {
    observe(request(loop(png(1920, 1080, 1), png(1920, 1080, 2))));
    observe(request(loop(png(2560, 1440, 1))), { headers: { ...HEADERS, "x-claude-code-session-id": "s2" } });
    assert.deepEqual(kinds(), []);
  });

  it("names a doubling as Retina and any other change as a size change", () => {
    const [small, double, other] = [png(640, 400), png(1280, 800), png(1000, 700)];
    observe(request(loop(small)));
    observe(request(loop(small, double)));
    assert.deepEqual(kinds(), ["retina"]);
    observe(request(loop(small, double, other)));
    assert.deepEqual(kinds(), ["retina", "dimension-change"]);
  });

  it("compares with the declared display width", () => {
    observe(request(loop(png(2048, 1536)), { tools: [{ type: "computer_20251124", name: "computer", display_width_px: 1024, display_height_px: 768 }] }));
    assert.deepEqual(kinds(), ["retina"]);
  });

  it("leaves zoom crops and attached pictures out", () => {
    observe(request([...loop(png(1280, 800)), call("z", "zoom"), result("z", image(png(300, 200)))]));
    observe(request([{ role: "assistant", content: "ok" }, { role: "user", content: [image(png(4000, 3000))] }]));
    assert.deepEqual(kinds(), []);
  });
});

describe("prompt-cache advice for stateless planners", () => {
  const planner = (extra = {}) => ({ model: "claude-haiku-5.5", system: "Plan one command per line.", messages: [{ role: "user", content: [image(png(1280, 800))] }], ...extra });
  const headers = { "anthropic-version": "2023-06-01", "user-agent": "python-httpx" };

  it("needs a repeat", () => {
    observeComputerUse({ headers, client: planner() }, 200);
    assert.equal(only().cacheAdvice, null);
    observeComputerUse({ headers, client: planner() }, 200);
    assert.equal(only().cacheAdvice.requests, 2);
    assert.deepEqual(kinds(), ["cache-control"]);
  });

  it("stays quiet when the client marks the prompt", () => {
    const system = [{ type: "text", text: "Plan.", cache_control: { type: "ephemeral" } }];
    for (let i = 0; i < 3; i += 1) observeComputerUse({ headers, client: planner({ system }) }, 200);
    assert.deepEqual(kinds(), []);
  });

  it("says what StingyRoute itself marked upstream", () => {
    const marker = { type: "ephemeral" };
    const cases = [
      [planner({ system: [{ type: "text", text: "x", cache_control: marker }] }), "system", /added a breakpoint to the system prompt/],
      [planner({ cache_control: marker }), "request", /for its end only/],
      [planner(), null, /has not changed the request/],
    ];
    for (const [upstream, where, message] of cases) {
      resetCuTelemetry();
      for (let i = 0; i < 2; i += 1) observeComputerUse({ headers, client: planner(), upstream }, 200);
      assert.equal(only().cacheAdvice.upstreamMarker, where);
      assert.match(only().cacheAdvice.message, message);
    }
  });
});

describe("ref-safe arrival filtering", () => {
  const records = (extra) => JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ id: i, label: `row ${i} of the listing`, ...extra(i) })));

  it("still samples ordinary records", () => {
    assert.ok(filterResult(records(() => ({})), { name: "mcp__db__list" }));
  });

  it("leaves records that carry refs whole", () => {
    for (const extra of [(i) => ({ ref: `e${i}` }), (i) => ({ ref: `ref_${i}` }), (i) => ({ text: `button [ref=e${i}]` }), (i) => ({ text: `link [ref_${i}]` })]) {
      assert.equal(filterResult(records(extra), { name: "mcp__playwright__browser_evaluate" }), null);
    }
  });

  it("leaves snapshots and diffs whole under any tool name", () => {
    const noise = "npm http fetch GET 200 https://registry.example/pkg 12ms\n".repeat(60);
    for (const text of [...SNAPSHOTS.map((step) => step.text), "### Snapshot changes since r4\n- None"]) {
      const padded = `${noise}${text}`;
      assert.ok(padded.length > ARRIVAL_MIN_CHARS);
      for (const name of ["mcp__playwright__browser_run_tests", "read_page", "Bash"]) {
        assert.equal(filterResult(padded, { name, arguments: name === "Bash" ? { command: "npm test" } : {} }), null);
      }
    }
  });

  it("forwards every snapshot byte for byte on the API-key route", async () => {
    const turns = playwrightTurns((session) => ({ "content-type": "application/json", "anthropic-version": "2023-06-01", "x-claude-code-session-id": session }));
    const { results } = await runSession(turns, { sub: false, env: { STINGYROUTE_ARRIVAL_FILTERS: "1" } });
    const sent = results.at(-1).sent.body;
    for (const step of SNAPSHOTS) assert.ok(sent.includes(JSON.stringify(step.text).slice(1, -1)), step.tool);
  });
});

describe("Anthropic screen tools on API keys", () => {
  const api = { sub: false, native: true };
  const changed = (turn, edit) => ({ ...turn, body: JSON.stringify(edit(JSON.parse(turn.body))) });

  it("go to Anthropic byte for byte with the configured key, streaming included", async () => {
    const turns = toolsetTurns().map((turn) => changed(turn, (body) => ({ ...body, stream: true })));
    const { results } = await runSession(turns, api);
    for (const r of results) {
      assert.equal(r.response.status, 200);
      assert.equal(r.sent.body, r.turn.body);
      assert.equal(r.sent.headers["x-api-key"], "bench-anthropic-key");
    }
  });

  it("covers browser toolsets, the dated computer tool and a history without the declaration", async () => {
    const [base] = toolsetTurns();
    const turns = [[{ type: "browser_toolset_20260801" }], [{ type: "computer_20251124", name: "computer" }], undefined]
      .map((tools) => changed(base, (body) => ({ ...body, tools })));
    const { results } = await runSession(turns, api);
    results.forEach((r) => assert.equal(r.sent.body, r.turn.body));
  });

  it("is refused, not translated, without an Anthropic provider", async () => {
    const { results } = await runSession(toolsetTurns().slice(0, 1), { sub: false });
    assert.equal(results[0].response.status, 400);
    assert.match(results[0].response.text, /api\.anthropic\.com/);
    assert.equal(results[0].sent, null);
  });

  it("still stops an identical screen, and still applies opt-in dedup", async () => {
    const same = toolsetTurns().slice(0, 3).map((turn) => changed(turn, (body) => {
      for (const message of body.messages) {
        for (const block of Array.isArray(message.content) ? message.content : []) if (block.type === "tool_result") block.content[0].source.data = png(1280, 800, 9);
      }
      return body;
    }));
    const stopped = await runSession(same, api);
    assert.match(stopped.results[2].response.text, /BLOCKED: Loop detected/);
    assert.equal(stopped.results[2].sent, null);
    const deduped = await runSession(same.slice(0, 2), { ...api, settings: { computerUse: { dedupScreenshots: true } } });
    assert.match(deduped.results[1].sent.body, /unchanged screenshot, same as turn 1/);
    assert.match(deduped.results[1].sent.body, /"toolset_name":"computer"/);
  });
});

describe("Anthropic screen tools: loops and budget", () => {
  const press = (ids, name = "key") => ids.map((id) => ({ type: "tool_use", id, name, toolset_name: "computer", input: { text: "Tab" } }));
  const ok = (ids) => ids.map((id) => ({ type: "tool_result", tool_use_id: id, toolset_name: "computer", content: [{ type: "text", text: "OK" }] }));
  const turn = (...ids) => [{ role: "assistant", content: press(ids) }, { role: "user", content: ok(ids) }];

  it("takes one batch of repeated keys as one step, and repeated batches as a loop", () => {
    const start = { role: "user", content: "go" };
    assert.equal(confirmedLoop([start, ...turn("a", "b", "c", "d")], {}).blocked, false);
    assert.equal(confirmedLoop([start, ...turn("a", "b"), ...turn("c", "d")], {}).blocked, false);
    assert.equal(confirmedLoop([start, ...turn("a", "b"), ...turn("c", "d"), ...turn("e", "f")], {}).blocked, true);
  });

  it("keeps every other byte when a screenshot is replaced", async () => {
    const turns = toolsetTurns().slice(0, 2).map((item) => {
      const body = JSON.parse(item.body);
      for (const message of body.messages) for (const block of Array.isArray(message.content) ? message.content : []) if (block.type === "tool_result") block.content[0].source.data = png(1280, 800, 9);
      return { ...item, body: JSON.stringify(body).replace('"input":{}', '"input":{"n":12345678901234567890}') };
    });
    const { results } = await runSession(turns, { sub: false, native: true, settings: { computerUse: { dedupScreenshots: true } } });
    assert.match(results[1].sent.body, /unchanged screenshot, same as turn 1/);
    assert.match(results[1].sent.body, /"n":12345678901234567890/);
  });

  it("checks the spend caps even while the provider is cooling down", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-p4-audit-"));
    process.env.P4_AUDIT_KEY = "k";
    setStatePath(path.join(dir, "state.json"));
    resetMemoryForTests();
    try {
      const provider = { id: "claude", dialect: "anthropic", model: "claude-sonnet-5-6", apiKeyEnv: "P4_AUDIT_KEY", inputCostPer1M: 2, outputCostPer1M: 10 };
      const state = loadState();
      setCooldown(state, "claude", Date.now() + 60_000, 0);
      const ctx = { config: { settings: DEFAULT_SETTINGS, runtime: {}, providers: [provider] }, profile: { dailyBudgetUsd: 0, requireVision: true }, profileName: "auto", agent: "default", state, now: Date.now(), headers: {}, estimatedTokens: 10, routingMode: "free-first" };
      assert.notEqual(skipReason(provider, ctx), "budget");
      assert.equal(skipReason(provider, { ...ctx, moneyOnly: true }), "budget");
    } finally {
      delete process.env.P4_AUDIT_KEY;
      flushStateSync();
      setStatePath(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops an identical screen on a routed Chat Completions loop with dedup on", async () => {
    const { chatLoop } = await import("../bench/phase4.js");
    const { results } = await runSession(chatLoop(3), { sub: false, path: "/v1/chat/completions", settings: { computerUse: { dedupScreenshots: true } } });
    assert.match(results[2].response.text, /BLOCKED: Loop detected/);
    assert.equal(results[2].sent, null);
  });
});

describe("loop guard on screen tools", () => {
  const history = (name, results) => results.flatMap((content, i) => [
    { role: "assistant", tool_calls: [{ id: `c${i}`, function: { name, arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${i}`, content },
  ]);
  const next = (name) => ({ choices: [{ message: { tool_calls: [{ function: { name, arguments: "{}" } }] } }] });

  it("counts only repeats that returned the same result", () => {
    assert.equal(checkHistoryLoop(history("screenshot", ["a", "b", "c"]), {}).blocked, false);
    assert.equal(checkHistoryLoop(history("screenshot", ["a", "a", "a"]), {}).blocked, true);
    assert.equal(checkResponseLoop(history("computer", ["a", "b"]), next("computer"), {}).blocked, false);
    assert.equal(checkResponseLoop(history("computer", ["a", "a"]), next("computer"), {}).blocked, true);
  });

  it("ignores a cache marker that moved", () => {
    const marked = [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }];
    assert.equal(checkHistoryLoop(history("screenshot", [[{ type: "text", text: "a" }], [{ type: "text", text: "a" }], marked]), {}).blocked, true);
  });

  it("is unchanged for other tools", () => {
    assert.equal(checkHistoryLoop(history("Bash", ["a", "b", "c"]), {}).blocked, true);
  });

  it("lets a function-tool screenshot loop run on API keys while the screen changes", async () => {
    const turns = toolsetTurns().map((turn) => ({ ...turn, body: turn.body.replaceAll(',"toolset_name":"computer"', "").replace('{"type":"computer_toolset_20260801"}', '{"name":"screenshot","input_schema":{"type":"object"}}') }));
    const { results } = await runSession(turns, { sub: false });
    results.forEach((r) => assert.ok(r.sent && !r.response.text.includes("BLOCKED")));
  });
});

describe("cache marker for one-shot screenshot requests", () => {
  const shot = { role: "user", content: [{ type: "image" }, { type: "text", text: "go" }] };

  it("recognizes only a stateless screenshot question", () => {
    assert.equal(isOneShotScreenshot({ system: "s", messages: [shot] }), true);
    for (const body of [{ messages: [shot] }, { system: "s", messages: [shot], tools: [{}] }, { system: "s", messages: [shot, shot] }, { system: "s", messages: [{ role: "user", content: "text" }] }]) {
      assert.equal(isOneShotScreenshot(body), false);
    }
  });

  it("is not added by default, so a one-off call never pays for a cache write", async () => {
    assert.equal(normalizeCacheBoosters({}).oneShotScreenshotCache, false);
    const { results } = await runSession(freefallTurns(), { sub: false });
    for (const r of results) assert.doesNotMatch(r.sent.body, /cache_control/);
  });

  it("still marks a conversation that goes past its first turn", async () => {
    const [turn] = freefallTurns();
    const body = JSON.parse(turn.body);
    body.messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "next" });
    const { results } = await runSession([{ ...turn, body: JSON.stringify(body) }], { sub: false });
    assert.match(results[0].sent.body, /cache_control/);
  });

  it("goes on the system block when switched on, with the request's end left unmarked", async () => {
    const { results } = await runSession(freefallTurns(), { sub: false, settings: { cacheBoosters: { oneShotScreenshotCache: true } } });
    for (const r of results) {
      const sent = JSON.parse(r.sent.body);
      assert.equal(sent.cache_control, undefined);
      assert.equal(JSON.stringify(sent).match(/cache_control/g).length, 1);
      assert.deepEqual(sent.system.at(-1).cache_control, { type: "ephemeral" });
    }
  });
});

describe("DOM filter keeps every ref", () => {
  it("lists the refs of dropped wrappers and collapsed lines", () => {
    const tree = [
      ...Array.from({ length: 30 }, (_, i) => `- generic [ref=e${i}]:\n  - link "Item ${i}" [ref=e${100 + i}]`),
      ...Array.from({ length: 6 }, (_, i) => `- listitem [ref=e${200 + i}]`),
    ].join("\n");
    const out = filterDomText(tree);
    assert.ok(out.length < tree.length * 0.9);
    for (const ref of tree.match(/\[ref=e\d+\]/g)) assert.ok(out.includes(ref), ref);
  });

  it("leaves a Playwright diff whole", () => {
    const diff = `Snapshot changes since r1\n${Array.from({ length: 30 }, () => "- generic [ref=e1]").join("\n")}`;
    assert.equal(filterDomText(diff), diff);
  });
});

describe("through the proxy", () => {
  it("passes every Phase 4 bench check", async () => {
    const log = console.log;
    const lines = [];
    console.log = (line) => lines.push(String(line));
    try {
      assert.equal(await runPhase4(), 0, lines.join("\n"));
    } finally {
      console.log = log;
    }
  });

  it("counts routed API traffic and reports an image share of input cost", async () => {
    const { stats } = await runSession(freefallTurns(), { sub: false });
    assert.equal(stats.computerUse.totals.screenshotsSent, 5);
    assert.ok(stats.computerUse.totals.imageShareOfInputCost > 0);
    assert.equal(stats.computerUse.estimated, true);
  });

  it("forwards oversized screenshots unchanged", async () => {
    const turns = retinaTurns();
    const { results } = await runSession(turns);
    results.forEach((r) => assert.equal(r.sent.body, r.turn.body));
  });
});

describe("doctor and dashboard", () => {
  it("doctor reads computer-use warnings from the running proxy", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ totals: {}, quotas: {}, budgetCaps: [], computerUse: { findings: [{ level: "warn", message: "screenshot warning" }] } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const found = await checkPort(server.address().port);
      assert.deepEqual(found.findings.map((item) => item.message), ["screenshot warning"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("dashboard renders the computer-use fold", () => {
    const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
    assert.match(html, /id="cuFold"/);
    assert.match(html, /renderComputerUse\(data\);/);
    assert.match(html, /image share of input cost/);
  });
});
