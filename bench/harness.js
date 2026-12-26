// Offline replay: a real StingyRoute proxy between a fixture client and fake upstreams on loopback.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createProxyServer } from "../src/server.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { resetMemoryForTests, setStatePath, flushStateSync } from "../src/state.js";
import { resetCacheBoosterPins } from "../src/cache-boosters.js";
import { resetCompactionGuard } from "../src/loop-guard.js";
import { resetAffinity } from "../src/affinity.js";
import { resetCredentialPools } from "../src/credential-pool.js";
import { resetLineDedup } from "../src/line-dedup.js";
import { resetSystemSplit } from "../src/system-split.js";
import { rateCard } from "../src/pricing.js";
import { resetArrivalFilters } from "../src/arrival-filters.js";
import { resetOpenAiRetention } from "../src/ttl-advisor.js";

// The model behind every OpenAI-format fixture. Its list price is in src/pricing.js.
export const OPENAI_MODEL = "gpt-6.1-terra";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
};

export const SSE_REPLY = [
  `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n`,
  `event: ping\ndata: {"type": "ping"}\n\n`,
  `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bench_reply_01","name":"Bash","input":{}}}\n\n`,
  `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
  `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","safeguard_results":{"tool_use":{"toolu_bench_reply_01":{"flagged":false}}}}}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
].join("");

function reply(entry, res) {
  const stream = /"stream": ?true/.test(entry.body);
  if (entry.url.includes("chat/completions")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ id: "c1", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  }
  if (stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    return res.end(SSE_REPLY);
  }
  res.writeHead(200, { "content-type": "application/json" });
  return res.end(JSON.stringify({ id: "msg_2", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } }));
}

export function fakeUpstream(respond = reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      respond(entry, res);
    });
  });
  return { server, seen };
}

export function benchConfig(upstreamPort, dir, settings = {}, extra = {}) {
  const origin = `http://127.0.0.1:${upstreamPort}`;
  const base = { supportsTools: true, supportsVision: true, supportsSystemRole: true, enabled: true, resetUtcHour: 0, isFree: false, inputCostPer1M: 2, outputCostPer1M: 10 };
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      requestTimeoutMs: 5000,
      subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: true, codex: true },
      agentGuard: { ...DEFAULT_SETTINGS.agentGuard, maxRequestsPerMinute: 0 },
      ...settings,
    },
    profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1000, waterfall: extra.waterfall || ["claude", "oa"] } },
    providers: extra.providers || [
      { ...base, id: "claude", dialect: "anthropic", baseUrl: origin, apiKeyEnv: "BENCH_ANTHROPIC_KEY", model: "claude-sonnet-5-6", cachedInputCostPer1M: 0.1, modelPrefixes: ["claude-"] },
      { ...base, id: "oa", dialect: "openai", baseUrl: `${origin}/v1`, apiKeyEnv: "BENCH_OPENAI_KEY", model: OPENAI_MODEL, modelPrefixes: ["gpt-"] },
    ],
    runtime: {
      host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 8e6, dailyBudgetDefault: 1000,
      blobSpilloverDir: path.join(dir, "blobs"), anthropicPassthroughUrl: origin, codexPassthroughUrl: origin,
    },
  };
}

export function resetAll() {
  resetMemoryForTests();
  resetCacheBoosterPins();
  resetCompactionGuard();
  resetAffinity();
  resetCredentialPools();
  resetLineDedup();
  resetSystemSplit();
  resetArrivalFilters();
  resetOpenAiRetention();
}

export function send(port, url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "POST", path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

const URLS = { "claude-sub": "/v1/messages?beta=true", "codex-sub": "/v1/responses", "api-anthropic": "/v1/messages", "api-openai": "/v1/chat/completions" };

// The Claude API route and the subscription share /v1/messages, told apart by the bearer token.
const routeSettings = (mode) => (mode.startsWith("api-") ? { subscriptionPassthrough: { ...DEFAULT_SETTINGS.subscriptionPassthrough, claude: false, codex: false } } : {});

// Replays one fixture through a fresh proxy and returns what the upstream and the client received, per turn. The TTL
// logic sees the fixture's own clock. `fixture.reply` replaces the canned upstream answer, and the returned array
// carries the final /api/stats as `stats`.
export async function replay(fixture, settings = {}, env = {}) {
  resetAll();
  const saved = Object.keys(env).map((name) => [name, process.env[name]]);
  Object.assign(process.env, env);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-bench-"));
  setStatePath(path.join(dir, "state.json"));
  process.env.BENCH_ANTHROPIC_KEY = "bench-anthropic-key";
  process.env.BENCH_OPENAI_KEY = "bench-openai-key";
  const { reply: canned } = fixture;
  const upstream = fakeUpstream(canned ? (entry, res) => {
    res.writeHead(200, { "content-type": canned.type });
    res.end(canned.text);
  } : reply);
  const upstreamPort = await listen(upstream.server);
  const config = benchConfig(upstreamPort, dir, { ...routeSettings(fixture.mode), ...settings });
  // The API-key auto-mode route only accepts Anthropic's own host. Its bytes still go to the loopback upstream,
  // through runtime.anthropicPassthroughUrl, so only guarded fixtures may set this.
  if (fixture.nativeAnthropic) config.providers[0].baseUrl = "https://api.anthropic.com";
  let clock = Date.now();
  const startedAt = clock;
  config.runtime.keepWarmClock = { now: () => clock };
  const proxy = createProxyServer(config);
  const port = await listen(proxy);
  const log = console.log;
  console.log = () => {};
  const out = [];
  try {
    for (const turn of fixture.turns) {
      clock = startedAt + turn.at * 1000;
      const before = upstream.seen.length;
      const response = await send(port, URLS[fixture.mode], turn.headers, turn.body);
      if (response.status !== 200 || upstream.seen.length !== before + 1) throw new Error(`${fixture.name}: turn failed with ${response.status} ${response.text.slice(0, 300)}`);
      out.push({ turn, sent: upstream.seen.at(-1), response });
    }
    out.stats = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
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
  return out;
}

export const unmarked = (value) => JSON.stringify(value, (name, child) => (name === "cache_control" ? undefined : child));

// Every turn of a lane must resend what the turn before it sent, apart from where the cache markers sit.
export function prefixBreaks(results) {
  const last = new Map();
  const breaks = [];
  results.forEach(({ turn, sent }, index) => {
    const body = JSON.parse(sent.body);
    const textOfBlocks = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : content);
    const items = (body.messages || body.input).map((item) => unmarked(item.content === undefined ? item : { ...item, content: textOfBlocks(item.content) }));
    const head = unmarked([body.tools, typeof body.system === "string" ? body.system : body.system?.map((b) => b.text).join(""), body.instructions]);
    const prev = last.get(turn.lane);
    if (prev && (prev.head !== head || prev.items.some((item, i) => item !== items[i]))) breaks.push(index);
    last.set(turn.lane, { head, items });
  });
  return breaks;
}

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const tokens = (chars) => Math.ceil(chars / 4);

// The request as prompt-cache segments in prefix order. `mark` carries a breakpoint and its TTL in seconds.
function segments(body) {
  const out = [];
  const add = (value, mark) => {
    const { cache_control: control, ...rest } = typeof value === "object" && value ? value : { type: "text", text: String(value ?? "") };
    const text = rest.type === "text" || rest.type === "input_text" ? rest.text : JSON.stringify(rest);
    const cache = control || mark;
    out.push({ text, ttl: cache ? (cache.ttl === "1h" ? 3600 : 300) : 0 });
  };
  for (const tool of body.tools || []) add(tool);
  if (body.instructions) add(body.instructions);
  for (const block of Array.isArray(body.system) ? body.system : body.system ? [body.system] : []) add(block);
  for (const item of body.messages || body.input || []) {
    if (Array.isArray(item.content)) item.content.forEach((block) => add(block));
    else add(item.content ?? item);
    if (item.tool_calls) add(item.tool_calls);
  }
  if (body.cache_control && out.length) out.at(-1).ttl ||= 300;
  return out;
}

// Input-side list price of a replay under a simple prompt-cache model. Anthropic reads and writes only at
// breakpoints (with a 20-block lookback), and a read refreshes an entry for the TTL it was written with, whatever the
// marker says now. OpenAI caches any repeated prefix of 1,024 tokens or more and bills new ones as 30m writes.
// `entries` is [{ at, body }] in time order, sharing one cache.
export function inputCost(entries, mode) {
  const anthropic = mode === "claude-sub" || mode === "api-anthropic";
  const price = rateCard(anthropic ? "claude-sonnet-5-6" : OPENAI_MODEL, []);
  const cache = new Map();
  const total = { usd: 0, read: 0, write: 0, fresh: 0 };
  for (const { at, body } of [...entries].sort((a, b) => a.at - b.at)) {
    let prefix = "";
    let chars = 0;
    const points = segments(body).map((segment) => {
      prefix = sha(prefix + segment.text);
      chars += segment.text.length;
      return { hash: prefix, tokens: tokens(chars), ttl: segment.ttl };
    });
    const size = points.at(-1)?.tokens || 0;
    const hit = (point) => (cache.get(point.hash)?.until ?? -1) >= at;
    const refresh = (point) => {
      const entry = cache.get(point.hash);
      entry.until = at + entry.ttl;
    };
    let read = 0;
    if (anthropic) {
      points.forEach((point, i) => {
        if (!point.ttl) return;
        for (let j = i; j >= Math.max(0, i - 20); j -= 1) if (hit(points[j])) { read = Math.max(read, points[j].tokens); refresh(points[j]); break; }
      });
    } else {
      for (const point of points) if (hit(point) && point.tokens >= 1024) read = point.tokens;
    }
    let write = 0;
    let premium = 0;
    let written = read;
    for (const point of points) {
      const ttl = anthropic ? point.ttl : 1800;
      if (!ttl || point.tokens < 1024) continue;
      if (hit(point)) refresh(point);
      else cache.set(point.hash, { until: at + ttl, ttl });
      if (point.tokens > written) {
        const added = point.tokens - written;
        write += added;
        premium += added * (ttl === 3600 ? price.write1h : price.write);
        written = point.tokens;
      }
    }
    const fresh = size - read - write;
    total.read += read;
    total.write += write;
    total.fresh += fresh;
    total.usd += (read * price.cacheRead + premium + fresh * price.input) / 1e6;
  }
  return total;
}
